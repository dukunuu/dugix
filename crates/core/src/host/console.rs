//! Read surface the browser console needs to match the terminal UI: the
//! command catalog, every space with its conversations, runtime state, jobs,
//! connectors, memory, the harness report, the studio library and the fleet.
//! Mutations go through `/v1/command` as `AppCommand`s; the only writes here
//! are model preferences, which the terminal also keeps outside the command set.

use anyhow::{Result, anyhow, bail};
use serde_json::{Value, json};

use crate::app::{App, AppCommand, COMMANDS};

/// The terminal's keymap and motion settings; the browser honours the same values.
const KEYMAP_SETTING: &str = "keymap";
const MOTION_SETTING: &str = "motion";

/// Dispatch one `/v1/console/*` request.
pub(super) fn dispatch(
    app: &mut App,
    method: &str,
    path: &str,
    body: &[u8],
    local: bool,
) -> Result<Value> {
    match (method, path) {
        ("GET", "/v1/console/commands") => Ok(commands(app)),
        ("GET", "/v1/console/tree") => tree(app),
        ("GET", "/v1/console/state") => Ok(state(app)),
        ("GET", "/v1/console/models") => Ok(models(app)),
        ("POST", "/v1/console/favorite") => favorite(app, body),
        ("POST", "/v1/console/reasoning") => reasoning(app, body),
        ("GET", "/v1/console/jobs") => jobs(app),
        ("GET", "/v1/console/connectors") => Ok(connectors(app)),
        ("GET", "/v1/console/memory") => memory(app),
        ("GET", "/v1/console/harness") => harness(app),
        ("GET", "/v1/console/library") => Ok(library(app)),
        ("GET", "/v1/console/agents") => Ok(agents(app)),
        ("POST", "/v1/console/space/rename") => rename_space(app, body),
        ("POST", "/v1/console/space/delete") => delete_space(app, body),
        ("POST", "/v1/console/run") => run(app, body, local),
        ("POST", "/v1/console/pref") => pref(app, body),
        ("POST", "/v1/console/harpoon") => harpoon(app, body),
        ("POST", "/v1/console/connector/local") => local_connector(app, body),
        _ => bail!("unknown console route"),
    }
}

fn commands(app: &App) -> Value {
    let builtins = COMMANDS
        .iter()
        .map(|command| json!({ "name": command.name, "desc": command.desc, "aliases": command.aliases }))
        .collect::<Vec<_>>();
    let skills = app
        .skills
        .iter()
        .map(|skill| json!({ "name": skill.name, "desc": skill.description }))
        .collect::<Vec<_>>();
    json!({ "commands": builtins, "skills": skills })
}

fn tree(app: &App) -> Result<Value> {
    let spaces = app
        .db
        .list_spaces()?
        .into_iter()
        .map(|space| {
            let sessions = app
                .db
                .list_sessions(&space.id)?
                .into_iter()
                .map(|session| {
                    json!({
                        "id": session.id, "title": session.title, "slug": session.slug,
                        "kind": session.kind, "created_at": session.created_at,
                    })
                })
                .collect::<Vec<_>>();
            Ok(json!({
                "id": space.id, "name": space.name, "created_at": space.created_at,
                "active": space.id == app.active_space.id, "sessions": sessions,
            }))
        })
        .collect::<Result<Vec<_>>>()?;
    let ids = app
        .db
        .list_spaces()?
        .into_iter()
        .map(|space| (space.name, space.id))
        .collect::<std::collections::HashMap<_, _>>();
    // Recent conversations across every space, newest first: the harpoon list.
    let recent = app
        .db
        .recent_session_shortcuts(30)?
        .into_iter()
        .filter_map(|chat| {
            ids.get(&chat.space)
                .map(|space_id| json!({ "id": chat.id, "title": chat.title, "space": chat.space, "space_id": space_id }))
        })
        .collect::<Vec<_>>();
    Ok(json!({ "active_space_id": app.active_space.id, "spaces": spaces, "recent": recent }))
}

fn state(app: &App) -> Value {
    json!({
        "work_mode": if app.work_mode.is_agent() { "agent" } else { "chat" },
        "workspace_root": app.workspace.as_ref().map(|workspace| workspace.root().to_string_lossy().into_owned()),
        "reply_style": app.settings.reply_style,
        "reply_styles": crate::app::REPLY_STYLES,
        "verbosity": app.verbosity,
        "training": app.training_enabled(),
        "incognito": app.incognito,
        "remote_images": app.settings.remote_images,
        "cache_lifetime": app.settings.cache_lifetime,
        "cache_long_openai": app.settings.cache_long_openai,
        "queued": app.queued_messages(),
        "context_used": app.context_used(),
        "context_limit": app.context_limit(),
        "skill_armed": app.forced_skill,
        // The terminal's default keymap is vim unless it was switched off.
        "keymap": if app.db.setting(KEYMAP_SETTING).as_deref() == Some("standard") { "standard" } else { "vim" },
        "harpoon": crate::harpoon::load(&app.db),
        "motion": app.db.setting(MOTION_SETTING).as_deref() != Some("off"),
        "local": app.saved.local.as_ref().map(|config| json!({
            "provider": config.provider.label(), "endpoint": config.endpoint(),
        })),
        "approval": app.approvals.pending_request.as_ref().map(|request| json!({
            "tool": request.tool, "action": request.action, "summary": request.summary,
            "class": request.class, "detail": request.detail, "allow_session": request.allow_session,
            "connector": request.class.as_deref() == Some(crate::connectors::exec::CLASS),
        })),
    })
}

fn models(app: &App) -> Value {
    let rows = app
        .models
        .iter()
        .map(|model| {
            let id = crate::app::composite_id(model);
            json!({
                "id": id,
                "name": model.name,
                "wire_id": model.id,
                "backend": model.backend.name(),
                "context_length": model.context_length,
                "favorite": app.favorites.contains(&id),
                "images": model.supports_images,
                "efforts": model.reasoning_efforts.iter().map(|effort| effort.as_str()).collect::<Vec<_>>(),
                "effort": app.reasoning_of(&id),
                "pricing": model.pricing.as_ref().map(|price| json!({ "prompt": price.prompt, "completion": price.completion })),
            })
        })
        .collect::<Vec<_>>();
    json!({ "current": app.current_model, "models": rows })
}

fn model_id(app: &App, payload: &Value) -> Result<String> {
    let id = payload["id"]
        .as_str()
        .ok_or_else(|| anyhow!("missing id"))?;
    if !app
        .models
        .iter()
        .any(|model| crate::app::composite_id(model) == id)
    {
        bail!("unknown model");
    }
    Ok(id.to_string())
}

fn favorite(app: &mut App, body: &[u8]) -> Result<Value> {
    let payload: Value = serde_json::from_slice(body)?;
    let id = model_id(app, &payload)?;
    let on = app.db.toggle_favorite(&id)?;
    if on {
        app.favorites.insert(id);
    } else {
        app.favorites.remove(&id);
    }
    Ok(json!({ "favorite": on }))
}

fn reasoning(app: &mut App, body: &[u8]) -> Result<Value> {
    let payload: Value = serde_json::from_slice(body)?;
    let id = model_id(app, &payload)?;
    let effort = payload["effort"]
        .as_str()
        .filter(|effort| !effort.is_empty());
    if let Some(effort) = effort
        && !app.effort_accepted(&id, effort)
    {
        bail!("this model does not accept that reasoning effort");
    }
    app.db.set_reasoning(&id, effort)?;
    match effort {
        Some(effort) => app.reasoning.insert(id, effort.to_string()),
        None => app.reasoning.remove(&id),
    };
    Ok(json!({ "effort": effort }))
}

fn jobs(app: &App) -> Result<Value> {
    let device = app.db.device_id()?;
    let runs = app.db.list_job_runs()?;
    let jobs = app
        .db
        .list_jobs()?
        .into_iter()
        .map(|job| {
            let recent = runs
                .iter()
                .filter(|run| run.job_id == job.id)
                .take(5)
                .map(|run| {
                    json!({
                        "id": run.id, "started_at": run.started_at, "finished_at": run.finished_at,
                        "status": run.status, "iters": run.iters, "cost_usd": run.cost_usd,
                        "branch": run.branch, "summary": run.summary,
                    })
                })
                .collect::<Vec<_>>();
            json!({
                "id": job.id, "space_id": job.space_id, "session_id": job.session_id,
                "owned": job.device_id == device, "enabled": job.enabled > 0,
                "last_run_at": job.last_run_at, "spec": job.spec, "runs": recent,
            })
        })
        .collect::<Vec<_>>();
    Ok(
        json!({ "jobs": jobs, "root": app.workspace.as_ref().map(|workspace| workspace.root().to_string_lossy().into_owned()) }),
    )
}

fn connectors(app: &App) -> Value {
    let rows = app
        .connectors
        .infos()
        .into_iter()
        .map(|info| {
            let (status, detail) = match &info.status {
                crate::connectors::registry::Status::Connecting => ("connecting", String::new()),
                crate::connectors::registry::Status::Connected { tools } => {
                    ("connected", format!("{tools} tools"))
                }
                crate::connectors::registry::Status::NeedsAuth { .. } => {
                    ("needs_auth", "needs its token".into())
                }
                crate::connectors::registry::Status::Error(error) => ("error", error.clone()),
                crate::connectors::registry::Status::Disabled => ("disabled", String::new()),
            };
            let tools = app
                .connectors
                .tool_rows(&info.name)
                .into_iter()
                .map(|tool| {
                    json!({
                        "name": tool.name, "title": tool.title, "description": tool.description,
                        "words": tool.words, "read_only": tool.read_only,
                        "policy": tool.policy.map(|policy| format!("{policy:?}").to_lowercase()),
                    })
                })
                .collect::<Vec<_>>();
            json!({
                "name": info.name, "target": info.target, "remote": info.remote,
                "enabled": info.enabled, "status": status, "detail": detail,
                "tool_count": info.tool_count, "skipped": info.skipped,
                "server_name": info.server_name, "tools": tools,
            })
        })
        .collect::<Vec<_>>();
    json!({ "connectors": rows })
}

fn memory(app: &App) -> Result<Value> {
    let snapshot = crate::memory::snapshot(app.db.conn(), &app.active_space.id)?;
    let chapters = snapshot
        .chapters
        .iter()
        .filter(|chapter| chapter.deleted_at.is_none())
        .map(|chapter| {
            let facts = snapshot
                .facts
                .iter()
                .filter(|fact| fact.chapter_id == chapter.id && fact.deleted_at.is_none())
                .map(|fact| json!({ "id": fact.id, "text": fact.text, "updated_at": fact.updated_at }))
                .collect::<Vec<_>>();
            json!({
                "id": chapter.id, "title": chapter.title, "description": chapter.description,
                "pinned": chapter.pinned, "shared_with": chapter.shared_with,
                "updated_at": chapter.updated_at, "facts": facts,
            })
        })
        .collect::<Vec<_>>();
    Ok(json!({ "space_id": app.active_space.id, "chapters": chapters }))
}

fn harness(app: &App) -> Result<Value> {
    let since = (chrono::Utc::now() - chrono::Duration::days(7)).to_rfc3339();
    let summary = app.db.harness_summary(&since)?;
    let rows = summary
        .rows
        .iter()
        .map(|row| {
            json!({
                "tool": row.tool, "action": row.action, "error_kind": row.error_kind,
                "count": row.count, "last_at": row.last_at, "last_session_id": row.last_session_id,
            })
        })
        .collect::<Vec<_>>();
    Ok(
        json!({ "since": since, "calls": summary.calls, "failures": summary.failures, "rows": rows }),
    )
}

fn library(app: &App) -> Value {
    let files = app.space.files_dir(&app.active_space.name);
    let entries = crate::canvas::library(&files)
        .into_iter()
        .map(|entry| {
            json!({
                "kind": format!("{:?}", entry.kind).to_lowercase(), "path": entry.relative,
                "title": entry.title, "modified": entry.modified, "count": entry.count,
                "design": entry.design,
            })
        })
        .collect::<Vec<_>>();
    json!({ "entries": entries })
}

fn agents(app: &App) -> Value {
    let rows = app
        .fleet
        .list(None)
        .into_iter()
        .map(|agent| {
            let state = match agent.state {
                crate::fleet::State::Working => "working".to_string(),
                crate::fleet::State::Blocked => "blocked".to_string(),
                crate::fleet::State::Idle => "idle".to_string(),
                crate::fleet::State::Exited(code) => format!("exited {code}"),
            };
            json!({
                "id": agent.id, "name": agent.name(), "session_id": agent.session_id,
                "title": agent.title, "role": agent.role, "home": agent.home.to_string_lossy(),
                "manual": agent.manual, "state": state, "uptime_secs": agent.uptime.as_secs(),
                "last_line": agent.last_line, "branch": agent.branch,
                "changes": agent.changes.map(crate::fleet::Changes::label),
                "check": agent.check.as_ref().map(|check| json!({
                    "label": check.label(),
                    "running": matches!(check, crate::fleet::Check::Running { .. }),
                    "passed": matches!(check, crate::fleet::Check::Done { code: Some(0), .. }),
                    "tail": match check { crate::fleet::Check::Done { tail, .. } => tail.clone(), crate::fleet::Check::Running { .. } => String::new() },
                })),
            })
        })
        .collect::<Vec<_>>();
    let root = app
        .workspace
        .as_ref()
        .map(|workspace| workspace.root().to_string_lossy().into_owned())
        .or_else(|| {
            std::env::current_dir()
                .ok()
                .map(|dir| dir.to_string_lossy().into_owned())
        });
    let kinds: Vec<&str> = crate::fleet::Kind::installed()
        .into_iter()
        .map(crate::fleet::Kind::name)
        .collect();
    json!({ "agents": rows, "kinds": kinds, "default_cwd": root })
}

fn named_space(app: &App, payload: &Value) -> Result<crate::db::Space> {
    let id = payload["id"]
        .as_str()
        .ok_or_else(|| anyhow!("missing id"))?;
    let space = app
        .db
        .list_spaces()?
        .into_iter()
        .find(|space| space.id == id)
        .ok_or_else(|| anyhow!("unknown space"))?;
    if space.name == crate::db::DEFAULT_SPACE {
        bail!("the default space cannot be renamed or deleted");
    }
    Ok(space)
}

/// Rename a space, its directory and its served apps, as the terminal picker does.
fn rename_space(app: &mut App, body: &[u8]) -> Result<Value> {
    let payload: Value = serde_json::from_slice(body)?;
    let space = named_space(app, &payload)?;
    let name = payload["name"]
        .as_str()
        .unwrap_or_default()
        .trim()
        .to_string();
    if name.is_empty() || name.chars().count() > 80 || name.contains(['/', '\\']) {
        bail!("space names are 1–80 characters without slashes");
    }
    if app.db.list_spaces()?.iter().any(|other| other.name == name) {
        bail!("a space with that name already exists");
    }
    app.db.rename_space(&space.id, &name)?;
    app.space.rename_space_dir(&space.name, &name)?;
    if let Some(registry) = app
        .app_server
        .as_ref()
        .map(crate::appserver::AppServer::registry)
    {
        registry.rename_space(&space.name, &name);
    }
    if app.active_space.id == space.id {
        app.active_space.name.clone_from(&name);
        app.refresh_toolbox();
    }
    Ok(json!({ "id": space.id, "name": name }))
}

/// Delete a space with its conversations and files; the default space stays.
fn delete_space(app: &mut App, body: &[u8]) -> Result<Value> {
    let payload: Value = serde_json::from_slice(body)?;
    let space = named_space(app, &payload)?;
    app.db.delete_space(&space.id)?;
    app.space.remove_space_dir(&space.name)?;
    if app.active_space.id == space.id {
        app.switch_to_default_space()?;
    }
    Ok(json!({ "deleted": space.id }))
}

/// Parse a slash line exactly as the terminal does. Commands that only open a
/// terminal popup are returned for the browser to show; the rest run here.
fn run(app: &mut App, body: &[u8], local: bool) -> Result<Value> {
    let payload: Value = serde_json::from_slice(body)?;
    let line = payload["line"].as_str().unwrap_or_default().trim();
    let line = line.strip_prefix('/').unwrap_or(line);
    let command = app
        .parse_command(line)
        .map_err(|message| anyhow!(message))?;
    if !local
        && matches!(
            command,
            AppCommand::Fleet {
                action: crate::app::FleetAction::Shell { .. }
            }
        )
    {
        bail!("shell terminals can only be opened from a browser on the host machine");
    }
    let frontend = is_frontend(&command);
    let value = serde_json::to_value(&command)?;
    if !frontend {
        app.execute(command)?;
    }
    Ok(json!({ "command": value, "frontend": frontend }))
}

/// Keymap (`vim` or `standard`) and motion (`on` or `off`), shared with the terminal.
fn pref(app: &mut App, body: &[u8]) -> Result<Value> {
    let payload: Value = serde_json::from_slice(body)?;
    let value = payload["value"].as_str().unwrap_or_default();
    let (key, value) = match (payload["key"].as_str().unwrap_or_default(), value) {
        ("keymap", "vim" | "on") => (KEYMAP_SETTING, "vim"),
        ("keymap", "standard" | "off") => (KEYMAP_SETTING, "standard"),
        ("motion", "on" | "off") => (MOTION_SETTING, value),
        _ => bail!("use keymap vim|standard or motion on|off"),
    };
    app.db.set_setting(key, value)?;
    app.push_status(match key {
        KEYMAP_SETTING => format!("vim keys: {}", if value == "vim" { "on" } else { "off" }),
        _ => format!("motion: {value}"),
    });
    Ok(json!({ "key": key, "value": value }))
}

/// Add a connector that runs a local command. The HTTP layer only routes this
/// from a browser on the host machine itself (loopback, no proxy headers), the
/// same trust the terminal's `/connectors add` has.
fn local_connector(app: &mut App, body: &[u8]) -> Result<Value> {
    let payload: Value = serde_json::from_slice(body)?;
    let name = payload["name"].as_str().unwrap_or_default().trim();
    let command = payload["command"].as_str().unwrap_or_default();
    let argv = crate::connectors::split_argv(command).map_err(|error| anyhow!(error))?;
    if name.is_empty() || argv.is_empty() {
        bail!("a local connector needs a name and a command");
    }
    let mut config = crate::connectors::config::ConnectorConfig::local(argv);
    if payload["bearer"] == true {
        config.auth = crate::connectors::AuthKind::Bearer;
    }
    app.connectors.add(name, config)?;
    app.push_status(format!("connector {name} added · connecting…"));
    Ok(json!({ "ok": true }))
}

/// Pin a conversation to slot 1–9 (or clear it), shared with the terminal.
fn harpoon(app: &mut App, body: &[u8]) -> Result<Value> {
    let payload: Value = serde_json::from_slice(body)?;
    let slot = payload["slot"]
        .as_u64()
        .and_then(|slot| usize::try_from(slot).ok())
        .filter(|slot| (1..=9).contains(slot))
        .ok_or_else(|| anyhow!("harpoon slots are numbered 1–9"))?;
    let mut pins = crate::harpoon::load(&app.db);
    match payload["session_id"].as_str().filter(|id| !id.is_empty()) {
        Some(id) => {
            if app.db.get_session(id)?.is_none() {
                bail!("unknown conversation");
            }
            for pin in &mut pins {
                if pin.as_deref() == Some(id) {
                    *pin = None;
                }
            }
            pins[slot - 1] = Some(id.to_string());
        }
        None => pins[slot - 1] = None,
    }
    crate::harpoon::save(&app.db, &pins)?;
    Ok(json!({ "harpoon": pins }))
}

/// Commands that open a terminal popup: the browser shows the matching screen.
/// `App::execute` leaves every one of these alone, so running them on the host
/// would do nothing.
fn is_frontend(command: &AppCommand) -> bool {
    matches!(
        command,
        AppCommand::Quit
            | AppCommand::OpenSessionPicker
            | AppCommand::Harpoon { .. }
            | AppCommand::OpenSpacePicker
            | AppCommand::OpenModelPicker
            | AppCommand::OpenLogin
            | AppCommand::OpenSwarm
            | AppCommand::OpenSettings
            | AppCommand::SetTheme { .. }
            | AppCommand::SetKeymap { .. }
            | AppCommand::SetMotion { .. }
            | AppCommand::OpenCopyMenu
            | AppCommand::OpenSkills
            | AppCommand::OpenFiles { .. }
            | AppCommand::OpenApps
            | AppCommand::OpenConnectors
            | AppCommand::OpenStudio { .. }
            | AppCommand::PinPanel { .. }
            | AppCommand::OpenLibrary
            | AppCommand::OpenAgents
            | AppCommand::OpenImage { .. }
            | AppCommand::OpenUsage
            | AppCommand::OpenJobForm
            | AppCommand::OpenHelp
            | AppCommand::Watch { topic: None }
            | AppCommand::Harness
            | AppCommand::Memory {
                action: crate::app::MemoryAction::Edit
            }
            | AppCommand::Fleet {
                action: crate::app::FleetAction::Open
            }
            | AppCommand::Queue {
                action: crate::app::QueueAction::List
            }
    ) || matches!(command, AppCommand::ConfigureLocal { spec } if spec.trim().is_empty())
}

#[cfg(test)]
mod tests {
    use super::*;

    /// The browser shell's command router, checked as text so the two stay in step.
    const WEB_APP: &str = include_str!("../../../../web/src/App.tsx");
    const WEB_PANELS: &str = include_str!("../../../../web/src/LivePanel.tsx");

    /// Arguments that make each command parse to its real action.
    fn sample(name: &str, word: &str) -> String {
        let args = match (word, name) {
            ("unpin" | "unpin-panel", _) => "counter",
            ("rename-panel", _) => "counter tally",
            (_, name) => match name {
                "view" => "chart.png",
                "style" => "plain",
                "job" => "new",
                "mode" => "chat",
                "improve" => "the tests",
                "research" => "rust async runtimes",
                "watch" => "rust releases",
                "memory" => "tidy",
                "theme" => "dark",
                "vim" => "on",
                "motion" => "off",
                "queue" => "clear",
                "harpoon" => "pin 2",
                "studio" => "decks/launch.deck.json",
                _ => "",
            },
        };
        format!("{word} {args}").trim().to_string()
    }

    fn variant(command: &AppCommand) -> String {
        match serde_json::to_value(command).expect("commands serialize") {
            Value::String(name) => name,
            Value::Object(map) => map.keys().next().cloned().unwrap_or_default(),
            other => panic!("unexpected command shape {other}"),
        }
    }

    #[test]
    fn every_terminal_command_runs_on_the_host_or_opens_a_browser_screen() {
        let app = crate::app::tests::app_with_key();
        let mut audited = Vec::new();
        for command in COMMANDS {
            for word in std::iter::once(command.name).chain(command.aliases.iter().copied()) {
                let line = sample(command.name, word);
                let parsed = app
                    .parse_command(&line)
                    .unwrap_or_else(|error| panic!("/{line} does not parse: {error}"));
                // Bare forms open their popup; check both.
                let bare = app.parse_command(word).ok();
                for parsed in std::iter::once(parsed).chain(bare) {
                    if is_frontend(&parsed) {
                        let name = variant(&parsed);
                        assert!(
                            WEB_APP.contains(&format!("case \"{name}\"")),
                            "/{word} opens the {name} popup, which the browser does not route"
                        );
                    }
                    audited.push(format!("/{word} → {}", variant(&parsed)));
                }
            }
        }
        // `research!` and `fleet` parse outside the catalog.
        for line in ["research! topic", "fleet"] {
            let parsed = app.parse_command(line).unwrap();
            if is_frontend(&parsed) {
                assert!(WEB_APP.contains(&format!("case \"{}\"", variant(&parsed))));
            }
        }
        assert!(audited.len() >= COMMANDS.len());
    }

    /// Every command `App::execute` leaves to the frontend must be one the
    /// browser takes over; otherwise `/v1/console/run` would silently do nothing.
    #[test]
    fn commands_the_core_leaves_to_frontends_are_all_browser_routed() {
        let commands = include_str!("../app/commands.rs");
        let execute = &commands[commands.find("pub fn execute").expect("execute")..];
        let arm = &execute[execute.find("match cmd {").expect("match")
            ..execute.find("=> {}").expect("no-op arm")];
        let console = include_str!("console.rs");
        let routed = &console[console.find("fn is_frontend(").expect("is_frontend")..];
        for name in arm.split("AppCommand::").skip(1) {
            let name: String = name
                .chars()
                .take_while(char::is_ascii_alphanumeric)
                .collect();
            assert!(
                routed.contains(&format!("AppCommand::{name}")),
                "AppCommand::{name} is a frontend-only command the browser does not route"
            );
        }
    }

    /// Host chats learn the panel language because the browser renders panels,
    /// but rendering grants none of the terminal's local-only permissions.
    #[test]
    fn panel_rendering_clients_get_the_panel_prompt_and_nothing_else() {
        let mut app = crate::app::tests::app_with_key();
        assert!(
            !app.system_prompt()
                .contains(crate::interactive::INSTRUCTIONS)
        );
        app.renders_panels = true;
        assert!(
            app.system_prompt()
                .contains(crate::interactive::INSTRUCTIONS)
        );
        let refused = app.execute(AppCommand::AddConnector {
            name: "probe".into(),
            url: None,
            command: vec!["true".into()],
            bearer: false,
        });
        assert!(
            refused.is_err(),
            "rendering panels must not authorize local commands"
        );
    }

    #[test]
    fn every_panel_node_type_has_a_browser_renderer() {
        for kind in crate::interactive::NODE_TYPES.split(", ") {
            assert!(
                WEB_PANELS.contains(&format!("type() === \"{kind}\"")),
                "dugix-ui node {kind} has no browser renderer"
            );
        }
    }
}
