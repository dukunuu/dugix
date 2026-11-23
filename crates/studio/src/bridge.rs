//! `dugix-studio --bridge [--files DIR] [FILE]`: the studio without a window, so
//! `dugix host` can show the very same editor in a browser.
//!
//! The page runs unchanged; only its transport differs. JSON lines on stdin
//! carry what the webview would have sent, JSON lines on stdout carry what it
//! would have received:
//!
//! - in  `{"t":"cmd","body":"<ipc message>"}`, `{"t":"get","id":N,"uri":"dugix://localhost/…"}`,
//!   `{"t":"picked","id":N,"path":"/abs"|null}`, `{"t":"link","message":{…}}`
//! - out `{"t":"event","async":bool,"event":{…}}`, `{"t":"asset","id":N,"status":200,"mime":…,"cache":…,"body":"<base64>"}`, `{"t":"link","message":{…}}`,
//!   `{"t":"pick","id":N,"title":…,"accept":".png,.jpg"}`, `{"t":"download","token":…,"name":…}`
//!
//! Open dialogs become a browser file picker whose upload the host saves into the
//! space; Save dialogs write into the space's `exports/` and hand the browser a
//! one-time download.

use std::collections::HashMap;
use std::io::{BufRead as _, Write as _};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex, mpsc};
use std::time::Duration;

use anyhow::{Context as _, Result};
use base64::Engine as _;
use dugix_core::canvas::dialogs::{Dialogs, Filter};
use serde_json::{Value, json};

use crate::backend::{self, Backend};
use dugix_core::deck::link::Message as LinkMessage;

/// How long an Open dialog waits for the person to pick a file.
const PICK_TIMEOUT: Duration = Duration::from_mins(30);

enum Input {
    Command(String),
    Get { id: u64, uri: String },
    Picked { id: u64, path: Option<PathBuf> },
    Link(LinkMessage),
    Dialog(backend::Answer),
    Poll,
    Closed,
}

/// Serialised writes to stdout, one JSON object per line.
#[derive(Clone)]
struct Out(Arc<Mutex<std::io::Stdout>>);

impl Out {
    fn send(&self, value: &Value) {
        let mut stdout = self
            .0
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        // A closed pipe means the host is gone; the stdin reader ends the loop.
        let _ = writeln!(stdout, "{value}").and_then(|()| stdout.flush());
    }
}

/// Dialogs answered by the browser: Open asks the page to pick and upload a file,
/// Save writes into `exports/` and offers the result as a download.
struct BrowserDialogs {
    out: Out,
    exports: PathBuf,
    next: AtomicU64,
    waiting: Mutex<HashMap<u64, mpsc::Sender<Option<PathBuf>>>>,
    /// Download tokens to the files they may fetch; only files a Save produced.
    downloads: Mutex<HashMap<String, PathBuf>>,
    /// Saves since the last dialog finished, announced once it succeeds.
    fresh: Mutex<Vec<String>>,
}

impl BrowserDialogs {
    fn answer(&self, id: u64, path: Option<PathBuf>) {
        if let Some(waiting) = self.waiting.lock().expect("waiting").remove(&id) {
            let _ = waiting.send(path);
        }
    }

    fn download(&self, token: &str) -> Option<PathBuf> {
        self.downloads
            .lock()
            .expect("downloads")
            .get(token)
            .cloned()
    }

    /// Announce the files the last Save wrote, or forget them if it failed.
    fn settle(&self, succeeded: bool) {
        let tokens = std::mem::take(&mut *self.fresh.lock().expect("fresh"));
        for token in tokens {
            let Some(path) = self.download(&token) else {
                continue;
            };
            if succeeded && path.is_file() {
                let name = path
                    .file_name()
                    .map(|n| n.to_string_lossy().into_owned())
                    .unwrap_or_default();
                self.out
                    .send(&json!({ "t": "download", "token": token, "name": name }));
            } else {
                self.downloads.lock().expect("downloads").remove(&token);
            }
        }
    }
}

impl Dialogs for BrowserDialogs {
    fn open_file(&self, title: &str, _start: Option<&Path>, filters: &[Filter]) -> Option<PathBuf> {
        let id = self.next.fetch_add(1, Ordering::Relaxed);
        let (sender, receiver) = mpsc::channel();
        self.waiting.lock().expect("waiting").insert(id, sender);
        self.out
            .send(&json!({ "t": "pick", "id": id, "title": title, "accept": accept(filters) }));
        let chosen = receiver.recv_timeout(PICK_TIMEOUT).ok().flatten();
        self.waiting.lock().expect("waiting").remove(&id);
        chosen
    }

    fn save_file(
        &self,
        _title: &str,
        _start: Option<&Path>,
        name: &str,
        _filters: &[Filter],
    ) -> Option<PathBuf> {
        std::fs::create_dir_all(&self.exports).ok()?;
        let path = unique(&self.exports, name);
        let token = uuid::Uuid::new_v4().simple().to_string();
        self.downloads
            .lock()
            .expect("downloads")
            .insert(token.clone(), path.clone());
        self.fresh.lock().expect("fresh").push(token);
        Some(path)
    }
}

/// `.png,.jpg` for an `<input accept>`; empty accepts anything.
fn accept(filters: &[Filter]) -> String {
    filters
        .iter()
        .flat_map(|filter| filter.extensions.iter())
        .filter(|extension| **extension != "*")
        .map(|extension| format!(".{extension}"))
        .collect::<Vec<_>>()
        .join(",")
}

/// `name`, or `name (2)` and so on, so an export never overwrites another.
fn unique(dir: &Path, name: &str) -> PathBuf {
    let candidate = dir.join(name);
    if !candidate.exists() {
        return candidate;
    }
    let (stem, extension) = split_name(name);
    let mut n = 2;
    loop {
        let path = dir.join(format!("{stem} ({n}){extension}"));
        if !path.exists() {
            return path;
        }
        n += 1;
    }
}

/// `deck.pdf` → (`deck`, `.pdf`); compound suffixes like `.deck.json` stay whole.
fn split_name(name: &str) -> (&str, &str) {
    for compound in [".deck.json", ".doc.json", ".sheet.json"] {
        if let Some(stem) = name.strip_suffix(compound) {
            return (stem, compound);
        }
    }
    name.rfind('.')
        .filter(|&at| at > 0)
        .map_or((name, ""), |at| name.split_at(at))
}

struct Options {
    files: Option<PathBuf>,
    path: Option<PathBuf>,
}

fn options(args: Vec<PathBuf>) -> Result<Options> {
    let mut files = None;
    let mut path = None;
    let mut args = args.into_iter();
    while let Some(arg) = args.next() {
        if arg.as_os_str() == "--files" {
            files = Some(args.next().context("--files needs a directory")?);
        } else {
            path = Some(arg);
        }
    }
    Ok(Options { files, path })
}

/// The space's files folder: the one named, else the default space's (as the window does).
fn files_dir(space: &dugix_core::space::Space, files: Option<PathBuf>) -> Result<PathBuf> {
    if let Some(files) = files {
        return Ok(files);
    }
    let db = dugix_core::db::Db::open(&space.db_path())?;
    let default_id = db.default_space_id()?;
    let active = db
        .list_spaces()?
        .into_iter()
        .find(|s| s.id == default_id)
        .context("missing active space")?;
    Ok(space.files_dir(&active.name))
}

pub fn run(runtime: &tokio::runtime::Runtime, args: Vec<PathBuf>) -> Result<()> {
    let Options { files, path } = options(args)?;
    let space = dugix_core::space::Space::open()?;
    let files = files_dir(&space, files)?;
    let out = Out(Arc::new(Mutex::new(std::io::stdout())));
    let dialogs = Arc::new(BrowserDialogs {
        out: out.clone(),
        exports: files.join("exports"),
        next: AtomicU64::new(1),
        waiting: Mutex::default(),
        downloads: Mutex::default(),
        fresh: Mutex::default(),
    });
    let mut opened = Backend::launch(path.as_deref(), &files, &space.root)?;
    opened.set_dialogs(dialogs.clone());
    // Linked to the browser's conversation, as an attached window is to the terminal's:
    // focus and comments go out as link messages, activity comes back.
    opened.linked = true;
    opened.hello();
    let backend = Arc::new(Mutex::new(opened));

    let (sender, inputs) = mpsc::channel();
    read_stdin(sender.clone());
    let poll = sender.clone();
    std::thread::spawn(move || {
        while poll.send(Input::Poll).is_ok() {
            std::thread::sleep(Duration::from_millis(500));
        }
    });

    for input in inputs {
        let (event, asynchronous) = match input {
            Input::Closed => break,
            Input::Get { id, uri } => {
                runtime.spawn(serve(
                    Arc::clone(&backend),
                    out.clone(),
                    Arc::clone(&dialogs),
                    id,
                    uri,
                ));
                continue;
            }
            Input::Picked { id, path } => {
                dialogs.answer(id, path);
                continue;
            }
            Input::Link(message) => {
                match backend.lock().expect("backend lock").receive_link(message) {
                    Ok(event) => (Some(event), true),
                    Err(error) => (
                        Some(backend::Event::Error {
                            message: error.to_string(),
                        }),
                        true,
                    ),
                }
            }
            Input::Command(source) => {
                let mut locked = backend.lock().expect("backend lock");
                match locked.prepare_dialog(&source) {
                    // The answer may take minutes; the backend stays free meanwhile.
                    Some(Ok(job)) => {
                        let sender = sender.clone();
                        std::thread::spawn(move || {
                            let _ = sender.send(Input::Dialog(job.ask()));
                        });
                        continue;
                    }
                    Some(Err(error)) => (
                        Some(backend::Event::Error {
                            message: error.to_string(),
                        }),
                        false,
                    ),
                    None => (Some(locked.dispatch(&source)), false),
                }
            }
            Input::Dialog(answer) => {
                let event = backend.lock().expect("backend lock").finish_dialog(answer);
                let failed = matches!(event, backend::Event::Error { .. });
                send_event(&out, Some(event), false);
                dialogs.settle(!failed);
                send_links(&out, &backend);
                continue;
            }
            Input::Poll => match backend.lock().expect("backend lock").poll() {
                Ok(event) => (event, true),
                Err(error) => (
                    Some(backend::Event::Error {
                        message: error.to_string(),
                    }),
                    true,
                ),
            },
        };
        send_event(&out, event, asynchronous);
        send_links(&out, &backend);
    }
    Ok(())
}

/// One file the page asked for: a one-time download, or whatever the window would serve.
async fn serve(
    backend: Arc<Mutex<Backend>>,
    out: Out,
    dialogs: Arc<BrowserDialogs>,
    id: u64,
    uri: String,
) {
    let download = uri
        .strip_prefix("dugix://localhost/__download/")
        .and_then(|token| dialogs.download(token));
    let (status, mime, cache, bytes) = match download {
        Some(file) => match tokio::fs::read(&file).await {
            Ok(bytes) => (200, "application/octet-stream", "no-store", bytes),
            Err(_) => (
                404,
                "text/plain; charset=utf-8",
                "no-store",
                b"Download expired".to_vec(),
            ),
        },
        None => crate::resolve(&backend, &uri).await,
    };
    let body = base64::engine::general_purpose::STANDARD.encode(bytes);
    out.send(&json!({ "t": "asset", "id": id, "status": status, "mime": mime, "cache": cache, "body": body }));
}

/// What the studio tells its conversation (focus, comments), for the host to relay.
fn send_links(out: &Out, backend: &Mutex<Backend>) {
    let messages = std::mem::take(&mut backend.lock().expect("backend lock").outgoing);
    for message in messages {
        match serde_json::to_value(&message) {
            Ok(message) => out.send(&json!({ "t": "link", "message": message })),
            Err(error) => eprintln!("studio bridge: {error}"),
        }
    }
}

fn send_event(out: &Out, event: Option<backend::Event>, asynchronous: bool) {
    let Some(event) = event else { return };
    match serde_json::to_value(&event) {
        Ok(event) => out.send(&json!({ "t": "event", "async": asynchronous, "event": event })),
        Err(error) => eprintln!("studio bridge: {error}"),
    }
}

fn read_stdin(sender: mpsc::Sender<Input>) {
    std::thread::spawn(move || {
        for line in std::io::stdin().lock().lines() {
            let Ok(line) = line else { break };
            let Ok(message) = serde_json::from_str::<Value>(&line) else {
                continue;
            };
            let input = match message["t"].as_str() {
                Some("cmd") => message["body"]
                    .as_str()
                    .map(|body| Input::Command(body.to_owned())),
                Some("get") => match (message["id"].as_u64(), message["uri"].as_str()) {
                    (Some(id), Some(uri)) => Some(Input::Get {
                        id,
                        uri: uri.to_owned(),
                    }),
                    _ => None,
                },
                Some("link") => serde_json::from_value::<LinkMessage>(message["message"].clone())
                    .ok()
                    .map(Input::Link),
                Some("picked") => message["id"].as_u64().map(|id| Input::Picked {
                    id,
                    path: message["path"].as_str().map(PathBuf::from),
                }),
                _ => None,
            };
            if let Some(input) = input
                && sender.send(input).is_err()
            {
                return;
            }
        }
        let _ = sender.send(Input::Closed);
    });
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn exports_never_overwrite_and_keep_compound_suffixes() {
        let dir = std::env::temp_dir().join(format!("dugix-bridge-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&dir).unwrap();
        assert_eq!(unique(&dir, "Q3.pdf"), dir.join("Q3.pdf"));
        std::fs::write(dir.join("Q3.pdf"), b"x").unwrap();
        std::fs::write(dir.join("Launch.deck.json"), b"x").unwrap();
        assert_eq!(unique(&dir, "Q3.pdf"), dir.join("Q3 (2).pdf"));
        assert_eq!(
            unique(&dir, "Launch.deck.json"),
            dir.join("Launch (2).deck.json")
        );
        std::fs::remove_dir_all(&dir).unwrap();
    }

    #[test]
    fn filters_become_an_input_accept_list() {
        let filters = [
            Filter {
                name: "Images",
                extensions: &["png", "jpg"],
            },
            Filter {
                name: "All",
                extensions: &["*"],
            },
        ];
        assert_eq!(accept(&filters), ".png,.jpg");
        assert_eq!(accept(&[]), "");
    }

    #[test]
    fn arguments_take_a_files_directory_and_an_optional_file() {
        let parsed = options(vec![
            "--files".into(),
            "/space/files".into(),
            "decks/a.deck.json".into(),
        ])
        .unwrap();
        assert_eq!(parsed.files, Some(PathBuf::from("/space/files")));
        assert_eq!(parsed.path, Some(PathBuf::from("decks/a.deck.json")));
        assert!(options(vec!["--files".into()]).is_err());
    }
}
