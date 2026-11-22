//! Interactive `dugix-ui` panels for the browser. The host owns each panel's
//! [`Session`] exactly as the terminal does: the browser receives an evaluated
//! view tree and sends interactions back, state is saved under the same panel
//! key the terminal uses, and live-data calls run through the host toolbox.

use std::collections::HashMap;
use std::sync::Arc;
use std::time::Instant;

use anyhow::{Result, anyhow, bail};
use serde_json::{Value, json};
use tokio::sync::mpsc;

use crate::app::App;
use crate::interactive::{
    Document, Drawn, Node, PanelSnapshot, Session, live, panel_key, tree_branches,
};

/// Open panels are bounded; the oldest is dropped (its state is already saved).
const MAX_OPEN: usize = 64;

/// Where an open panel saves: a conversation panel or a pinned app.
#[derive(Clone)]
enum Target {
    Message { session_id: String, key: String },
    Pinned { id: String },
    Unsaved,
}

struct Entry {
    session: Session,
    program: String,
    target: Target,
    saved_revision: u64,
    opened: Instant,
    error: String,
}

/// A finished live-data call on its way back into the actor.
pub(super) struct Completion {
    id: String,
    call: live::Call,
    outcome: live::Outcome,
}

/// Every open browser panel plus the single in-flight data call.
pub(super) struct Panels {
    open: HashMap<String, Entry>,
    order: Vec<String>,
    running: Option<String>,
    calls: HashMap<String, usize>,
    done: mpsc::UnboundedSender<Completion>,
    /// Follow-up messages from data completions, collected by the next poll.
    outbox: HashMap<String, String>,
}

impl Panels {
    pub(super) fn new() -> (Self, mpsc::UnboundedReceiver<Completion>) {
        let (done, receiver) = mpsc::unbounded_channel();
        (
            Self {
                open: HashMap::new(),
                order: Vec::new(),
                running: None,
                calls: HashMap::new(),
                done,
                outbox: HashMap::new(),
            },
            receiver,
        )
    }

    /// Apply a finished data call, save, and schedule the next one.
    #[allow(clippy::needless_pass_by_value)] // the completion is consumed off the channel
    pub(super) fn finish(&mut self, app: &mut App, completion: Completion) {
        self.running = None;
        if let Some(entry) = self.open.get_mut(&completion.id) {
            if let Target::Message { session_id, .. } = &entry.target
                && let Err(error) = app.record_panel_call(
                    session_id,
                    app.incognito,
                    &completion.id,
                    &completion.call,
                    &completion.outcome,
                )
            {
                app.push_status(format!("panel log failed: {error}"));
            }
            match entry.session.finish_data_call(
                &completion.call,
                &completion.outcome,
                Instant::now(),
            ) {
                Ok(Some(message)) => {
                    self.outbox.insert(completion.id.clone(), message);
                }
                Ok(None) => {}
                Err(error) => entry.error = error.to_string(),
            }
            save(app, entry);
        }
        self.pump(app);
    }

    /// Start at most one data call, like the terminal; never while a reply streams.
    fn pump(&mut self, app: &App) {
        if self.running.is_some() || !app.chat_tasks.is_empty() {
            return;
        }
        let now = Instant::now();
        for id in &self.order {
            let Some(entry) = self.open.get_mut(id) else {
                continue;
            };
            let bucket = match &entry.target {
                Target::Message { session_id, .. } => session_id.clone(),
                Target::Pinned { id } => format!("app:{id}"),
                Target::Unsaved => String::new(),
            };
            let count = self.calls.entry(bucket).or_default();
            let call = match entry.session.next_data_call(now, count) {
                Ok(Some(call)) => call,
                Ok(None) => continue,
                Err(error) => {
                    entry.error = error.to_string();
                    continue;
                }
            };
            let executor = Arc::clone(&app.toolbox);
            let approver = app.approvals.panel_approver.clone();
            let scrubber = app.panel_scrubber();
            let done = self.done.clone();
            let panel = id.clone();
            self.running = Some(id.clone());
            tokio::spawn(async move {
                let outcome = live::execute(&call, &panel, executor, approver, &scrubber).await;
                let _ = done.send(Completion {
                    id: panel,
                    call,
                    outcome,
                });
            });
            return;
        }
    }

    fn insert(&mut self, id: String, entry: Entry) {
        self.order.retain(|known| *known != id);
        self.order.push(id.clone());
        self.open.insert(id, entry);
        while self.order.len() > MAX_OPEN {
            let oldest = self.order.remove(0);
            self.open.remove(&oldest);
        }
    }
}

fn save(app: &App, entry: &mut Entry) {
    let revision = entry.session.revision();
    if revision == entry.saved_revision || app.incognito {
        return;
    }
    let Some(record) = entry.session.snapshot().encode() else {
        return;
    };
    let result = match &entry.target {
        Target::Message { session_id, key } => app.save_panel_state(session_id, key, &record),
        Target::Pinned { id } => app.save_pinned_state(id, &record),
        Target::Unsaved => Ok(()),
    };
    match result {
        Ok(()) => entry.saved_revision = revision,
        Err(error) => entry.error = format!("saving panel state failed: {error}"),
    }
}

fn restore(entry: &mut Entry, record: Option<&str>) {
    if let Some(snapshot) = record.and_then(|record| PanelSnapshot::decode(record).ok()) {
        // A record the program no longer accepts only costs the saved state.
        let _ = entry.session.restore(&snapshot);
    }
    entry.saved_revision = entry.session.revision();
}

/// `POST /v1/console/panel` with `{"op": …}`; `GET /v1/console/pinned` lists pinned apps.
pub(super) fn dispatch(
    app: &mut App,
    panels: &mut Panels,
    method: &str,
    path: &str,
    body: &[u8],
) -> Result<Value> {
    if method == "GET" && path == "/v1/console/pinned" {
        let rows = app
            .pinned_panels()?
            .into_iter()
            .map(|pinned| json!({ "id": pinned.id, "name": pinned.name, "title": pinned.title }))
            .collect::<Vec<_>>();
        return Ok(json!({ "pinned": rows }));
    }
    if method != "POST" {
        bail!("unknown panel route");
    }
    let payload: Value = serde_json::from_slice(body)?;
    let id = payload["id"].as_str().unwrap_or_default().to_string();
    if id.is_empty() || id.len() > 160 {
        bail!("missing panel id");
    }
    let op = payload["op"].as_str().unwrap_or_default();
    match op {
        "open" => open(app, panels, &id, &payload),
        "open_pinned" => open_pinned(app, panels, &id, &payload),
        "close" => {
            panels.open.remove(&id);
            panels.order.retain(|known| *known != id);
            Ok(json!({ "closed": id }))
        }
        "pin" => {
            let entry = panels
                .open
                .get(&id)
                .ok_or_else(|| anyhow!("panel closed"))?;
            let name = payload["name"].as_str().filter(|name| !name.is_empty());
            let snapshot = entry.session.snapshot();
            let program = entry.program.clone();
            let pinned = app.pin_panel(name, &program, &snapshot)?;
            Ok(json!({ "pinned": { "id": pinned.id, "name": pinned.name } }))
        }
        _ => act(app, panels, &id, op, &payload),
    }
}

fn open(app: &mut App, panels: &mut Panels, id: &str, payload: &Value) -> Result<Value> {
    let program = payload["program"].as_str().unwrap_or_default().to_string();
    let document = Document::parse(&program)?;
    let mut entry = Entry {
        session: Session::new(document)?,
        program: program.clone(),
        target: Target::Unsaved,
        saved_revision: 0,
        opened: Instant::now(),
        error: String::new(),
    };
    entry.session.set_motion(payload["motion"] == true);
    if let Some(session_id) = payload["session_id"].as_str().filter(|_| !app.incognito) {
        let occurrence = payload["occurrence"]
            .as_u64()
            .and_then(|value| usize::try_from(value).ok())
            .unwrap_or(0);
        let key = panel_key(&program, occurrence);
        let records = app.panel_states(session_id).unwrap_or_default();
        restore(&mut entry, records.get(&key).map(String::as_str));
        entry.target = Target::Message {
            session_id: session_id.to_string(),
            key,
        };
    }
    let view = view(&entry);
    panels.insert(id.to_string(), entry);
    panels.pump(app);
    Ok(view)
}

fn open_pinned(app: &mut App, panels: &mut Panels, id: &str, payload: &Value) -> Result<Value> {
    let reference = payload["pinned"].as_str().unwrap_or_default();
    let pinned = app
        .pinned_panel(reference)?
        .ok_or_else(|| anyhow!("no pinned app named {reference}"))?;
    let mut entry = Entry {
        session: Session::new(Document::parse(&pinned.program)?)?,
        program: pinned.program.clone(),
        target: Target::Pinned {
            id: pinned.id.clone(),
        },
        saved_revision: 0,
        opened: Instant::now(),
        error: String::new(),
    };
    entry.session.set_motion(payload["motion"] == true);
    restore(&mut entry, Some(pinned.record.as_str()));
    let view = view(&entry);
    panels.insert(id.to_string(), entry);
    panels.pump(app);
    Ok(view)
}

fn index(payload: &Value, key: &str) -> Result<usize> {
    payload[key]
        .as_u64()
        .and_then(|value| usize::try_from(value).ok())
        .ok_or_else(|| anyhow!("missing {key}"))
}

#[allow(clippy::too_many_lines)]
fn act(app: &mut App, panels: &mut Panels, id: &str, op: &str, payload: &Value) -> Result<Value> {
    let entry = panels
        .open
        .get_mut(id)
        .ok_or_else(|| anyhow!("panel closed; reopen it"))?;
    let session = &mut entry.session;
    let text = |key: &str| payload[key].as_str().unwrap_or_default().to_string();
    let mut answer = false;
    let mut message: Option<String> = None;
    let result: Result<()> = (|| {
        match op {
            "button" => {
                let node = index(payload, "node")?;
                let item = index(payload, "item")?;
                if let Some(Node::Buttons { items, .. }) = session.document().node(node)
                    && let Some(button) = items.get(item)
                {
                    answer = session.document().answers(&button.action);
                }
                session.interact_data(Instant::now());
                message = session.activate_button(node, item)?;
            }
            "toggle" => session.toggle(&text("key"))?,
            "input" => session.input(&text("key"), text("value"))?,
            "select" => {
                let node = index(payload, "node")?;
                let wanted = text("value");
                if let Some(Node::Select { key, options, .. }) = session.document().node(node) {
                    let key = key.clone();
                    for _ in 0..options.len() {
                        if session.value(&key) == wanted {
                            break;
                        }
                        session.cycle(node, true)?;
                    }
                }
            }
            "cycle" => session.cycle(index(payload, "node")?, payload["forward"] != false)?,
            "step" => session.step(index(payload, "node")?, payload["forward"] != false)?,
            "tab" => session.select_tab(index(payload, "node")?, index(payload, "index")?)?,
            "section" => {
                session.expand_section(index(payload, "node")?, index(payload, "index")?)?;
            }
            "row" => session.select_row(index(payload, "node")?, index(payload, "row")?)?,
            "rate" => session.rate(
                index(payload, "node")?,
                u16::try_from(index(payload, "value")?).unwrap_or(u16::MAX),
            )?,
            "slide" => session.slide(
                index(payload, "node")?,
                payload["fraction"].as_f64().unwrap_or(0.0),
            )?,
            "choose" => session.choose(index(payload, "node")?, index(payload, "option")?)?,
            "question" => {
                session.select_question(index(payload, "node")?, index(payload, "index")?)?;
            }
            "reveal" => session.reveal(index(payload, "node")?)?,
            "submit" => {
                session.interact_data(Instant::now());
                message = session.submit_form(index(payload, "node")?)?;
            }
            "sort" => session.sort_table(index(payload, "node")?, index(payload, "column")?)?,
            "page" => session.page_table(index(payload, "node")?, payload["forward"] != false)?,
            "search" => session.search_table(index(payload, "node")?, text("query"), false)?,
            "shape" => {
                session.interact_data(Instant::now());
                message =
                    session.activate_shape(index(payload, "node")?, index(payload, "shape")?)?;
            }
            "code" => {
                let node = index(payload, "node")?;
                let value = text("value");
                let cursor = value.chars().count();
                session.set_code(node, &value, cursor)?;
            }
            "copy" => session.copy_code(index(payload, "node")?),
            "key" => {
                session.interact_data(Instant::now());
                session.press_key(&text("key"))?;
            }
            "tick" => {
                let now = entry.opened.elapsed().as_secs_f64();
                session.set_clock(now);
                session.tick(now)?;
            }
            "load" => session.load_data(Instant::now()),
            "url" => {
                // The browser opens the link itself after the person confirms.
                let confirmed = payload["confirmed"] == true;
                session.confirm_url(confirmed, |_| Ok(()))?;
            }
            "poll" => {}
            other => bail!("unknown panel action {other}"),
        }
        Ok(())
    })();
    entry.error = result
        .err()
        .map(|error| error.to_string())
        .unwrap_or_default();
    let copy = entry.session.take_copy();
    save(app, entry);
    let mut view = view(entry);
    if let Some(message) = message.or_else(|| panels.outbox.remove(id)) {
        let payload = entry_payload(&panels.open[id]);
        view["message"] = json!(message);
        view["answer"] = json!(answer);
        view["payload"] = payload;
    }
    if let Some(copy) = copy {
        view["copy"] = json!(copy);
    }
    panels.pump(app);
    Ok(view)
}

fn entry_payload(entry: &Entry) -> Value {
    entry
        .session
        .assistant_payload()
        .cloned()
        .unwrap_or(Value::Null)
}

fn tone<T: std::fmt::Debug>(value: T) -> String {
    format!("{value:?}").to_lowercase()
}

/// The evaluated panel the browser draws.
fn view(entry: &Entry) -> Value {
    let session = &entry.session;
    let document = session.document();
    json!({
        "title": document.title(),
        "frame": tone(document.frame()),
        "accent": tone(document.accent()),
        "nodes": document.nodes().iter().map(|node| render(session, node)).collect::<Vec<_>>(),
        "timers": session.has_timers(),
        "animating": session.animating(),
        "keys": !document.is_static() && document.key_action("space").is_some()
            || ["up", "down", "left", "right", "w", "a", "s", "d", "enter"].iter().any(|key| document.key_action(key).is_some()),
        "data": session.has_data(),
        "needs_load": session.needs_data_load(),
        "data_hint": session.data_hint(),
        "pending_url": session.pending_url(),
        "static": document.is_static(),
        "error": entry.error,
        "revision": session.revision(),
    })
}

fn text(session: &Session, template: &str) -> String {
    session
        .text(template)
        .unwrap_or_else(|_| template.to_string())
}

fn opt(session: &Session, template: Option<&String>) -> Option<String> {
    template.map(|template| text(session, template))
}

fn number(session: &Session, value: &Value) -> Option<f64> {
    session.number(value).ok().filter(|value| value.is_finite())
}

fn children(session: &Session, nodes: &[Node]) -> Vec<Value> {
    nodes.iter().map(|node| render(session, node)).collect()
}

#[allow(clippy::too_many_lines)]
fn render(session: &Session, node: &Node) -> Value {
    let document = session.document();
    let i = document.node_index(node);
    let mut out = match node {
        Node::Image { src, alt, .. } => json!({ "type": "image", "src": src, "alt": alt }),
        Node::Hero {
            image,
            alt,
            title,
            subtitle,
            badge,
        } => json!({
            "type": "hero", "image": image, "alt": alt, "title": text(session, title),
            "subtitle": opt(session, subtitle.as_ref()), "badge": opt(session, badge.as_ref()),
        }),
        Node::Columns { items } => {
            json!({ "type": "columns", "items": items.iter().map(|column| json!({
            "title": text(session, &column.title),
            "items": column.items.iter().map(|item| json!({ "text": text(session, &item.text), "mark": tone(item.mark) })).collect::<Vec<_>>(),
        })).collect::<Vec<_>>() })
        }
        Node::Cards { items } => json!({ "type": "cards", "items": items.iter().map(|card| json!({
            "image": card.image, "alt": card.alt, "title": text(session, &card.title), "text": text(session, &card.text),
            "badge": opt(session, card.badge.as_ref()), "tone": card.tone.map(tone),
        })).collect::<Vec<_>>() }),
        Node::Stats { items, big } => {
            json!({ "type": "stats", "big": big, "items": items.iter().map(|stat| json!({
            "value": text(session, &stat.value), "label": text(session, &stat.label),
            "delta": opt(session, stat.delta.as_ref()), "tone": stat.tone.map(tone),
        })).collect::<Vec<_>>() })
        }
        Node::Steps { items } => json!({ "type": "steps", "items": items.iter().map(|step| json!({
            "title": text(session, &step.title), "text": opt(session, step.text.as_ref()), "state": tone(step.state),
        })).collect::<Vec<_>>() }),
        Node::Callout {
            tone: callout,
            title,
            text: body,
        } => json!({
            "type": "callout", "tone": tone(callout), "title": opt(session, title.as_ref()), "text": text(session, body),
        }),
        Node::Quote { text: quote, by } => {
            json!({ "type": "quote", "text": text(session, quote), "by": opt(session, by.as_ref()) })
        }
        Node::Divider { label } => {
            json!({ "type": "divider", "label": opt(session, label.as_ref()) })
        }
        Node::Text {
            text: body,
            tone: emphasis,
            ..
        } => json!({ "type": "text", "text": text(session, body), "tone": tone(emphasis) }),
        Node::Buttons { items, .. } => {
            json!({ "type": "buttons", "items": items.iter().map(|button| json!({
            "label": text(session, &button.label), "primary": button.primary, "image": button.image, "alt": button.alt,
            "sends": document.sends(&button.action), "answers": document.answers(&button.action),
        })).collect::<Vec<_>>() })
        }
        Node::Input {
            key,
            label,
            placeholder,
            hint,
            rows,
            ..
        } => json!({
            "type": "input", "key": key, "label": text(session, label), "placeholder": placeholder,
            "hint": hint, "rows": rows, "value": session.value(key), "error": session.input_error(key),
        }),
        Node::Kv { items } => {
            json!({ "type": "kv", "items": items.iter().map(|[key, value]| [text(session, key), text(session, value)]).collect::<Vec<_>>() })
        }
        Node::Table {
            columns,
            rows_data,
            select,
            sortable,
            page_size,
            search,
        } => {
            let state = session.table_state(i);
            let visible = session.table_rows(i);
            json!({
                "type": "table", "columns": columns.iter().map(|column| text(session, column)).collect::<Vec<_>>(),
                "rows": visible.iter().filter_map(|row| rows_data.get(*row).map(|cells| json!({
                    "index": row, "cells": cells.iter().map(|cell| text(session, cell)).collect::<Vec<_>>(),
                }))).collect::<Vec<_>>(),
                "selectable": select.is_some(), "selected": select.as_ref().map(|key| session.selected_row(key)),
                "sortable": sortable, "sort": state.sort, "paged": page_size.is_some(), "page": state.page,
                "page_size": page_size, "total": rows_data.len(), "search": search, "query": state.query,
            })
        }
        Node::Progress { label, value, max } => {
            let (value, max) = session.progress(value, max).unwrap_or((0.0, 1.0));
            json!({ "type": "progress", "label": text(session, label), "value": value, "max": max })
        }
        Node::Bars { items } => json!({ "type": "bars", "items": items.iter().map(|bar| json!({
            "label": text(session, &bar.label), "value": number(session, &bar.value).unwrap_or(0.0),
        })).collect::<Vec<_>>() }),
        Node::Sparkline { values, .. } => {
            json!({ "type": "sparkline", "values": values.iter().map(|value| number(session, value).unwrap_or(0.0)).collect::<Vec<_>>() })
        }
        Node::Checklist { items } => {
            json!({ "type": "checklist", "items": items.iter().map(|item| json!({
            "label": text(session, &item.label), "key": item.key, "checked": session.value(&item.key) == "true",
        })).collect::<Vec<_>>() })
        }
        Node::Select {
            key,
            label,
            options,
        } => json!({
            "type": "select", "key": key, "label": text(session, label), "options": options, "value": session.value(key),
        }),
        Node::Stepper {
            key,
            label,
            min,
            max,
            step,
        } => json!({
            "type": "stepper", "key": key, "label": text(session, label), "min": min, "max": max, "step": step,
            "value": session.value(key),
        }),
        Node::Tabs { items, .. } => {
            let selected = session.tab(i);
            json!({
                "type": "tabs", "labels": items.iter().map(|tab| text(session, &tab.label)).collect::<Vec<_>>(),
                "selected": selected, "children": items.get(selected).map(|tab| children(session, &tab.view)).unwrap_or_default(),
            })
        }
        Node::Accordion { items } => {
            json!({ "type": "accordion", "items": items.iter().enumerate().map(|(section, item)| {
            let open = session.section_open(i, section);
            json!({ "title": text(session, &item.title), "open": open, "children": if open { children(session, &item.view) } else { Vec::new() } })
        }).collect::<Vec<_>>() })
        }
        Node::Chart {
            kind,
            series,
            labels,
            ..
        } => json!({
            "type": "chart", "kind": tone(kind), "labels": labels,
            "series": series.iter().map(|line| json!({
                "name": line.name, "tone": tone(line.tone),
                "values": line.values.iter().map(|value| number(session, value).unwrap_or(0.0)).collect::<Vec<_>>(),
            })).collect::<Vec<_>>(),
        }),
        Node::Row { items, gap } => {
            json!({ "type": "row", "gap": gap, "children": children(session, items) })
        }
        Node::Grid { items, cols } => {
            json!({ "type": "grid", "cols": cols, "children": children(session, items) })
        }
        Node::Stack { items, gap } => {
            json!({ "type": "stack", "gap": gap, "children": children(session, items) })
        }
        Node::Spacer { rows } => json!({ "type": "spacer", "rows": rows }),
        Node::Number {
            value,
            label,
            delta,
            tone: emphasis,
        } => json!({
            "type": "number", "value": text(session, value), "label": text(session, label),
            "delta": opt(session, delta.as_ref()), "tone": emphasis.map(tone),
        }),
        Node::Gauge {
            label,
            value,
            max,
            tone: emphasis,
        }
        | Node::Meter {
            label,
            value,
            max,
            tone: emphasis,
        } => {
            let (value, max) = session.progress(value, max).unwrap_or((0.0, 1.0));
            json!({
                "type": if matches!(node, Node::Gauge { .. }) { "gauge" } else { "meter" },
                "label": text(session, label), "value": value, "max": max, "tone": tone(emphasis),
            })
        }
        Node::Heatmap {
            values,
            labels,
            tone: emphasis,
        } => json!({
            "type": "heatmap", "labels": labels, "tone": tone(emphasis),
            "values": values.iter().map(|row| row.iter().map(|value| number(session, value).unwrap_or(0.0)).collect::<Vec<_>>()).collect::<Vec<_>>(),
        }),
        Node::Md { text: body, .. } => json!({ "type": "md", "text": text(session, body) }),
        Node::Tree { items } => {
            json!({ "type": "tree", "items": tree_branches(items).iter().enumerate().map(|(branch, (depth, item))| json!({
            "label": text(session, &item.label), "depth": depth, "parent": !item.items.is_empty(),
            "open": session.section_open(i, branch), "visible": session.branch_visible(i, branch),
        })).collect::<Vec<_>>() })
        }
        Node::Board { items, .. } => json!({ "type": "board", "lanes": items.iter().map(|lane| {
            let cards = match session.evaluate(&lane.items) {
                Ok(Value::Array(values)) => values.iter().map(crate::interactive::scalar_text).collect::<Vec<_>>(),
                Ok(value) => vec![crate::interactive::scalar_text(&value)],
                Err(_) => Vec::new(),
            };
            json!({ "title": text(session, &lane.title), "tone": lane.tone.map(tone), "items": cards })
        }).collect::<Vec<_>>() }),
        Node::Diagram { source, alt } => json!({ "type": "diagram", "source": source, "alt": alt }),
        Node::Canvas { shapes, rows, alt } => json!({
            "type": "canvas", "rows": rows, "alt": alt,
            "shapes": session.canvas_frame(shapes).into_iter().map(|(shape, drawn, emphasis)| {
                let mut value = drawn_json(&drawn);
                value["shape"] = json!(shape);
                value["tone"] = json!(tone(emphasis));
                value["action"] = json!(shapes.get(shape).and_then(crate::interactive::Shape::action).is_some());
                value
            }).collect::<Vec<_>>(),
        }),
        Node::Form {
            title,
            fields,
            submit_label,
            ..
        } => json!({
            "type": "form", "title": text(session, title), "submit_label": text(session, submit_label),
            "valid": session.form_valid(i), "children": children(session, fields),
        }),
        Node::Timeline { items } => {
            json!({ "type": "timeline", "items": items.iter().map(|event| json!({
            "time": text(session, &event.time), "title": text(session, &event.title),
            "text": opt(session, event.text.as_ref()), "tone": tone(event.tone),
        })).collect::<Vec<_>>() })
        }
        Node::Rating { key, label, max } => json!({
            "type": "rating", "key": key, "label": text(session, label), "max": max,
            "value": session.value(key).parse::<f64>().unwrap_or(0.0),
        }),
        Node::Code { source, lang } => {
            json!({ "type": "code", "source": text(session, source), "lang": lang })
        }
        Node::Badge {
            text: body,
            tone: emphasis,
        } => json!({ "type": "badge", "text": text(session, body), "tone": tone(emphasis) }),
        Node::Slider {
            key,
            label,
            min,
            max,
            step,
        } => json!({
            "type": "slider", "key": key, "label": text(session, label), "min": min, "max": max, "step": step,
            "value": session.value(key).parse::<f64>().unwrap_or(*min),
        }),
        Node::Editor {
            key,
            label,
            lang,
            rows,
        } => json!({
            "type": "editor", "key": key, "label": text(session, label), "lang": lang, "rows": rows,
            "value": session.value(key),
        }),
        Node::Choice {
            key,
            label,
            options,
            answer,
        } => {
            let value = session.value(key);
            json!({
                "type": "choice", "key": key, "label": text(session, label), "options": options,
                "value": value, "correct": answer.as_ref().filter(|_| !value.is_empty()).map(|answer| *answer == value),
                "answer": answer.as_ref().filter(|_| !value.is_empty()),
            })
        }
        Node::Quiz { items, .. } => {
            let current = session.question(i);
            let revealed = session.revealed(i);
            let question = items.get(current);
            json!({
                "type": "quiz", "count": items.len(), "current": current, "revealed": revealed,
                "title": question.map(|item| text(session, &item.title)),
                "answer": question.and_then(|item| item.answer.as_ref()).filter(|_| revealed),
                "explain": question.and_then(|item| item.explain.as_ref()).filter(|_| revealed),
                "score": session.quiz_score(i),
                "children": question.map(|item| children(session, &item.view)).unwrap_or_default(),
            })
        }
        Node::Toggle { key, label } => json!({
            "type": "toggle", "key": key, "label": text(session, label), "on": session.value(key) == "true",
        }),
    };
    out["i"] = json!(i);
    out
}

fn drawn_json(drawn: &Drawn) -> Value {
    match drawn {
        Drawn::Circle { x, y, r, fill } => {
            json!({ "kind": "circle", "x": x, "y": y, "r": r, "fill": fill })
        }
        Drawn::Rect { x, y, w, h, fill } => {
            json!({ "kind": "rect", "x": x, "y": y, "w": w, "h": h, "fill": fill })
        }
        Drawn::Line { x1, y1, x2, y2 } => {
            json!({ "kind": "line", "x1": x1, "y1": y1, "x2": x2, "y2": y2 })
        }
        Drawn::Ray { x, y, len, angle } => {
            json!({ "kind": "ray", "x": x, "y": y, "len": len, "angle": angle })
        }
        Drawn::Arc {
            x,
            y,
            r,
            start,
            sweep,
        } => json!({ "kind": "arc", "x": x, "y": y, "r": r, "start": start, "sweep": sweep }),
        Drawn::Dot { x, y } => json!({ "kind": "dot", "x": x, "y": y }),
        Drawn::Poly { points, fill } => json!({ "kind": "poly", "points": points, "fill": fill }),
        Drawn::Label { text, x, y } => json!({ "kind": "label", "text": text, "x": x, "y": y }),
    }
}
