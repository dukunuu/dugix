//! Browser studio sessions. For each open file the host runs one
//! `dugix-studio --bridge` and relays what the studio page would have exchanged
//! with its window: IPC commands in, events out, asset requests, file pickers and
//! downloads. The page itself is the studio's own, served unchanged.
//!
//! A session id is a capability like an app UUID: high-entropy, handed out only
//! to a bearer-authenticated caller, and dropped when the page stops polling.

use std::collections::{HashMap, VecDeque};
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use anyhow::{Context as _, Result, bail};
use base64::Engine as _;
use serde_json::{Value, json};
use tokio::io::{AsyncBufReadExt as _, AsyncWriteExt as _, BufReader};
use tokio::process::{Child, ChildStdin, Command};
use tokio::sync::{Notify, oneshot};

/// Sessions kept at once; opening another ends the one idle longest.
const MAX_SESSIONS: usize = 4;
/// A page that stopped polling this long ago is gone (closed tab, lost network).
const IDLE: Duration = Duration::from_secs(90);
/// Events a slow page may still catch up on.
const BACKLOG: usize = 400;
const ASSET_TIMEOUT: Duration = Duration::from_secs(45);
/// Largest upload a file picker may send.
pub(super) const MAX_UPLOAD: usize = 64 * 1024 * 1024;

pub(super) struct Asset {
    pub status: u16,
    pub mime: String,
    pub body: Vec<u8>,
}

#[derive(Default)]
struct Log {
    events: VecDeque<(u64, Value)>,
    next: u64,
    closed: bool,
}

struct Session {
    files: PathBuf,
    stdin: tokio::sync::Mutex<ChildStdin>,
    child: Mutex<Option<Child>>,
    next_asset: AtomicU64,
    assets: Mutex<HashMap<u64, oneshot::Sender<Asset>>>,
    log: Mutex<Log>,
    changed: Notify,
    seen: Mutex<Instant>,
    /// Download tokens the studio announced, with the file name to save as.
    downloads: Mutex<HashMap<String, String>>,
}

impl Session {
    fn push(&self, value: Value) {
        let mut log = self.log.lock().expect("studio log");
        let seq = log.next;
        log.next += 1;
        log.events.push_back((seq, value));
        while log.events.len() > BACKLOG {
            log.events.pop_front();
        }
        drop(log);
        self.changed.notify_waiters();
    }

    fn close(&self) {
        self.log.lock().expect("studio log").closed = true;
        for (_, waiting) in self.assets.lock().expect("studio assets").drain() {
            let _ = waiting.send(Asset {
                status: 410,
                mime: "text/plain".into(),
                body: b"Studio closed".to_vec(),
            });
        }
        if let Some(mut child) = self.child.lock().expect("studio child").take() {
            let _ = child.start_kill();
        }
        self.changed.notify_waiters();
    }

    async fn send(&self, value: &Value) -> Result<()> {
        if self.log.lock().expect("studio log").closed {
            bail!("this studio session has ended");
        }
        let mut stdin = self.stdin.lock().await;
        stdin.write_all(format!("{value}\n").as_bytes()).await?;
        stdin.flush().await?;
        Ok(())
    }
}

/// Every browser studio session of this host.
#[derive(Default)]
pub(super) struct StudioSessions {
    sessions: Mutex<HashMap<String, Arc<Session>>>,
}

impl StudioSessions {
    /// Start a bridge for `path` (or the library) in `files`; returns the session id.
    pub(super) fn open(&self, files: &Path, path: Option<&Path>) -> Result<String> {
        self.reap();
        let mut command = Command::new(studio_binary()?);
        command.arg("--bridge").arg("--files").arg(files);
        if let Some(path) = path {
            command.arg(path);
        }
        let mut child = command
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::null())
            .kill_on_drop(true)
            .spawn()
            .context("starting dugix-studio")?;
        let stdin = child.stdin.take().context("studio stdin")?;
        let stdout = child.stdout.take().context("studio stdout")?;
        let id = uuid::Uuid::new_v4().simple().to_string();
        let session = Arc::new(Session {
            files: files.to_path_buf(),
            stdin: tokio::sync::Mutex::new(stdin),
            child: Mutex::new(Some(child)),
            next_asset: AtomicU64::new(1),
            assets: Mutex::default(),
            log: Mutex::default(),
            changed: Notify::new(),
            seen: Mutex::new(Instant::now()),
            downloads: Mutex::default(),
        });
        let reader = Arc::clone(&session);
        tokio::spawn(async move {
            let mut lines = BufReader::new(stdout).lines();
            while let Ok(Some(line)) = lines.next_line().await {
                let Ok(message) = serde_json::from_str::<Value>(&line) else {
                    continue;
                };
                route(&reader, message);
            }
            reader.close();
        });
        let mut sessions = self.sessions.lock().expect("studio sessions");
        if sessions.len() >= MAX_SESSIONS
            && let Some(oldest) = sessions
                .iter()
                .min_by_key(|(_, s)| *s.seen.lock().expect("seen"))
                .map(|(id, _)| id.clone())
            && let Some(old) = sessions.remove(&oldest)
        {
            old.close();
        }
        sessions.insert(id.clone(), session);
        Ok(id)
    }

    fn get(&self, id: &str) -> Option<Arc<Session>> {
        let session = self
            .sessions
            .lock()
            .expect("studio sessions")
            .get(id)
            .cloned()?;
        *session.seen.lock().expect("seen") = Instant::now();
        Some(session)
    }

    pub(super) fn exists(&self, id: &str) -> bool {
        self.get(id).is_some()
    }

    /// End sessions whose page stopped polling, and sessions whose studio exited.
    fn reap(&self) {
        let mut sessions = self.sessions.lock().expect("studio sessions");
        sessions.retain(|_, session| {
            let alive = session.seen.lock().expect("seen").elapsed() < IDLE
                && !session.log.lock().expect("studio log").closed;
            if !alive {
                session.close();
            }
            alive
        });
    }

    pub(super) fn close(&self, id: &str) {
        if let Some(session) = self.sessions.lock().expect("studio sessions").remove(id) {
            session.close();
        }
    }

    /// A link message for the studio from its conversation (activity on a thread).
    pub(super) async fn link(&self, id: &str, message: Value) -> Result<()> {
        let session = self.get(id).context("this studio session has ended")?;
        session
            .send(&json!({ "t": "link", "message": message }))
            .await
    }

    pub(super) async fn command(&self, id: &str, body: &str) -> Result<()> {
        let session = self.get(id).context("this studio session has ended")?;
        session.send(&json!({ "t": "cmd", "body": body })).await
    }

    /// A file the page asked for: `rest` is its path in the session, `query` its version.
    pub(super) async fn asset(&self, id: &str, rest: &str, query: &str) -> Result<Asset> {
        let session = self.get(id).context("this studio session has ended")?;
        let number = session.next_asset.fetch_add(1, Ordering::Relaxed);
        let (sender, receiver) = oneshot::channel();
        session
            .assets
            .lock()
            .expect("studio assets")
            .insert(number, sender);
        let uri = if query.is_empty() {
            format!("dugix://localhost/{rest}")
        } else {
            format!("dugix://localhost/{rest}?{query}")
        };
        if let Err(error) = session
            .send(&json!({ "t": "get", "id": number, "uri": uri }))
            .await
        {
            session
                .assets
                .lock()
                .expect("studio assets")
                .remove(&number);
            return Err(error);
        }
        if let Ok(Ok(asset)) = tokio::time::timeout(ASSET_TIMEOUT, receiver).await {
            return Ok(asset);
        }
        session
            .assets
            .lock()
            .expect("studio assets")
            .remove(&number);
        bail!("studio did not answer")
    }

    /// The name a download token saves as, if the studio announced it.
    pub(super) fn download_name(&self, id: &str, token: &str) -> Option<String> {
        self.get(id)?
            .downloads
            .lock()
            .expect("downloads")
            .get(token)
            .cloned()
    }

    /// Events after `after`, waiting up to `wait` for the first; `None` once ended.
    pub(super) async fn events(
        &self,
        id: &str,
        after: u64,
        wait: Duration,
    ) -> Option<(Vec<Value>, u64)> {
        let session = self.get(id)?;
        let deadline = Instant::now() + wait;
        loop {
            let changed = session.changed.notified();
            {
                let log = session.log.lock().expect("studio log");
                let fresh: Vec<Value> = log
                    .events
                    .iter()
                    .filter(|(seq, _)| *seq >= after)
                    .map(|(_, value)| value.clone())
                    .collect();
                if !fresh.is_empty() || log.closed {
                    return (!log.closed || !fresh.is_empty()).then_some((fresh, log.next));
                }
            }
            let left = deadline.saturating_duration_since(Instant::now());
            if left.is_zero() || tokio::time::timeout(left, changed).await.is_err() {
                let next = session.log.lock().expect("studio log").next;
                return Some((Vec::new(), next));
            }
        }
    }

    /// The page's answer to a file picker: an upload saved into the space, or a cancel.
    pub(super) async fn picked(
        &self,
        id: &str,
        pick: u64,
        upload: Option<(&str, &[u8])>,
    ) -> Result<()> {
        let session = self.get(id).context("this studio session has ended")?;
        let path = match upload {
            Some((name, bytes)) => Some(save_upload(&session.files, name, bytes).await?),
            None => None,
        };
        session
            .send(&json!({ "t": "picked", "id": pick, "path": path }))
            .await
    }
}

/// One line from the bridge: an asset answers its request; everything else is for the page.
fn route(session: &Session, message: Value) {
    match message["t"].as_str() {
        Some("asset") => {
            let Some(id) = message["id"].as_u64() else {
                return;
            };
            let Some(waiting) = session.assets.lock().expect("studio assets").remove(&id) else {
                return;
            };
            let body = message["body"]
                .as_str()
                .and_then(|body| base64::engine::general_purpose::STANDARD.decode(body).ok())
                .unwrap_or_default();
            let status = message["status"]
                .as_u64()
                .and_then(|status| u16::try_from(status).ok())
                .unwrap_or(502);
            let _ = waiting.send(Asset {
                status,
                mime: message["mime"]
                    .as_str()
                    .unwrap_or("application/octet-stream")
                    .to_string(),
                body,
            });
        }
        Some("download") => {
            if let (Some(token), Some(name)) = (message["token"].as_str(), message["name"].as_str())
            {
                session
                    .downloads
                    .lock()
                    .expect("downloads")
                    .insert(token.to_string(), name.to_string());
            }
            session.push(message);
        }
        Some("event" | "pick" | "link") => session.push(message),
        _ => {}
    }
}

/// Saved under `uploads/` in the space with a safe, unused name.
async fn save_upload(files: &Path, name: &str, bytes: &[u8]) -> Result<PathBuf> {
    if bytes.len() > MAX_UPLOAD {
        bail!("files must be 64 MiB or smaller");
    }
    let folder = files.join("uploads");
    tokio::fs::create_dir_all(&folder).await?;
    let clean = safe_name(name);
    let mut path = folder.join(&clean);
    let (stem, extension) = clean
        .rfind('.')
        .filter(|&at| at > 0)
        .map_or((clean.as_str(), ""), |at| clean.split_at(at));
    let mut n = 2;
    while tokio::fs::try_exists(&path).await.unwrap_or(false) {
        path = folder.join(format!("{stem} ({n}){extension}"));
        n += 1;
    }
    tokio::fs::write(&path, bytes).await?;
    Ok(path)
}

/// A file name with no folders, control characters or leading dots.
pub(super) fn safe_name(name: &str) -> String {
    let base = name.rsplit(['/', '\\']).next().unwrap_or_default();
    let cleaned: String = base
        .chars()
        .filter(|c| !c.is_control())
        .collect::<String>()
        .trim()
        .trim_start_matches('.')
        .chars()
        .take(120)
        .collect();
    if cleaned.is_empty() {
        "upload".to_string()
    } else {
        cleaned
    }
}

/// `DUGIX_STUDIO_BIN`, else `dugix-studio` beside this binary, else on `PATH`.
fn studio_binary() -> Result<PathBuf> {
    if let Some(path) = std::env::var_os("DUGIX_STUDIO_BIN") {
        return Ok(PathBuf::from(path));
    }
    let name = if cfg!(windows) {
        "dugix-studio.exe"
    } else {
        "dugix-studio"
    };
    if let Ok(exe) = std::env::current_exe() {
        let beside = exe.with_file_name(name);
        if beside.is_file() {
            return Ok(beside);
        }
    }
    let on_path = std::env::var_os("PATH").and_then(|paths| {
        std::env::split_paths(&paths)
            .map(|dir| dir.join(name))
            .find(|candidate| candidate.is_file())
    });
    on_path.context("dugix-studio isn't installed — cargo install --path crates/studio")
}

/// The studio page with the browser transport loaded before its own modules.
pub(super) fn inject_bridge(index: &str) -> String {
    let tag = r#"<script src="bridge.js"></script>"#;
    match index.find("<script") {
        Some(at) => format!("{}{tag}\n  {}", &index[..at], &index[at..]),
        None => index.replacen("</head>", &format!("{tag}</head>"), 1),
    }
}

/// The transport the studio page expects from its window, over HTTP.
pub(super) const BRIDGE_JS: &str = include_str!("studio_bridge.js");

/// What a studio page may load and talk to: its own session, nothing else.
pub(super) const STUDIO_CSP: &str = "default-src 'self'; img-src 'self' data: blob:; media-src 'self' blob:; font-src 'self' data:; style-src 'self' 'unsafe-inline'; script-src 'self'; connect-src 'self'; object-src 'none'; frame-src 'none'; frame-ancestors 'self'; base-uri 'none'; form-action 'none'";

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_transport_loads_before_the_studio_modules() {
        let page = "<head>\n  <link rel=\"stylesheet\" href=\"studio.css\">\n  <script type=\"module\" src=\"app.js\"></script>\n</head>";
        let injected = inject_bridge(page);
        assert!(injected.find("bridge.js").unwrap() < injected.find("app.js").unwrap());
        assert_eq!(
            inject_bridge("<head></head>"),
            "<head><script src=\"bridge.js\"></script></head>"
        );
    }

    #[test]
    fn uploads_keep_only_a_plain_file_name() {
        assert_eq!(safe_name("../../etc/passwd"), "passwd");
        assert_eq!(safe_name("C:\\\\Users\\\\me\\\\logo.png"), "logo.png");
        assert_eq!(safe_name(".hidden"), "hidden");
        assert_eq!(safe_name("  "), "upload");
        assert_eq!(safe_name("a\nb.png"), "ab.png");
    }

    #[tokio::test]
    async fn uploads_never_overwrite() {
        let files =
            std::env::temp_dir().join(format!("dugix-studio-upload-{}", uuid::Uuid::new_v4()));
        let first = save_upload(&files, "logo.png", b"one").await.unwrap();
        let second = save_upload(&files, "logo.png", b"two").await.unwrap();
        assert_eq!(first, files.join("uploads/logo.png"));
        assert_eq!(second, files.join("uploads/logo (2).png"));
        assert_eq!(std::fs::read(&first).unwrap(), b"one");
        std::fs::remove_dir_all(&files).unwrap();
    }
}
