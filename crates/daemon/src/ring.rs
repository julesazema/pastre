use std::collections::{BTreeMap, VecDeque};

/// What a replay holds at least of the normal screen: the lines a terminal keeps
/// (`scrollback` in TerminalPane.tsx and MobileTerminal.tsx), and this many bytes, as
/// a program that redraws in place prints more line ends than it leaves lines.
const REPLAY_LINES: usize = 5000;
const REPLAY_BYTES: usize = 1024 * 1024;
/// A full-screen program (claude) leaves no history: enough to draw its last screen.
const REPLAY_SCREEN: usize = 256 * 1024;

/// Bounded byte buffer keeping the most recent output of a session.
pub struct Ring {
    buf: VecDeque<u8>,
    cap: usize,
    wrapped: bool,
    /// The terminal modes as the dropped output left them.
    dropped: Modes,
}

impl Ring {
    pub fn new(cap: usize) -> Self {
        Self { buf: VecDeque::new(), cap: cap.max(1), wrapped: false, dropped: Modes::default() }
    }

    pub fn push(&mut self, data: &[u8]) {
        if data.len() >= self.cap {
            self.drop_front(self.buf.len());
            self.dropped.feed(&data[..data.len() - self.cap]);
            self.buf.extend(&data[data.len() - self.cap..]);
            self.wrapped = true;
            return;
        }
        let overflow = (self.buf.len() + data.len()).saturating_sub(self.cap);
        if overflow > 0 {
            self.drop_front(overflow);
            self.wrapped = true;
        }
        self.buf.extend(data);
    }

    fn drop_front(&mut self, n: usize) {
        let (a, b) = self.buf.as_slices();
        let first = n.min(a.len());
        self.dropped.feed(&a[..first]);
        self.dropped.feed(&b[..n - first]);
        self.buf.drain(..n);
    }

    /// The contents, copied: [`Snapshot::replay`] is left for after the lock.
    pub fn snapshot(&self) -> Snapshot {
        let (a, b) = self.buf.as_slices();
        let mut data = Vec::with_capacity(self.buf.len());
        data.extend_from_slice(a);
        data.extend_from_slice(b);
        Snapshot { data, wrapped: self.wrapped, before: self.dropped.clone() }
    }

    pub fn len(&self) -> usize {
        self.buf.len()
    }

    pub fn is_empty(&self) -> bool {
        self.buf.is_empty()
    }
}

/// A copy of a session's kept output.
pub struct Snapshot {
    data: Vec<u8>,
    wrapped: bool,
    before: Modes,
}

impl Snapshot {
    /// What a client needs to show the session as it is: the end of the normal screen's
    /// output, then the end of the full-screen program's, if one is running. Where
    /// output is left out, the modes it set (full screen, mouse, bracketed paste, hidden
    /// cursor…) are set again.
    pub fn replay(self) -> Vec<u8> {
        self.trimmed(REPLAY_LINES, REPLAY_BYTES, REPLAY_SCREEN)
    }

    fn trimmed(self, lines: usize, bytes: usize, screen: usize) -> Vec<u8> {
        let Snapshot { data, wrapped, before } = self;
        let from = if wrapped { boundary(&data, 0) } else { 0 };
        let mut modes = before;
        modes.feed(&data[..from]);

        // Where the full-screen program running at the end took the screen, if any.
        let mut end = modes.clone();
        let mut entered = end.full_screen().then_some(from);
        for (i, &b) in data.iter().enumerate().skip(from) {
            if end.step(b) {
                entered = end.full_screen().then_some(entered.unwrap_or(i + 1));
            }
        }

        let mut out = Vec::new();
        let normal = entered.unwrap_or(data.len());
        let cut = history_start(&data[from..normal], lines, bytes) + from;
        let cut = if cut > from { boundary(&data[..normal], cut) } else { cut };
        modes.feed(&data[from..cut]);
        if cut > 0 {
            modes.write(&mut out, true);
        }
        out.extend_from_slice(&data[cut..normal]);
        if data.len() - normal > screen {
            let cut = boundary(&data, data.len() - screen);
            modes.feed(&data[normal..cut]);
            modes.write(&mut out, false);
            out.extend_from_slice(&data[cut..]);
        } else {
            out.extend_from_slice(&data[normal..]);
        }
        out
    }
}

/// Where the last `lines` lines start, or the last `bytes` bytes if that is further back.
fn history_start(data: &[u8], lines: usize, bytes: usize) -> usize {
    let by_lines = data.iter().enumerate().rev().filter(|(_, &b)| b == b'\n').nth(lines).map_or(0, |(i, _)| i + 1);
    by_lines.min(data.len().saturating_sub(bytes))
}

/// The first place from `at` where output can start without cutting a line, or, for a
/// program that prints no line ends, an escape sequence or a character.
fn boundary(data: &[u8], at: usize) -> usize {
    if at > 0 && data[at - 1] == b'\n' {
        return at;
    }
    let rest = &data[at..];
    let near = &rest[..rest.len().min(16 * 1024)];
    let line = near.iter().position(|&b| b == b'\n').map(|p| p + 1);
    line.or_else(|| rest.iter().position(|&b| b == 0x1b)).map_or(data.len(), |p| at + p)
}

/// The private modes (`ESC [ ? … h` and `l`) that some output sets, fed in any pieces.
#[derive(Debug, Clone, Default)]
struct Modes {
    set: BTreeMap<u16, bool>,
    /// The escape sequence being read, without its ESC; None outside of one.
    seq: Option<Vec<u8>>,
}

const FULL_SCREEN: [u16; 3] = [47, 1047, 1049];
/// Holds drawing until it is off again: never to be set by a replay.
const SYNCHRONIZED: u16 = 2026;

impl Modes {
    fn feed(&mut self, data: &[u8]) {
        for &b in data {
            self.step(b);
        }
    }

    /// True when `b` ended a sequence that changed modes.
    fn step(&mut self, b: u8) -> bool {
        if b == 0x1b {
            self.seq = Some(Vec::new());
            return false;
        }
        let Some(seq) = &mut self.seq else { return false };
        match (seq.as_slice(), b) {
            ([], b'[') | ([b'['], b'?') => seq.push(b),
            ([], b'c') => {
                // Full reset.
                self.seq = None;
                self.set.clear();
                return true;
            }
            ([b'[', b'?', ..], b'0'..=b'9' | b';') if seq.len() < 64 => seq.push(b),
            ([b'[', b'?', params @ ..], b'h' | b'l') => {
                let modes: Vec<u16> =
                    params.split(|&c| c == b';').filter_map(|p| std::str::from_utf8(p).ok()?.parse().ok()).collect();
                self.seq = None;
                for mode in modes.into_iter().filter(|&m| m != SYNCHRONIZED) {
                    self.set.insert(mode, b == b'h');
                }
                return true;
            }
            _ => self.seq = None,
        }
        false
    }

    fn full_screen(&self) -> bool {
        FULL_SCREEN.iter().any(|m| self.set.get(m) == Some(&true))
    }

    /// Sets them again. `screen`: the full screen too, for a terminal not in it yet.
    fn write(&self, out: &mut Vec<u8>, screen: bool) {
        for (mode, &on) in &self.set {
            if !FULL_SCREEN.contains(mode) || (on && screen) {
                out.extend_from_slice(format!("\x1b[?{mode}{}", if on { 'h' } else { 'l' }).as_bytes());
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn keeps_everything_under_capacity() {
        let mut r = Ring::new(16);
        r.push(b"hello ");
        r.push(b"world");
        assert_eq!(r.snapshot().replay(), b"hello world");
    }

    #[test]
    fn drops_oldest_and_realigns_on_newline() {
        let mut r = Ring::new(10);
        r.push(b"aaaa\nbbbb\n");
        r.push(b"cc");
        assert_eq!(r.len(), 10);
        // "aa\nbbbb\ncc" -> starts after the first newline
        assert_eq!(r.snapshot().replay(), b"bbbb\ncc");
    }

    #[test]
    fn oversized_chunk_keeps_tail() {
        let mut r = Ring::new(4);
        r.push(b"01234567\n9");
        assert_eq!(r.len(), 4);
        assert_eq!(r.snapshot().replay(), b"9");
    }

    fn replayed(cap: usize, output: &[u8], limits: (usize, usize, usize)) -> String {
        let mut r = Ring::new(cap);
        // In pieces: sequences come cut anywhere.
        output.chunks(3).for_each(|c| r.push(c));
        String::from_utf8(r.snapshot().trimmed(limits.0, limits.1, limits.2)).unwrap()
    }

    #[test]
    fn dropped_output_leaves_its_modes() {
        // As claude: full screen, no line ends, and more output than is kept.
        let output = format!("\x1b[?1049h\x1b[?1000;2004h\x1b[?25l\x1b[?2026h{}", "\x1b[Hdraw".repeat(20));
        let shown = replayed(50, output.as_bytes(), (5, 50, 50));
        assert!(shown.starts_with("\x1b[?25l\x1b[?1000h\x1b[?1049h\x1b[?2004h\x1b[Hdraw"), "{shown:?}");
    }

    #[test]
    fn a_full_screen_program_keeps_the_shell_under_it() {
        let output = format!("$ ls\nfile\n$ claude\n\x1b[?1049h\x1b[?2004h{}", "\x1b[Hdraw".repeat(20));
        let shown = replayed(1000, output.as_bytes(), (5, 10, 14));
        assert_eq!(shown, "$ ls\nfile\n$ claude\n\x1b[?1049h\x1b[?2004h\x1b[Hdraw\x1b[Hdraw");
        // Left again: the shell's output only, as it was.
        let left = format!("{output}\x1b[?1049l$ ");
        assert_eq!(replayed(1000, left.as_bytes(), (5, 1000, 14)), left);
    }

    #[test]
    fn history_keeps_the_lines_or_the_bytes_whichever_is_more() {
        let lines: String = (0..100).map(|i| format!("{i:03}\n")).collect();
        assert_eq!(replayed(1000, lines.as_bytes(), (5, 1, 1)), lines[95 * 4..]);
        assert_eq!(replayed(1000, lines.as_bytes(), (5, 41, 1)), lines[90 * 4..]);
        assert_eq!(replayed(1000, lines.as_bytes(), (500, 1, 1)), lines);
    }
}
