use crate::{
    agents, persist, recent,
    session::{Session, SpawnArgs},
    worktrees, Config,
};
use pastre_protocol::{
    AgentKind, Event, LaunchSpec, SessionId, SessionInfo, SessionStatus, SessionWorktree, WorktreeAction,
    WorktreeInfo,
};
use anyhow::{anyhow, bail, ensure, Context, Result};
use std::{
    collections::HashMap,
    os::unix::fs::DirBuilderExt,
    sync::{Arc, Mutex, RwLock},
};
use tokio::sync::broadcast;
use uuid::Uuid;

/// Registry of all sessions plus the event bus clients subscribe to.
pub struct Hub {
    pub cfg: Config,
    pub events: broadcast::Sender<Event>,
    sessions: RwLock<HashMap<SessionId, Arc<Session>>>,
    /// Serializes read-modify-write of the recent folders file.
    recent: Mutex<()>,
    /// Serializes worktree operations and their registry.
    worktrees: Mutex<()>,
    /// Serializes writes of the saved sessions; true once frozen for shutdown.
    persist: Mutex<bool>,
    /// Signalled by a `Shutdown` request.
    pub shutdown: tokio::sync::Notify,
    /// Token counts read so far from the agents' logs, and the last plan limits.
    pub usage: Mutex<crate::usage::Tracker>,
    /// Remote access: its settings, paired devices and server.
    pub remote: crate::remote::Remote,
    /// Pastre's own updates.
    pub updates: crate::updates::Updates,
    /// Where claude's transcripts name its scratchpads.
    pub scratchpads: crate::agent_folders::Scratchpads,
    /// Sessions being restarted, so each is restarted once.
    restarting: Mutex<std::collections::HashSet<SessionId>>,
}

impl Hub {
    pub fn new(cfg: Config) -> Arc<Self> {
        let (events, _) = broadcast::channel(4096);
        // Sessions of the previous daemon come back exited, ready to be resumed.
        let sessions = persist::load(&cfg)
            .into_iter()
            .map(|info| {
                let dir = cfg.runtime_dir.join("sessions").join(info.id.to_string());
                (info.id, Session::restored(info, dir, cfg.ring_capacity, events.clone()))
            })
            .collect();
        Arc::new(Self {
            events,
            sessions: RwLock::new(sessions),
            recent: Mutex::new(()),
            worktrees: Mutex::new(()),
            persist: Mutex::new(false),
            shutdown: tokio::sync::Notify::new(),
            usage: Default::default(),
            remote: crate::remote::Remote::load(&cfg),
            updates: crate::updates::Updates::load(&cfg.state_dir),
            scratchpads: Default::default(),
            restarting: Default::default(),
            cfg,
        })
    }

    /// Writes every session to disk (unless frozen for shutdown).
    pub fn save_sessions(&self) {
        let frozen = self.persist.lock().unwrap();
        if *frozen {
            return;
        }
        if let Err(e) = persist::save(&self.cfg, self.list()) {
            tracing::warn!("could not save sessions: {e:#}");
        }
    }

    pub fn all(&self) -> Vec<Arc<Session>> {
        self.sessions.read().unwrap().values().cloned().collect()
    }

    pub fn list(&self) -> Vec<SessionInfo> {
        let mut infos: Vec<_> = self.all().iter().map(|s| s.info()).collect();
        infos.sort_by_key(|i| i.created_at_ms);
        infos
    }

    pub fn get(&self, id: SessionId) -> Result<Arc<Session>> {
        self.sessions.read().unwrap().get(&id).cloned().ok_or_else(|| anyhow!("no session {id}"))
    }

    pub fn create(&self, spec: LaunchSpec) -> Result<SessionInfo> {
        self.create_from(spec, None)
    }

    /// Starts an exited session again in a new one, resuming its agent's
    /// conversation, then forgets it. Several clients may ask at once (each resumes
    /// interrupted sessions it shows): only the first one restarts it.
    pub fn restart(&self, id: SessionId) -> Result<SessionInfo> {
        if !self.restarting.lock().unwrap().insert(id) {
            bail!("this session is already being restarted");
        }
        let result = (|| {
            let old = self.get(id).map_err(|_| anyhow!("this session was already restarted"))?.info();
            ensure!(old.status == SessionStatus::Exited, "this session is still running");
            let spec = LaunchSpec { name: Some(old.name.clone()), resume: old.agent_session_id.clone(), ..old.spec.clone() };
            let info = self.create_from(spec, Some(id))?;
            self.remove(id)?;
            Ok(info)
        })();
        self.restarting.lock().unwrap().remove(&id);
        result
    }

    fn create_from(&self, spec: LaunchSpec, restarted_from: Option<SessionId>) -> Result<SessionInfo> {
        ensure!(spec.cols > 0 && spec.rows > 0, "terminal size must be positive");
        let cwd = spec
            .cwd
            .canonicalize()
            .with_context(|| format!("working directory {} not found", spec.cwd.display()))?;
        ensure!(cwd.is_dir(), "{} is not a directory", cwd.display());

        // A new worktree first: the session starts inside it.
        let (cwd, created_worktree) = match &spec.worktree {
            Some(wt) => {
                worktrees::fetch(&cwd, wt)?;
                let _guard = self.worktrees.lock().unwrap();
                let made = worktrees::create(&self.cfg, &cwd, wt)?;
                (made.start, made.created)
            }
            None => (cwd, None),
        };
        let record = created_worktree.clone().or_else(|| worktrees::containing(&self.cfg, &cwd));
        // In a worktree, name sessions after the repository: the tab shows the branch.
        let name_dir = record.as_ref().map(|r| r.repo.clone()).unwrap_or_else(|| cwd.clone());
        let project = match &record {
            Some(r) => r.repo.clone(),
            None => worktrees::project_root(&cwd).unwrap_or_else(|| cwd.clone()),
        };
        let worktree = record.map(|r| SessionWorktree { path: r.path, branch: r.branch, pull: r.pull });

        let id = Uuid::new_v4();
        let dir = self.cfg.runtime_dir.join("sessions").join(id.to_string());
        std::fs::DirBuilder::new().recursive(true).mode(0o700).create(&dir)?;

        let spawned = agents::prepare(id, &spec, &self.cfg, &dir).and_then(|p| {
            let name = spec
                .name
                .clone()
                .filter(|n| !n.trim().is_empty())
                .unwrap_or_else(|| default_name(spec.agent, &p.argv, &name_dir));
            Session::spawn(
                SpawnArgs {
                    id,
                    name,
                    agent: spec.agent,
                    cwd: cwd.clone(),
                    argv: p.argv,
                    env: p.env,
                    env_remove: p.env_remove,
                    cols: spec.cols,
                    rows: spec.rows,
                    hooked: p.hooked,
                    ring_capacity: self.cfg.ring_capacity,
                    dir: dir.clone(),
                    spec: LaunchSpec { cwd: cwd.clone(), worktree: None, ..spec.clone() },
                    worktree,
                    project: Some(project),
                    restarted_from,
                },
                self.events.clone(),
            )
        });
        let session = match spawned {
            Ok(s) => s,
            Err(e) => {
                let _ = std::fs::remove_dir_all(&dir);
                if let Some(record) = created_worktree {
                    // Don't leave an empty worktree behind for a session that never ran.
                    let _guard = self.worktrees.lock().unwrap();
                    let _ = worktrees::act(&self.cfg, &record.path, &WorktreeAction::Delete { force: false }, &[]);
                }
                return Err(e);
            }
        };
        let info = session.info();
        self.sessions.write().unwrap().insert(id, session);
        let _guard = self.recent.lock().unwrap();
        if let Err(e) = recent::touch(&self.cfg, &cwd) {
            tracing::warn!("could not record recent folder: {e:#}");
        }
        Ok(info)
    }

    pub fn remove(&self, id: SessionId) -> Result<()> {
        let session = self.get(id)?;
        if !session.is_exited() {
            bail!("session is still running; kill it first");
        }
        self.sessions.write().unwrap().remove(&id);
        let _ = std::fs::remove_dir_all(&session.dir);
        let _ = self.events.send(Event::SessionRemoved { id });
        Ok(())
    }

    /// Running sessions whose folder is inside `path`.
    fn live_in(&self, path: &std::path::Path) -> Vec<SessionId> {
        let mut live: Vec<_> = self
            .all()
            .into_iter()
            .filter(|s| !s.is_exited())
            .map(|s| s.info())
            .filter(|i| i.cwd.starts_with(path))
            .collect();
        live.sort_by_key(|i| i.created_at_ms);
        live.into_iter().map(|i| i.id).collect()
    }

    pub fn list_worktrees(&self) -> Vec<WorktreeInfo> {
        let records = {
            let _guard = self.worktrees.lock().unwrap();
            worktrees::load(&self.cfg)
        };
        records.iter().map(|r| worktrees::status(r, self.live_in(&r.path))).collect()
    }

    pub fn worktree_action(&self, path: &std::path::Path, action: &WorktreeAction) -> Result<(Option<WorktreeInfo>, String)> {
        let path = path.canonicalize().unwrap_or_else(|_| path.to_path_buf());
        if matches!(action, WorktreeAction::Refresh) {
            worktrees::fetch_review(&self.cfg, &path)?;
        }
        let _guard = self.worktrees.lock().unwrap();
        let (kept, message) = worktrees::act(&self.cfg, &path, action, &self.live_in(&path))?;
        if let (WorktreeAction::Refresh, Some(r)) = (action, &kept) {
            for s in self.all() {
                s.update(|i| match &mut i.worktree {
                    Some(w) if w.path == path => w.pull = r.pull.clone(),
                    _ => {}
                });
            }
        }
        Ok((kept.map(|r| worktrees::status(&r, self.live_in(&r.path))), message))
    }

    /// Hang up every session, as closing their terminals would.
    pub fn shutdown(&self) {
        // Saved as they are now, still running: they come back interrupted.
        self.save_sessions();
        *self.persist.lock().unwrap() = true;
        for s in self.all() {
            s.signal_group(libc::SIGHUP);
        }
    }
}

fn default_name(agent: AgentKind, argv: &[String], cwd: &std::path::Path) -> String {
    let dir = cwd.file_name().map(|n| n.to_string_lossy().into_owned()).unwrap_or_else(|| "/".into());
    let label = match agent {
        AgentKind::Custom => argv
            .first()
            .and_then(|p| std::path::Path::new(p).file_name())
            .map(|n| n.to_string_lossy().into_owned())
            .unwrap_or_else(|| "shell".into()),
        other => other.to_string(),
    };
    format!("{label} · {dir}")
}
