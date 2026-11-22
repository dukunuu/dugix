//! The fleet in the browser: each agent's live terminal (the same vt100 screen
//! the TUI attaches to), typing and resizing it, its changes, and a directory
//! browser so agents, shells and jobs can start in any folder on the host.

use std::hash::{Hash as _, Hasher as _};
use std::path::{Path, PathBuf};

use anyhow::{Context as _, Result, anyhow, bail};
use serde_json::{Value, json};

use crate::app::{App, AppCommand, FleetAction};

/// Most directory entries one listing returns.
const MAX_ENTRIES: usize = 500;

pub(super) fn dispatch(
    app: &mut App,
    method: &str,
    path: &str,
    query: &str,
    body: &[u8],
    local: bool,
) -> Result<Value> {
    let param = |name: &str| super::api::query_param(query, name).unwrap_or_default();
    let payload: Value = if body.is_empty() {
        Value::Null
    } else {
        serde_json::from_slice(body)?
    };
    let id = || -> Result<u64> {
        payload["id"]
            .as_u64()
            .or_else(|| param("id").parse().ok())
            .ok_or_else(|| anyhow!("missing agent id"))
    };
    match (method, path) {
        ("GET", "/v1/console/agents/screen") => screen(app, id()?, &param("since")),
        ("POST", "/v1/console/agents/input") => {
            let id = id()?;
            let info = app.fleet.info(id).context("no such agent")?;
            // The person's own shell is theirs to type into, as in the TUI.
            if info.manual && !local {
                bail!("only a browser on the host machine can type into your own terminal");
            }
            let data = payload["data"].as_str().unwrap_or_default();
            if payload["paste"] == true {
                app.fleet.paste(id, data)?;
            } else {
                app.fleet.write(id, data.as_bytes())?;
            }
            app.fleet.scroll(id, 0);
            Ok(json!({ "ok": true }))
        }
        ("POST", "/v1/console/agents/resize") => {
            let rows = dimension(&payload["rows"])?;
            let cols = dimension(&payload["cols"])?;
            app.fleet.resize(id()?, rows, cols);
            Ok(json!({ "ok": true }))
        }
        ("POST", "/v1/console/agents/scroll") => {
            let rows = payload["rows"]
                .as_u64()
                .and_then(|rows| usize::try_from(rows).ok())
                .unwrap_or(0);
            app.fleet.scroll(id()?, rows);
            Ok(json!({ "ok": true }))
        }
        ("GET", "/v1/console/agents/diff") => Ok(json!({ "diff": app.fleet.diff(id()?)? })),
        ("POST", "/v1/console/agents/start") => start(app, &payload, local),
        ("GET", "/v1/console/dirs") => dirs(&param("path"), param("hidden") == "1"),
        _ => bail!("unknown fleet route"),
    }
}

fn dimension(value: &Value) -> Result<u16> {
    value
        .as_u64()
        .and_then(|value| u16::try_from(value).ok())
        .filter(|value| (2..=500).contains(value))
        .ok_or_else(|| anyhow!("terminal size must be 2–500"))
}

/// The screen as escape codes that redraw it exactly; `since` skips an
/// unchanged screen so idle terminals cost nothing.
fn screen(app: &App, id: u64, since: &str) -> Result<Value> {
    let info = app.fleet.info(id).context("no such agent")?;
    let (state, size, cursor, hidden) = app
        .fleet
        .with_screen(id, |screen| {
            (
                screen.state_formatted(),
                screen.size(),
                screen.cursor_position(),
                screen.hide_cursor(),
            )
        })
        .context("the agent has no screen")?;
    let mut hasher = std::collections::hash_map::DefaultHasher::new();
    state.hash(&mut hasher);
    let revision = format!("{:016x}", hasher.finish());
    let alive = !matches!(info.state, crate::fleet::State::Exited(_));
    if revision == since {
        return Ok(json!({ "unchanged": true, "revision": revision, "alive": alive }));
    }
    Ok(json!({
        "revision": revision,
        "ansi": state,
        "rows": size.0.get(),
        "cols": size.1.get(),
        "cursor": [cursor.0, cursor.1],
        "cursor_hidden": hidden,
        "alive": alive,
        "manual": info.manual,
    }))
}

/// Start an agent CLI or a shell in a chosen folder.
fn start(app: &mut App, payload: &Value, local: bool) -> Result<Value> {
    let cwd = match payload["cwd"].as_str().filter(|cwd| !cwd.trim().is_empty()) {
        Some(cwd) => {
            let path = expand(cwd);
            if !path.is_dir() {
                bail!("{} is not a folder on the host", path.display());
            }
            Some(path)
        }
        None => None,
    };
    let isolate = payload["isolate"] != false;
    let role = payload["role"]
        .as_str()
        .filter(|role| !role.trim().is_empty())
        .map(str::to_string);
    let action = if payload["shell"] == true {
        if !local {
            bail!("shell terminals can only be opened from a browser on the host machine");
        }
        FleetAction::Shell {
            command: payload["command"].as_str().unwrap_or_default().to_string(),
            isolate,
            role,
            cwd,
        }
    } else {
        let kind = serde_json::from_value(payload["kind"].clone())
            .map_err(|_| anyhow!("unknown agent kind"))?;
        let prompt = payload["prompt"].as_str().unwrap_or_default().trim();
        if prompt.is_empty() {
            bail!("an agent needs a task");
        }
        FleetAction::Start {
            kind,
            prompt: prompt.to_string(),
            model: payload["model"]
                .as_str()
                .filter(|model| !model.trim().is_empty())
                .map(str::to_string),
            isolate,
            skip_approvals: false,
            role,
            cwd,
        }
    };
    let before = app.fleet.list(None).iter().map(|agent| agent.id).max();
    app.execute(AppCommand::Fleet { action })?;
    let started = app
        .fleet
        .list(None)
        .iter()
        .map(|agent| agent.id)
        .max()
        .filter(|id| Some(*id) != before);
    Ok(json!({ "id": started }))
}

fn home() -> PathBuf {
    std::env::var_os("HOME").map_or_else(|| PathBuf::from("/"), PathBuf::from)
}

fn expand(path: &str) -> PathBuf {
    let path = path.trim();
    match path.strip_prefix('~') {
        Some(rest) => home().join(rest.trim_start_matches('/')),
        None => PathBuf::from(path),
    }
}

/// One folder's subfolders, marking git repositories; starts at the home folder.
fn dirs(path: &str, hidden: bool) -> Result<Value> {
    let path = if path.trim().is_empty() {
        home()
    } else {
        expand(path)
    };
    let path = path
        .canonicalize()
        .with_context(|| format!("{} does not exist", path.display()))?;
    if !path.is_dir() {
        bail!("{} is not a folder", path.display());
    }
    let mut entries = std::fs::read_dir(&path)
        .with_context(|| format!("cannot read {}", path.display()))?
        .filter_map(Result::ok)
        .filter(|entry| entry.file_type().is_ok_and(|kind| kind.is_dir()))
        .filter_map(|entry| {
            let name = entry.file_name().to_string_lossy().into_owned();
            (hidden || !name.starts_with('.')).then(|| (name, entry.path()))
        })
        .collect::<Vec<_>>();
    entries.sort_by_key(|(name, _)| name.to_lowercase());
    let truncated = entries.len() > MAX_ENTRIES;
    entries.truncate(MAX_ENTRIES);
    let rows = entries
        .iter()
        .map(|(name, child)| json!({ "name": name, "path": child, "git": is_repo(child) }))
        .collect::<Vec<_>>();
    Ok(json!({
        "path": path,
        "parent": path.parent(),
        "home": home(),
        "git": is_repo(&path),
        "entries": rows,
        "truncated": truncated,
    }))
}

fn is_repo(path: &Path) -> bool {
    path.join(".git").exists()
}
