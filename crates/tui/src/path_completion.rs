//! Local path suggestions shared by the composer and path fields.

use std::path::{Path, PathBuf};

use crossterm::event::{KeyCode, KeyEvent};
use dugix_core::{app::COMMANDS, filesearch};

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum Kind {
    Directory,
    File,
    Image,
    Studio,
}

impl Kind {
    fn includes(self, path: &Path, is_dir: bool) -> bool {
        if is_dir {
            return true;
        }
        match self {
            Self::Directory => false,
            Self::File => path.is_file(),
            Self::Image => path
                .extension()
                .and_then(|ext| ext.to_str())
                .is_some_and(crate::image_viewer::is_image_extension),
            Self::Studio => path
                .file_name()
                .and_then(|name| name.to_str())
                .is_some_and(|name| {
                    [".deck.json", ".doc.json", ".sheet.json"]
                        .iter()
                        .any(|ext| name.ends_with(ext))
                }),
        }
    }
}

/// Return the kind and byte offset of a command's unquoted path argument.
/// Completion preserves the command, any mode name, aliases, and spaces.
pub(crate) fn argument(text: &str) -> Option<(Kind, usize)> {
    if text.contains('\n') {
        return None;
    }
    let command = text.strip_prefix('/')?;
    let end = command.find(char::is_whitespace)?;
    let token = &command[..end];
    let canonical = COMMANDS
        .iter()
        .find(|c| c.name == token || c.aliases.contains(&token))
        .map_or(token, |c| c.name);
    let mut tail = &command[end..];
    let kind = match canonical {
        "agent" | "auto" => Kind::Directory,
        "mode" => {
            tail = tail.trim_start();
            let end = tail.find(char::is_whitespace)?;
            if !matches!(&tail[..end], "agent" | "auto") {
                return None;
            }
            tail = &tail[end..];
            Kind::Directory
        }
        "view" => Kind::Image,
        "studio" => Kind::Studio,
        _ => return None,
    };
    let offset = text.len() - tail.trim_start().len();
    if kind == Kind::Image && crate::image_viewer::is_remote(&text[offset..]) {
        return None;
    }
    Some((kind, offset))
}

#[derive(Default)]
pub(crate) struct PathMenu {
    query: Option<(Kind, String)>,
    pub(crate) items: Vec<String>,
    pub(crate) selected: usize,
}

pub(crate) enum Action {
    None,
    Handled,
    Insert(String),
}

pub(crate) fn cwd() -> PathBuf {
    std::env::current_dir().unwrap_or_else(|_| PathBuf::from("."))
}

impl PathMenu {
    pub(crate) fn reset(&mut self) {
        *self = Self::default();
    }

    pub(crate) fn refresh(
        &mut self,
        kind: Kind,
        query: &str,
        base: &Path,
        fallback: Option<&Path>,
    ) {
        if self
            .query
            .as_ref()
            .is_some_and(|(k, q)| *k == kind && q == query)
        {
            return;
        }
        self.query = Some((kind, query.to_owned()));
        self.selected = 0;
        let home = std::env::home_dir().unwrap_or_else(|| PathBuf::from("/"));
        self.items = candidates(kind, query, base, fallback, &home);
    }

    /// Enter keeps its existing meaning (run, import, or next field).
    pub(crate) fn key(&mut self, key: KeyEvent) -> Action {
        if self.items.is_empty() || !key.modifiers.is_empty() {
            return Action::None;
        }
        match key.code {
            KeyCode::Up => {
                self.selected = (self.selected + self.items.len() - 1) % self.items.len();
            }
            KeyCode::Down => self.selected = (self.selected + 1) % self.items.len(),
            KeyCode::Esc => self.items.clear(),
            KeyCode::Tab => return Action::Insert(self.items[self.selected].clone()),
            _ => return Action::None,
        }
        Action::Handled
    }
}

fn candidates(
    kind: Kind,
    query: &str,
    base: &Path,
    fallback: Option<&Path>,
    home: &Path,
) -> Vec<String> {
    let prefix = if query == "~" {
        "~/"
    } else {
        query.rfind('/').map_or("", |i| &query[..=i])
    };
    let mut items = Vec::new();
    let relative = !Path::new(query).is_absolute() && !prefix.starts_with("~/");
    for root in std::iter::once(base).chain(fallback.filter(|_| relative)) {
        for entry in filesearch::complete_in(query, root, home, |p, dir| kind.includes(p, dir)) {
            let Some(name) = entry.path.file_name().and_then(|name| name.to_str()) else {
                continue;
            };
            if name.chars().any(char::is_control) || name.trim_end() != name {
                continue;
            }
            let suffix = if entry.is_dir { "/" } else { "" };
            // Space images are resolved second by /view; insert an absolute path
            // if a local file would shadow this candidate.
            let candidate = format!("{prefix}{name}{suffix}");
            let candidate = if root != base && !entry.is_dir && base.join(&candidate).is_file() {
                format!("{}", entry.path.display())
            } else {
                candidate
            };
            if candidate != query && !items.contains(&candidate) {
                items.push(candidate);
                if items.len() == 40 {
                    return items;
                }
            }
        }
    }
    items
}
