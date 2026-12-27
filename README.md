<p align="center"><img src="apps/desktop/src-tauri/icons/128x128@2x.png" width="112" alt=""></p>

# Pastre

Tabs for your local AI agent sessions (`claude`, `agy`, any shell). A small daemon owns the sessions, so they keep running when the UI is closed. See [PLAN.md](PLAN.md).

> **Alpha.** Pastre works day to day on Linux, but expect rough edges and changes between versions. Linux only (x86_64) for now.

## Install

```sh
curl -fsSL https://raw.githubusercontent.com/julesazema/pastre/main/install.sh | sh
```

That's all: Pastre then appears in your applications menu. The command works on Ubuntu, Debian, Arch, Fedora and the others, and asks for your password when it installs a system package.

**Updates**: Pastre downloads new versions in the background and installs them the next time it starts, with no password: you see what's new once it's done. Or install one right away from the status bar ("Update to …"), or from your phone, which gets a notification when a version is ready.

You also need the agents themselves ([Claude Code](https://docs.anthropic.com/en/docs/claude-code), agy) and `git`. The GitHub view of a project uses the [`gh`](https://cli.github.com) command, signed in with `gh auth login`.

<details>
<summary>Manual install, uninstall, details</summary>

The script picks one of the files of the [latest release](https://github.com/julesazema/pastre/releases/latest):

| System | Manual install | Uninstall |
|---|---|---|
| Ubuntu, Debian, Mint… | `sudo apt install ./Pastre_<version>_amd64.deb` | `sudo apt remove pastre` |
| Arch, Manjaro, EndeavourOS… | the release's `PKGBUILD`: `makepkg -si` in its folder | `sudo pacman -R pastre-bin` |
| Others | the `.AppImage`: `chmod +x`, then run it | delete `~/.local/bin/Pastre.AppImage` and `~/.local/share/applications/pastre.desktop` |

- Each package holds the app, the daemon (`pastred`) and the CLI (`pastre`). The AppImage copies the last two to `~/.local/share/pastre/bin/<version>/`, because the daemon outlives the app.
- Updates are signed, and the daemon runs them, so a phone can start one. A package update goes through `pastre-install-update`, which polkit lets the user at the computer run as root with no password (`/usr/share/polkit-1/actions/app.pastre.install-update.policy`): it installs only a release signed with Pastre's key, of the `pastre` package, newer than the installed one. On Arch it builds `pastre-bin` from the signed release and installs it with pacman. The app and the daemon then restart; sessions stop for a moment and resume their conversations. Settings → Updates turns automatic downloads, or the checks, off.
- From a phone, the install needs someone logged in at the computer (a locked screen is fine): otherwise polkit would ask for a password, and the phone says to install from the computer.
- The tray icon needs AppIndicator support (on GNOME, the "AppIndicator and KStatusNotifierItem Support" extension).
- Linux x86_64 only for now.

</details>

### Coming from AgentsHub

Pastre was called AgentsHub before 0.2. An installed AgentsHub updates to Pastre like to any other version:

- Your sessions keep running in the AgentsHub daemon until you restart it from the status bar. Pastre's daemon then takes over the sessions, paired phones, profiles and the agy hook.
- The app's settings come along. The commands are now `pastre` and `pastred`; `ahub` keeps working through 0.2.
- On a phone, the Home Screen app keeps working; add it again to get the new name and icon.
- On Arch, `pastre-bin` replaces `agentshub-bin`.
- If you set up the optional `agentshubd` systemd user service: `systemctl --user disable --now agentshubd`, then set up `packaging/pastred.service` instead.

## Build

```sh
cargo build --release   # target/release/{pastred,pastre}
cargo test --workspace
```

## Desktop app

One-time system packages:

```sh
# Ubuntu / Debian
sudo apt install libwebkit2gtk-4.1-dev libgtk-3-dev libayatana-appindicator3-dev librsvg2-dev libsoup-3.0-dev libjavascriptcoregtk-4.1-dev libxdo-dev
# Arch
sudo pacman -S --needed webkit2gtk-4.1 gtk3 libayatana-appindicator librsvg xdotool base-devel
```

```sh
cargo build -p pastred -p pastre     # the app starts target/debug/pastred itself
cd apps/desktop && npm install && npx tauri dev
npm test                              # UI logic tests (split-pane layout), from apps/desktop
```

Closing the window keeps Pastre in the tray (configurable in Settings); quitting from the tray menu leaves the sessions running in the daemon, and the next launch reattaches to them. Desktop notifications tell you when an agent finishes or waits for you; click one to open the session. The window is drawn with the graphics card; on NVIDIA, WebKit's DMABUF renderer is always off. If Pastre stops while another program fills the card (a local AI model), Settings → Window → Drawing turns the card off: the window is then drawn by the processor. After a crash, Pastre starts once that way on its own and says so; the sessions and what they start still use the card.

**Conversation view**: the button at the top right (or Ctrl+Shift+M) shows a claude session as a conversation instead of its terminal: your messages, claude's answers laid out, and between them the steps it took, said in words (a click opens one: the command, the edit, the result). While it works you see the step it is on and the last ones; at the end of a turn, how long it took and the files changed, with their lines. What claude asks, a question or a permission, shows with its choices above the message. In the message bar: **+** for pictures and commands, `/` to look for a command (claude's, yours, the project's), claude's mode, how full its context is, and a button that stops claude while it works. A message sent meanwhile waits in the conversation until claude reads it. Shift+Tab changes the mode and Esc interrupts, as in the terminal, which keeps running underneath; commands with a menu of their own, such as `/model`, switch to it. Settings → Sessions chooses which one sessions open as.

## Remote access (phone, other computers)

Your sessions in a browser on your phone or another computer, through [Tailscale](https://tailscale.com): nothing is exposed to the internet, and only devices you pair get in.

1. Install Tailscale on the computer and on the phone, signed in to the same account. On the computer, once: `sudo tailscale up` and `sudo tailscale set --operator=$USER` (so Pastre can run `tailscale serve`); turn on HTTPS certificates in the admin console (DNS page).
2. In Pastre, Settings → Remote access: allow access, then **Publish** (an `https://<computer>.<tailnet>.ts.net` address).
3. **Pair a device** and scan the QR code with the phone (or open the address and type the code). Revoke devices from the same page.

On a phone the page is laid out for it: the sessions as an inbox, by project (the project with what needs you first, each with its GitHub view and a **+** to start a session in it; claude's last answer under each session, a search and filters, and **Allow** / **Deny** right there when claude asks to use a tool), then each session full screen with its terminal (at the computer's size, scaled to fit; "Fit the session to this screen" when you want), an input bar, the keys a phone keyboard lacks, and one-tap answers to permission prompts. Beyond that:

- **Usage**: the gauge above the sessions, or "Usage" in a session's menu: the tokens each agent used, and how much of claude's 5-hour and weekly limits, with when they reset.
- **Pictures**: **+** in the message bar (or pasting one) sends a photo or screenshot to the computer, shrunk on the phone first; it goes into the prompt with your message (claude shows it as `[Image #1]`). Pictures are kept a week in `~/.local/state/pastre/uploads/`.
- **Conversation view** for claude sessions: the same as on the computer, with claude's steps, what it asks, its mode, its context and a stop button. The keys a phone lacks are behind **+**. Switch from a session's header; Settings → Sessions chooses which one opens first.
- **Files and changes** (session menu): the uncommitted changes, the agent's first, each as a diff, and the session's folder to read any file, see a picture, read a PDF (two fingers or a double tap zoom) or play a video (streamed, in the formats the phone plays: MP4 everywhere); a Markdown file is laid out for reading, its text one tab away; **@** puts a file in your message.
- The terminal scrolls through its history with a finger; **Select text** in the session menu shows it as plain text to copy.
- **Open a port**: when a session's programs listen on a port (`npm run dev` in a shell, a server an agent started), it shows under the session's header; a tap opens it in Safari at `https://<computer>.<tailnet>.ts.net:<port>`, hot reload included. The address is published with `tailscale serve` while the port stays open, and only browsers that opened it from a paired device get in (a cookie). On the computer, the port shows next to the session in the sidebar and opens `localhost`.

Add it to the Home Screen to use it as an app; then **Turn on notifications** in its menu to hear when a session waits for you, finishes or fails (on iPhone, iOS 16.4 or later, from the Home Screen app only).

**On Windows**, an app shows the same sessions in a window of its own: `Pastre_<version>_x64-setup.exe` in the [releases](https://github.com/julesazema/pastre/releases/latest) (not signed for Windows: SmartScreen warns, "More info" → "Run anyway"). Install Tailscale there too, type the address from Settings → Remote access, then a pairing code. It notifies you when a session needs you, stays in the tray once closed, and updates itself. A picture pasted (Ctrl+V) or dropped in a session is sent to the computer. The sessions, files and agents stay on the computer that runs Pastre (0.5 or later); opening a file in an editor is only there.

The same from the command line: `pastre remote on|off|status|pair|publish|unpublish|revoke <device>`. The daemon listens on 127.0.0.1 only (port 7458); devices and their hashed tokens are in `~/.local/state/pastre/remote.json`.

## CLI (`pastre`)

The daemon starts automatically on first use (log: `~/.local/state/pastre/daemon.log`).

```sh
pastre new claude -a                # start claude here and attach (Ctrl+] detaches)
pastre new agy -C ~/code/x          # start agy in another folder, in the background
pastre new shell -- htop            # any command
pastre new -p "Opus plan" -a        # start from a saved profile
pastre profiles                     # list profiles (~/.config/pastre/profiles.toml)
pastre ls                           # status; `*` = needs your attention
pastre attach <id-prefix|name>
pastre send <session> "run the tests"
pastre tail <session>               # print recent output without attaching
pastre kill <session> && pastre rm <session>
pastre shutdown                     # stop the daemon and all sessions (e.g. after an upgrade)
pastre convs [--agent claude] [-C dir]  # conversations on this computer (resume: pastre new claude -r <id>)
pastre history <session>            # what the agent did: prompts, tools, turns
pastre usage                        # tokens per agent (today, 7 days) and Claude's plan limits
pastre agy-hooks on|off|status      # precise agy status via ~/.gemini/config/hooks.json (opt-in)
pastre new claude -w fix/login      # in a new git worktree + branch (next to the repo, in <repo>.worktrees/)
pastre wt ls                        # Pastre worktrees: uncommitted changes, commits ahead/behind
pastre wt merge fix/login -m "msg"  # commit leftovers, merge into the base branch, delete (--keep to keep)
pastre wt rm fix/login [--force]    # delete worktree + branch (refuses to lose work without --force)
```

## Profiles

`~/.config/pastre/profiles.toml` holds the launch profiles. You can edit them in the app (New session → Edit profiles…) or by hand:

```toml
[[profile]]
name = "Opus plan"
agent = "claude"          # claude | agy | custom
model = "opus"            # passed as --model
args = ["--permission-mode", "plan"]

[[profile]]
name = "htop"
agent = "custom"
command = ["htop"]
[profile.env]
TERM = "xterm-256color"
```

A `custom` profile with no command starts a shell: your login shell (`$SHELL`), or the one chosen in Settings → Shell, which is saved in `~/.config/pastre/settings.toml` (`shell = "/usr/bin/fish"`).

claude sessions report their status through per-session hooks (`claude --settings`); your own Claude settings are never modified. Other agents use output heuristics.

## Layout

- `crates/protocol`: wire format (length-prefixed JSON and binary frames over a Unix socket), plus the async client
- `crates/daemon`: `pastred` (PTYs, scrollback ring buffer, status engine)
- `crates/cli`: `pastre` (CLI and hook relay)
- `apps/desktop`: Tauri 2 app (`src-tauri/` is the bridge to the daemon, `src/` is the React UI)

## Releasing

1. Bump `version` in `Cargo.toml` (`[workspace.package]`; the app takes its version from there) and commit.
2. `git tag -a vX.Y.Z -F notes.md` and `git push --follow-tags`. The tag's message is the release notes, on GitHub and in the app's update dialog, which lays them out from this shape (`apps/desktop/src/releaseNotes.ts`):

   ```markdown
   The headline, in the banner
   A sentence or two under it.

   - **A feature's title**: what it does, shown as a card (two to four read best).
   - Anything else, without a title, listed under "Also".

   ### Fixed
   - One line per fix.
   ```
3. `.github/workflows/release.yml` tests, builds and signs the `.deb`, the AppImage and the Windows installer (`apps/remote`), and publishes them with `latest.json` (read by installed copies) and the `PKGBUILD` (copy it to the AUR repository `pastre-bin`, with `makepkg --printsrcinfo > .SRCINFO`).

To try a build first, push it to a `build/…` branch: the same files, on the run's page, nothing published.

The updater key pair: the public key is `RELEASE_KEY` in `crates/install-update/src/lib.rs`; the private key must be in the repository secret `TAURI_SIGNING_PRIVATE_KEY` (and `TAURI_SIGNING_PRIVATE_KEY_PASSWORD`, empty if none). Losing it means installed copies can no longer update themselves.

## License

MIT
