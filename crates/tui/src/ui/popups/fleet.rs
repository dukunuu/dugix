//! `/fleet`: the board of external agent CLIs — who is working, who is blocked
//! on you, who is done — beside a live view of the picked one; the grid of
//! every agent's terminal at once; and, on Enter, an agent's own terminal to
//! type into.

use anyhow::Result;
use crossterm::event::{KeyCode, KeyEvent, KeyModifiers};
use dugix_core::app::{AppCommand, FleetAction, Popup};
use dugix_core::fleet::{AgentInfo, Color as TermColor, Kind, Screen, State};
use ratatui::Frame;
use ratatui::layout::{Constraint, Layout, Position, Rect};
use ratatui::style::{Color, Modifier, Style};
use ratatui::text::{Line, Span, Text};
use ratatui::widgets::{ListItem, ListState, Paragraph};

use crate::app_view::AppView;
use crate::theme::Theme;
use crate::ui::style::{SEP, glyph};

use super::chrome::{self, PopupFrame, ctrl, hint, keys};

mod merge_error;
mod panes;
mod review;
mod selection;

/// The shared frame for Agents and the Fleet board, including its launcher.
const BOARD: (u16, u16) = (92, 86);
/// An attached agent is its own app and, like the grid, gets the window.
const TERMINAL: (u16, u16) = (100, 100);
/// The board shows the picked agent's screen beside the list from this width.
const PREVIEW_MIN: u16 = 90;
/// Rows one Shift+PageUp looks back.
const SCROLL_STEP: usize = 10;

#[derive(Default)]
pub struct FleetPopup {
    /// Which top-level view is open: built-in sub-agent runs or fleet sessions.
    pub section: Section,
    /// The fleet list's selection; the runs section has its own below.
    pub selected: usize,
    /// Runs-section state: selection, open transcript, scroll, toggles.
    pub run_selected: usize,
    pub run_open: Option<String>,
    pub run_scroll: usize,
    pub tools_open: bool,
    pub hide_reasoning: bool,
    /// Runs read from the cache when the board opened.
    pub saved_runs: Vec<dugix_core::app::SubagentRun>,
    pub run_session: String,
    /// The agent whose terminal is open; keys go to it.
    pub attached: Option<u64>,
    /// A follow-up being typed for the selected agent.
    pub steer: Option<String>,
    pub confirm_stop: Option<u64>,
    /// Every agent's terminal side by side instead of the list.
    pub grid: bool,
    /// The project tab: only agents started for this directory; `None` is all.
    pub tab: Option<std::path::PathBuf>,
    /// The new-agent form, when it is open.
    pub launcher: Option<Launcher>,
    /// An agent's diff and check, when one is being reviewed.
    pub review: Option<review::Review>,
    merge_error: Option<merge_error::MergeError>,
    /// Where each agent's terminal was drawn last frame, including the visible cells.
    panes: std::cell::RefCell<Vec<panes::PaintedPane>>,
    selection: Option<selection::Selection>,
    copy_feedback: String,
    /// The grid's columns last frame, for the arrows.
    pub grid_cols: std::cell::Cell<usize>,
}

#[derive(Default, Clone, Copy, PartialEq, Eq)]
pub enum Section {
    #[default]
    Runs,
    Fleet,
}

impl Section {
    fn next(self) -> Self {
        match self {
            Self::Runs => Self::Fleet,
            Self::Fleet => Self::Runs,
        }
    }
}
/// The new-agent form field that typing goes to.
#[derive(Clone, Copy, Default, PartialEq, Eq)]
pub enum Field {
    #[default]
    Job,
    Role,
    Model,
}

impl Field {
    const fn next(self) -> Self {
        match self {
            Self::Job => Self::Role,
            Self::Role => Self::Model,
            Self::Model => Self::Job,
        }
    }

    const fn previous(self) -> Self {
        self.next().next()
    }
}

/// The new-agent form: which CLI, and optionally what to start it on, its
/// role, on which model, and whether it gets its own worktree.
pub struct Launcher {
    /// The agent CLIs on offer: those installed when the form opened.
    pub kinds: Vec<Kind>,
    /// Index into `kinds`; one past the end is the shell tab.
    pub kind: usize,
    pub job: String,
    /// Its part in the team; empty is none.
    pub role: String,
    /// In the CLI's own naming; empty is its default.
    pub model: String,
    pub field: Field,
    /// Its own git worktree and branch, where there is a repository.
    pub isolate: bool,
    /// Antigravity tool approval prompts are off for this launch only.
    skip_approvals: bool,
    /// Why the last start failed.
    pub error: Option<String>,
}

impl Default for Launcher {
    fn default() -> Self {
        Self {
            kinds: offered_kinds(),
            kind: 0,
            job: String::new(),
            role: String::new(),
            model: String::new(),
            field: Field::Job,
            isolate: true,
            skip_approvals: false,
            error: None,
        }
    }
}

/// The launcher's last tab: the user's shell, running any command.
const SHELL: &str = "shell";

/// The agent CLIs the form offers: only those found on `PATH`. Tests see
/// every kind so they don't depend on what the machine has installed.
fn offered_kinds() -> Vec<Kind> {
    if cfg!(test) {
        Kind::ALL.to_vec()
    } else {
        Kind::installed()
    }
}

impl Launcher {
    /// Whether the shell tab is picked rather than an agent CLI.
    fn is_shell(&self) -> bool {
        self.chosen().is_none()
    }

    /// What to say when no agent CLI was found, so only the shell is on offer.
    fn missing_note(&self) -> String {
        if self.kinds.is_empty() {
            format!("No agent CLI found on PATH ({}). ", Kind::NAMES.join(", "))
        } else {
            String::new()
        }
    }

    /// The agent CLI picked, or `None` on the shell tab.
    fn chosen(&self) -> Option<Kind> {
        self.kinds.get(self.kind).copied()
    }

    fn can_skip_approvals(&self) -> bool {
        self.isolate && self.chosen() == Some(Kind::Agy)
    }

    /// Move typing to the next field, skipping the model a shell has none of.
    fn step_field(&mut self, forward: bool) {
        loop {
            self.field = if forward {
                self.field.next()
            } else {
                self.field.previous()
            };
            if !(self.is_shell() && self.field == Field::Model) {
                return;
            }
        }
    }

    /// The text of the field being typed into.
    fn text(&mut self) -> &mut String {
        match self.field {
            Field::Job => &mut self.job,
            Field::Role => &mut self.role,
            Field::Model => &mut self.model,
        }
    }
}

/// Open the requested section. An empty Fleet opens on the new-agent form.
pub fn open(app: &mut AppView, section: Section) {
    let mut view = FleetPopup {
        section,
        selected: app.fleet_view.selected,
        run_selected: app.fleet_view.run_selected,
        run_open: app.fleet_view.run_open.clone(),
        run_scroll: app.fleet_view.run_scroll,
        tools_open: app.fleet_view.tools_open,
        hide_reasoning: app.fleet_view.hide_reasoning,
        saved_runs: app.fleet_view.saved_runs.clone(),
        run_session: app.fleet_view.run_session.clone(),
        grid: app.fleet_view.grid,
        tab: app.fleet_view.tab.clone(),
        launcher: (app.fleet.list(None).is_empty() && section == Section::Fleet)
            .then(Launcher::default),
        ..FleetPopup::default()
    };
    if view.saved_runs.is_empty()
        && let Some(session) = app.session.as_ref().map(|s| s.id.clone())
    {
        view.run_session.clone_from(&session);
        view.saved_runs = app.db.subagent_runs(&session).unwrap_or_default();
    }
    app.fleet_view = view;
    app.popup = Popup::Agents;
}

/// A `/fleet` command: a started agent or shell opens here, as the app it
/// is; anything but a stop shows the board.
pub fn run(app: &mut AppView, action: FleetAction) -> Result<()> {
    if matches!(action, FleetAction::Merge { .. } | FleetAction::Open) {
        open(app, Section::Fleet);
        if let FleetAction::Merge { id } = action {
            merge(app, id);
        }
        return Ok(());
    }
    let started = matches!(
        action,
        FleetAction::Start { .. } | FleetAction::Shell { .. }
    );
    let stopped = matches!(action, FleetAction::Stop { .. });
    app.core.execute(AppCommand::Fleet { action })?;
    if started {
        attach_newest(app);
    } else if !stopped {
        // The board opens on the fleet section for any fleet shortcut.
        open(app, Section::Fleet);
    }
    Ok(())
}

/// Open the newest agent's terminal: what starting one leads to.
pub fn attach_newest(app: &mut AppView) {
    open(app, Section::Fleet);
    app.fleet_view.launcher = None;
    app.fleet_view.attached = app.fleet.list(None).last().map(|agent| agent.id);
}

/// Type into agent `id`, following its output.
fn attach(app: &mut AppView, id: u64) {
    app.fleet.scroll(id, 0);
    app.fleet_view.attached = Some(id);
    app.fleet_view.selection = None;
    app.fleet_view.copy_feedback.clear();
}

/// The projects agents were started for, in the order they first appeared.
fn projects(app: &AppView) -> Vec<std::path::PathBuf> {
    let mut homes: Vec<std::path::PathBuf> = Vec::new();
    for agent in app.fleet.list(None) {
        if !homes.contains(&agent.home) {
            homes.push(agent.home);
        }
    }
    homes
}

/// The open project tab, while it still has agents.
fn tab(app: &AppView) -> Option<std::path::PathBuf> {
    app.fleet_view
        .tab
        .clone()
        .filter(|tab| projects(app).contains(tab))
}

/// A project's tab name: its folder.
fn project_name(home: &std::path::Path) -> String {
    home.file_name().map_or_else(
        || home.display().to_string(),
        |name| name.to_string_lossy().into_owned(),
    )
}

/// The tabs, `all` first, each with its agent count, and which one is open;
/// none while every agent shares one project.
fn tabs(app: &AppView) -> Option<(Vec<String>, usize)> {
    let projects = projects(app);
    if projects.len() < 2 {
        return None;
    }
    let agents = app.fleet.list(None);
    let mut names = vec![format!("all {}", agents.len())];
    names.extend(projects.iter().map(|home| {
        let count = agents.iter().filter(|agent| &agent.home == home).count();
        format!("{} {count}", project_name(home))
    }));
    let open = tab(app)
        .and_then(|tab| projects.iter().position(|home| *home == tab))
        .map_or(0, |index| index + 1);
    Some((names, open))
}

/// Move to the next (or previous) project tab.
fn cycle_tab(app: &mut AppView, forward: bool) {
    let projects = projects(app);
    if projects.len() < 2 {
        return;
    }
    let slots = projects.len() + 1;
    let at = tab(app)
        .and_then(|tab| projects.iter().position(|home| *home == tab))
        .map_or(0, |index| index + 1);
    let next = if forward {
        (at + 1) % slots
    } else {
        (at + slots - 1) % slots
    };
    app.fleet_view.tab = next.checked_sub(1).map(|index| projects[index].clone());
    app.fleet_view.selected = 0;
}

/// Draw the project tabs when there are several, returning the area below.
fn render_project_tabs(f: &mut Frame, app: &AppView, area: Rect) -> Rect {
    match tabs(app) {
        Some((names, open)) => {
            let names: Vec<&str> = names.iter().map(String::as_str).collect();
            chrome::render_tabs(f, area, &names, open, &app.theme)
        }
        None => area,
    }
}

/// Newest first, with the agents waiting on the user on top; only the open
/// project's.
fn rows(app: &AppView) -> Vec<AgentInfo> {
    let tab = tab(app);
    let mut rows = app.fleet.list(None);
    rows.retain(|agent| tab.as_ref().is_none_or(|tab| agent.home == *tab));
    rows.reverse();
    rows.sort_by_key(|agent| agent.state != State::Blocked);
    rows
}

fn selected(app: &AppView, rows: &[AgentInfo]) -> Option<AgentInfo> {
    rows.get(app.fleet_view.selected.min(rows.len().saturating_sub(1)))
        .cloned()
}

fn mark(state: State, theme: &Theme) -> (&'static str, Color) {
    match state {
        State::Working => (glyph::RUNNING, theme.accent2),
        State::Blocked => (glyph::WARN, theme.warning),
        State::Idle => (glyph::RING, theme.fg_dim),
        State::Exited(0) => (glyph::OK, theme.success),
        State::Exited(_) => (glyph::FAIL, theme.error),
    }
}

fn age(agent: &AgentInfo) -> String {
    let seconds = agent.uptime.as_secs();
    format!("{}m{:02}s", seconds / 60, seconds % 60)
}

fn list_rows(
    rows: &[AgentInfo],
    theme: &Theme,
    width: usize,
    show_project: bool,
) -> Vec<ListItem<'static>> {
    let dim = Style::default().fg(theme.fg_dim);
    rows.iter()
        .map(|agent| {
            let (glyph, color) = mark(agent.state, theme);
            let name = agent.name();
            let role = agent
                .role
                .as_ref()
                .map(|role| format!("{role} "))
                .unwrap_or_default();
            let mut detail = vec![agent.state.label(), age(agent)];
            if show_project {
                detail.push(project_name(&agent.home));
            }
            if let Some(branch) = &agent.branch {
                detail.push(branch.clone());
            }
            if let Some(changes) = agent.changes {
                detail.push(changes.label());
            }
            if let Some(check) = &agent.check {
                detail.push(check.label());
            }
            detail.push(agent.last_line.clone());
            let detail = detail.join(SEP);
            ListItem::new(Text::from(vec![
                Line::from(vec![
                    Span::styled(format!("{glyph} "), Style::default().fg(color)),
                    Span::styled(format!("{name} "), Style::default().fg(theme.accent2)),
                    Span::styled(role.clone(), Style::default().fg(theme.accent)),
                    Span::styled(
                        chrome::truncate(
                            &agent.title,
                            width.saturating_sub(name.len() + crate::ui::style::width(&role) + 4),
                        ),
                        Style::default().fg(theme.fg).add_modifier(Modifier::BOLD),
                    ),
                ]),
                Line::from(Span::styled(
                    format!("  {}", chrome::truncate(&detail, width.saturating_sub(2))),
                    if agent.state == State::Blocked {
                        Style::default().fg(theme.warning)
                    } else {
                        dim
                    },
                )),
            ]))
        })
        .collect()
}

fn board_area(f: &Frame, app: &AppView) -> Rect {
    chrome::popup_area(app, f.area(), "fleet", BOARD)
}

pub fn render(f: &mut Frame, app: &AppView) {
    if app.fleet_view.section == Section::Runs {
        return render_runs(f, app);
    }
    app.fleet_view.panes.borrow_mut().clear();
    let attached = app.fleet_view.attached.and_then(|id| app.fleet.info(id));
    if let Some(agent) = attached.filter(|_| !app.fleet_view.grid) {
        render_terminal(f, app, &agent);
    } else if let Some((review, agent)) = app
        .fleet_view
        .review
        .as_ref()
        .and_then(|review| Some((review, app.fleet.info(review.id)?)))
    {
        review::render(f, app, review, &agent);
    } else if let Some(launcher) = &app.fleet_view.launcher {
        render_launcher(f, app, launcher);
    } else if app.fleet_view.grid {
        render_grid(f, app);
    } else {
        render_board(f, app);
    }
    if let Some(error) = &app.fleet_view.merge_error {
        error.render(f, app);
    }
}

/// Apply the agent's patch without leaving the current Fleet view on failure.
fn merge(app: &mut AppView, id: u64) -> bool {
    match app.core.execute(AppCommand::Fleet {
        action: FleetAction::Merge { id },
    }) {
        Ok(()) => true,
        Err(error) => {
            app.fleet_view.merge_error = Some(merge_error::MergeError::new(format!("{error:#}")));
            false
        }
    }
}

fn render_launcher(f: &mut Frame, app: &AppView, launcher: &Launcher) {
    let area = board_area(f, app);
    let mut hints = vec![
        hint(keys::SIDE, "agent"),
        hint(keys::MOVE, "field"),
        hint(ctrl('t'), "worktree"),
    ];
    if launcher.can_skip_approvals() {
        hints.push(hint(ctrl('p'), "approvals"));
    }
    hints.extend([hint(keys::ENTER, "start"), hint(keys::ESC, "cancel")]);
    let inner = chrome::render_popup(
        f,
        area,
        &PopupFrame {
            title: "New agent",
            count: "",
            hints: &hints,
            tone: chrome::Tone::Normal,
            focused: true,
        },
        app,
    );
    let names: Vec<&str> = launcher
        .kinds
        .iter()
        .map(|kind| kind.name())
        .chain([SHELL])
        .collect();
    let inner = chrome::render_tabs(f, inner, &names, launcher.kind, &app.theme);
    let shell = launcher.is_shell();
    let inner = chrome::render_field(
        f,
        inner,
        glyph::YOU,
        &launcher.job,
        if shell {
            "command to run in it: amp, gemini, npm run dev… (empty: just the shell)"
        } else {
            "what should it do? (Enter alone just opens it)"
        },
        launcher.field == Field::Job,
        &app.theme,
    );
    let mut inner = chrome::render_field(
        f,
        inner,
        glyph::YOU,
        &launcher.role,
        "role (optional: implementer, reviewer, tests…)",
        launcher.field == Field::Role,
        &app.theme,
    );
    if !shell {
        inner = chrome::render_field(
            f,
            inner,
            glyph::YOU,
            &launcher.model,
            "model (empty: its default)",
            launcher.field == Field::Model,
            &app.theme,
        );
    }
    let project = tab(app)
        .map(|home| format!(" for {}", project_name(&home)))
        .unwrap_or_default();
    let text = if shell {
        let missing = launcher.missing_note();
        let place = if launcher.isolate {
            "on its own branch and worktree when this is a git repository, so what it changes waits for your review (d) and merge (m)"
        } else {
            "directly in your tree"
        };
        format!(
            "{missing}Opens your shell{project} in its own terminal, {place}, and runs the command there; it stays a shell when the command ends. Only you type into it — the model can read it but not run anything in it."
        )
    } else if launcher.skip_approvals {
        "Approvals off for this launch. agy can act without asking. A worktree is not a security sandbox. Only you can steer it.".to_string()
    } else {
        let place = if launcher.isolate {
            "on its own branch and worktree when this is a git repository, using its CLI's auto mode for routine work; its edits stay apart from yours until you review them with d and merge with m"
        } else {
            "directly in your tree, asking before it acts, where its edits land as it makes them"
        };
        format!(
            "Opens {}{project} in its own terminal, {place}. You type straight into it, and Ctrl+] brings you back to the board. It works under its own login and permissions.",
            launcher.chosen().map_or(SHELL, Kind::name)
        )
    };
    let (text, color) = match &launcher.error {
        Some(error) => (error.clone(), app.theme.error),
        None if launcher.skip_approvals => (text, app.theme.warning),
        None => (text, app.theme.fg_dim),
    };
    f.render_widget(
        ratatui::widgets::Paragraph::new(text)
            .style(Style::default().fg(color))
            .wrap(ratatui::widgets::Wrap { trim: true }),
        inner,
    );
}

/// The board's and grid's shared chrome: the title, hints, and the line
/// below for a steer, a stop to confirm, or a note.
struct Chrome {
    title: &'static str,
    hints: Vec<chrome::Hint>,
    detail: String,
    tone: chrome::Tone,
    count: String,
}

fn board_chrome(app: &AppView, rows: &[AgentInfo]) -> Chrome {
    let view = &app.fleet_view;
    let stopping = view
        .confirm_stop
        .and_then(|id| rows.iter().find(|agent| agent.id == id));
    let chosen = selected(app, rows);
    let typing = view.grid && view.attached.is_some();
    let (title, hints) = if stopping.is_some() {
        (
            "Stop agent?",
            vec![hint(ctrl('d'), "stop"), hint(keys::ESC, "cancel")],
        )
    } else if view.steer.is_some() {
        (
            "Fleet",
            vec![hint(keys::ENTER, "send"), hint(keys::ESC, "cancel")],
        )
    } else if typing {
        (
            "Fleet",
            vec![
                hint(ctrl(']'), "stop typing"),
                hint("Shift+PgUp", "scroll"),
                copy_hint(view),
            ],
        )
    } else {
        let mut hints = vec![
            hint(keys::TAB, "agents"),
            hint(
                if view.grid {
                    "←↑↓→"
                } else {
                    keys::MOVE
                },
                "",
            ),
            hint(keys::ENTER, if view.grid { "type" } else { "open" }),
            hint("v", if view.grid { "list" } else { "grid" }),
            hint("PgUp", "scroll"),
            copy_hint(view),
            hint("d", "review"),
            hint("n", "new"),
            hint("s", "steer"),
            hint(ctrl('d'), "stop"),
            hint(keys::ESC, "close"),
        ];
        if tabs(app).is_some() {
            hints.insert(1, hint("[ / ]", "project"));
        }
        if rows.is_empty() {
            hints.retain(|hint| {
                matches!(hint.verb.as_ref(), "agents" | "new" | "close" | "project")
            });
        }
        ("Fleet", hints)
    };
    let detail = if let Some(agent) = stopping {
        format!("{} will be stopped and its terminal closed.", agent.name())
    } else if let (Some(text), Some(agent)) = (&view.steer, &chosen) {
        format!("tell {} {} {text}▏", agent.name(), glyph::YOU)
    } else if rows.is_empty() || view.grid {
        String::new()
    } else {
        "Agents run under their own permissions and stop when dugix exits; an unmerged branch keeps its work.".into()
    };
    let blocked = app.fleet.blocked();
    let mut count = vec![format!("{} running", app.fleet.live())];
    if blocked > 0 {
        count.push(format!("{blocked} need you"));
    }
    let roles: Vec<String> = rows.iter().filter_map(|agent| agent.role.clone()).collect();
    if !roles.is_empty() {
        count.push(roles.join(", "));
    }
    let count = count.join(SEP);
    Chrome {
        title,
        hints,
        detail,
        tone: if stopping.is_some() {
            chrome::Tone::Danger
        } else {
            chrome::Tone::Normal
        },
        count,
    }
}

/// Merge cached runs with this process's live runs, newest first.
fn runs_newest_first(app: &AppView) -> Vec<dugix_core::app::SubagentRun> {
    let view = &app.fleet_view;
    let mut runs = app
        .core
        .with_live_subagents(view.saved_runs.clone(), &view.run_session);
    runs.reverse();
    runs
}
/// The built-in runs section of the agents board, same chrome and keys as the
/// old `/agents` popup.
fn render_runs(f: &mut Frame, app: &AppView) {
    let area = board_area(f, app);
    let view = &app.fleet_view;
    let runs = runs_newest_first(app);
    let open = view
        .run_open
        .as_ref()
        .and_then(|id| runs.iter().find(|run| &run.id == id));
    if let Some(run) = open {
        let count = format!(
            "{}{SEP}{}{SEP}{:.0}s",
            if run.writable {
                "workspace"
            } else {
                "read-only"
            },
            tokens_label(run.tokens),
            run.secs,
        );
        let inner = chrome::render_popup(
            f,
            area,
            &PopupFrame {
                title: &format!("Sub-agent #{}", run.number),
                count: &count,
                hints: &[
                    hint(keys::MOVE, "scroll"),
                    hint("t", "tools"),
                    hint("r", "reasoning"),
                    hint(keys::SIDE, "runs"),
                    hint(keys::TAB, "fleet"),
                    hint(keys::ESC, "back"),
                ],
                tone: chrome::Tone::Normal,
                focused: true,
            },
            app,
        );
        let lines = super::subagents::transcript(
            run,
            &run_view(app),
            &app.settings,
            &app.space.files_dir(&app.active_space.name),
            usize::from(inner.width.max(1)),
            &app.theme,
        );
        let height = usize::from(inner.height);
        let bottom = lines.len().saturating_sub(height);
        let top = bottom.saturating_sub(view.run_scroll);
        f.render_widget(
            Paragraph::new(lines).scroll((u16::try_from(top).unwrap_or(u16::MAX), 0)),
            inner,
        );
        return;
    }
    let total = runs.len();
    let spent: Option<f64> = runs.iter().filter_map(|run| run.cost).reduce(|a, b| a + b);
    let count = format!(
        "{total} run{}{}",
        if total == 1 { "" } else { "s" },
        spent.map_or_else(String::new, |cost| format!("{SEP}${cost:.4} total")),
    );
    let inner = chrome::render_popup(
        f,
        area,
        &PopupFrame {
            title: "Agents · runs",
            count: &count,
            hints: &[
                hint(keys::MOVE, ""),
                hint(keys::ENTER, "transcript"),
                hint(keys::TAB, "fleet"),
                hint(keys::ESC, "close"),
            ],
            tone: chrome::Tone::Normal,
            focused: true,
        },
        app,
    );
    if total == 0 {
        chrome::render_empty(
            f,
            inner,
            if app.session.is_none() {
                "No conversation open."
            } else {
                "No sub-agents in this conversation yet. In agent mode the model starts them with its task tool."
            },
            &app.theme,
        );
        return;
    }
    let width = usize::from(inner.width.saturating_sub(2));
    let list = chrome::standard_list(
        super::subagents::list_rows(&runs, &app.theme, width),
        &app.theme,
    );
    let mut state = ListState::default();
    state.select(Some(view.run_selected.min(total - 1)));
    chrome::render_list(f, list, &mut state, inner, total, 2, app);
}

fn tokens_label(tokens: u64) -> String {
    if tokens >= 1000 {
        #[allow(clippy::cast_precision_loss)] // display only
        let k = tokens as f64 / 1000.0;
        format!("{k:.1}k tokens")
    } else {
        format!("{tokens} tokens")
    }
}

/// A read-only view of the runs section for the shared transcript renderer.
fn run_view(app: &AppView) -> super::subagents::TranscriptView {
    super::subagents::TranscriptView {
        tools_open: app.fleet_view.tools_open,
        hide_reasoning: app.fleet_view.hide_reasoning,
    }
}

fn render_board(f: &mut Frame, app: &AppView) {
    let area = board_area(f, app);
    let rows = rows(app);
    let board = board_chrome(app, &rows);
    let inner = chrome::render_popup(
        f,
        area,
        &PopupFrame {
            title: board.title,
            count: &board.count,
            hints: &board.hints,
            tone: board.tone,
            focused: true,
        },
        app,
    );
    let inner = render_project_tabs(f, app, inner);
    let (main, detail_area) = chrome::split_with_detail(inner, &board.detail);
    chrome::render_detail(f, detail_area, &board.detail, &app.theme);
    let chosen = selected(app, &rows);
    let (list_area, preview) = match &chosen {
        Some(agent) if main.width >= PREVIEW_MIN => {
            let list = (main.width * 2 / 5).clamp(36, 56);
            let [list_area, _, preview] = Layout::horizontal([
                Constraint::Length(list),
                Constraint::Length(1),
                Constraint::Min(1),
            ])
            .areas(main);
            (list_area, Some((preview, agent)))
        }
        _ => (main, None),
    };
    let width = usize::from(list_area.width.saturating_sub(3));
    let mut state = ListState::default();
    if !rows.is_empty() {
        state.select(Some(app.fleet_view.selected.min(rows.len() - 1)));
    }
    chrome::render_list(
        f,
        chrome::standard_list(
            list_rows(
                &rows,
                &app.theme,
                width,
                tab(app).is_none() && projects(app).len() > 1,
            ),
            &app.theme,
        ),
        &mut state,
        list_area,
        rows.len(),
        2,
        app,
    );
    if rows.is_empty() {
        chrome::render_empty(f, list_area, "No agents. n starts one.", &app.theme);
    }
    if let Some((preview, agent)) = preview {
        panes::render_pane(f, app, preview, agent, panes::Focus::None);
    }
}

/// Every agent's terminal at once, the picked one framed, the one being
/// typed into holding the cursor.
fn render_grid(f: &mut Frame, app: &AppView) {
    let area = chrome::popup_area(app, f.area(), "fleet-term", TERMINAL);
    let rows = rows(app);
    let board = board_chrome(app, &rows);
    let inner = chrome::render_popup(
        f,
        area,
        &PopupFrame {
            title: board.title,
            count: &board.count,
            hints: &board.hints,
            tone: board.tone,
            focused: true,
        },
        app,
    );
    let inner = render_project_tabs(f, app, inner);
    let (main, detail_area) = chrome::split_with_detail(inner, &board.detail);
    chrome::render_detail(f, detail_area, &board.detail, &app.theme);
    if rows.is_empty() {
        chrome::render_empty(f, main, "No agents. n starts one.", &app.theme);
        return;
    }
    let picked = app.fleet_view.selected.min(rows.len() - 1);
    app.fleet_view
        .grid_cols
        .set(panes::grid_cols(rows.len(), main));
    let mut cursor = None;
    for (index, tile) in panes::grid(rows.len(), picked, main) {
        let agent = &rows[index];
        let focus = if app.fleet_view.attached == Some(agent.id) {
            panes::Focus::Typing
        } else if index == picked && app.fleet_view.attached.is_none() {
            panes::Focus::Selected
        } else {
            panes::Focus::None
        };
        if let Some(at) = panes::render_pane(f, app, tile, agent, focus) {
            cursor = Some(at);
        }
    }
    if let Some(cursor) = cursor {
        f.set_cursor_position(cursor);
    }
}

fn copy_hint(view: &FleetPopup) -> chrome::Hint {
    if view.copy_feedback.is_empty() {
        hint("drag", "copy")
    } else {
        hint(view.copy_feedback.clone(), "")
    }
}

fn render_terminal(f: &mut Frame, app: &AppView, agent: &AgentInfo) {
    let area = chrome::popup_area(app, f.area(), "fleet-term", TERMINAL);
    let live = agent.state.live();
    let hints = if live {
        vec![
            hint("Shift+PgUp", "scroll"),
            copy_hint(&app.fleet_view),
            hint(ctrl(']'), "detach"),
        ]
    } else {
        vec![
            hint("PgUp", "scroll"),
            copy_hint(&app.fleet_view),
            hint(keys::ESC, "back"),
        ]
    };
    let mut title = format!("{}{SEP}{}", agent.name(), agent.state.label());
    if let Some(role) = &agent.role {
        title = format!("{} {role}{SEP}{}", agent.name(), agent.state.label());
    }
    let back = panes::scrolled(app, agent.id);
    let count = if back > 0 {
        format!("↑ {back} rows back{SEP}{}", agent.title)
    } else {
        agent.title.clone()
    };
    let inner = chrome::render_popup(
        f,
        area,
        &PopupFrame {
            title: &title,
            count: &count,
            hints: &hints,
            tone: chrome::Tone::Normal,
            focused: true,
        },
        app,
    );
    let cursor = draw_pane_screen(f, app, agent.id, inner, inner);
    if let Some(cursor) = cursor.filter(|_| live && back == 0) {
        f.set_cursor_position(cursor);
    }
}

const fn color(color: TermColor, default: Color) -> Color {
    match color {
        TermColor::Default => default,
        TermColor::Idx(index) => Color::Indexed(index),
        TermColor::Rgb(r, g, b) => Color::Rgb(r, g, b),
    }
}

/// Paint and retain exactly the same cells for the next mouse gesture.
fn draw_pane_screen(
    f: &mut Frame,
    app: &AppView,
    id: u64,
    frame: Rect,
    area: Rect,
) -> Option<Position> {
    app.fleet.resize(id, area.height, area.width);
    let selection = app
        .fleet_view
        .selection
        .as_ref()
        .filter(|s| s.id == id && s.area == area);
    let (screen, cells) = if let Some(selection) = selection {
        (
            std::sync::Arc::clone(&selection.screen),
            selection.dragged.then(|| selection.cells()),
        )
    } else {
        let screen = app
            .fleet
            .with_screen(id, |s| selection::Viewport::capture(s, area))?;
        (std::sync::Arc::new(screen), None)
    };
    draw_screen(f, area, &screen, &app.theme, cells.as_ref());
    let cursor = selection.is_none().then_some(screen.cursor).flatten();
    app.fleet_view.panes.borrow_mut().push(panes::PaintedPane {
        id,
        frame,
        area,
        screen,
    });
    cursor
}

/// Draw the captured cells with the drag highlight, if any.
fn draw_screen(
    f: &mut Frame,
    area: Rect,
    screen: &selection::Viewport,
    theme: &Theme,
    selection: Option<&selection::CellRange>,
) {
    let buffer = f.buffer_mut();
    for row in 0..area.height {
        for col in 0..area.width {
            let Some(cell) = screen.cell(row, col) else {
                continue;
            };
            if cell.is_wide_continuation() {
                continue;
            }
            let mut style = Style::default()
                .fg(color(cell.fgcolor(), theme.fg))
                .bg(color(cell.bgcolor(), Color::Reset));
            for (on, modifier) in [
                (cell.bold(), Modifier::BOLD),
                (cell.dim(), Modifier::DIM),
                (cell.italic(), Modifier::ITALIC),
                (cell.underline(), Modifier::UNDERLINED),
                (cell.inverse(), Modifier::REVERSED),
            ] {
                if on {
                    style = style.add_modifier(modifier);
                }
            }
            if selection.is_some_and(|cells| cells.contains(&(row, col))) {
                style = style
                    .fg(theme.fg)
                    .bg(theme.selection)
                    .remove_modifier(Modifier::REVERSED | Modifier::DIM);
            }
            if let Some(target) = buffer.cell_mut((area.x + col, area.y + row)) {
                target.set_symbol(if cell.has_contents() {
                    cell.contents()
                } else {
                    " "
                });
                target.set_style(style);
            }
        }
    }
}

/// Discard an unfinished drag when focus or terminal geometry changes.
pub(crate) fn cancel_selection(app: &mut AppView) {
    app.fleet_view.selection = None;
}

/// The mouse over the fleet; `false` leaves it to the list.
pub fn mouse(app: &mut AppView, m: crossterm::event::MouseEvent) -> bool {
    app.fleet_view.section == Section::Fleet
        && (app.fleet_view.merge_error.is_some()
            || (app.fleet_view.launcher.is_none()
                && app.fleet_view.review.is_none()
                && panes::mouse(app, m)))
}

/// Whether keys and pastes belong to an attached, running agent.
#[must_use]
pub fn captures(app: &AppView) -> bool {
    app.popup == Popup::Agents
        && app
            .fleet_view
            .attached
            .and_then(|id| app.fleet.info(id))
            .is_some_and(|agent| agent.state.live())
}

/// Forward a paste to the attached agent; `false` when none is attached.
pub fn paste(app: &mut AppView, text: &str) -> bool {
    if !captures(app) {
        return false;
    }
    app.fleet_view.selection = None;
    app.fleet_view.copy_feedback.clear();
    if let Some(id) = app.fleet_view.attached
        && let Err(error) = app.fleet.paste(id, text)
    {
        app.push_status(format!("fleet: {error:#}"));
    }
    true
}

/// The bytes a terminal sends for `key`; `application_cursor` is the mode the
/// program asked for, which changes what the arrows send.
#[must_use]
pub fn encode_key(key: KeyEvent, application_cursor: bool) -> Vec<u8> {
    let alt = key.modifiers.contains(KeyModifiers::ALT);
    let ctrl = key.modifiers.contains(KeyModifiers::CONTROL);
    let shift = key.modifiers.contains(KeyModifiers::SHIFT);
    let arrow = |letter: char| {
        if application_cursor {
            format!("\x1bO{letter}")
        } else {
            format!("\x1b[{letter}")
        }
    };
    let mut bytes = match key.code {
        KeyCode::Char(c) if ctrl => match c.to_ascii_lowercase() {
            ' ' | '@' => vec![0],
            c @ 'a'..='z' => vec![c as u8 & 0x1f],
            '[' => vec![0x1b],
            '\\' => vec![0x1c],
            ']' => vec![0x1d],
            '^' => vec![0x1e],
            '_' | '/' => vec![0x1f],
            _ => Vec::new(),
        },
        KeyCode::Char(c) => c.to_string().into_bytes(),
        // A newline without submitting, as the agent CLIs read it.
        KeyCode::Enter if shift || alt => return b"\x1b\r".to_vec(),
        KeyCode::Enter => vec![b'\r'],
        KeyCode::Backspace => vec![0x7f],
        KeyCode::Tab => vec![b'\t'],
        KeyCode::BackTab => b"\x1b[Z".to_vec(),
        KeyCode::Esc => vec![0x1b],
        KeyCode::Up => arrow('A').into_bytes(),
        KeyCode::Down => arrow('B').into_bytes(),
        KeyCode::Right => arrow('C').into_bytes(),
        KeyCode::Left => arrow('D').into_bytes(),
        KeyCode::Home => arrow('H').into_bytes(),
        KeyCode::End => arrow('F').into_bytes(),
        KeyCode::Insert => b"\x1b[2~".to_vec(),
        KeyCode::Delete => b"\x1b[3~".to_vec(),
        KeyCode::PageUp => b"\x1b[5~".to_vec(),
        KeyCode::PageDown => b"\x1b[6~".to_vec(),
        KeyCode::F(n @ 1..=4) => vec![0x1b, b'O', b'P' + n - 1],
        KeyCode::F(n @ 5..=12) => {
            let code = [15, 17, 18, 19, 20, 21, 23, 24][usize::from(n - 5)];
            format!("\x1b[{code}~").into_bytes()
        }
        _ => Vec::new(),
    };
    if alt && !bytes.is_empty() {
        bytes.insert(0, 0x1b);
    }
    bytes
}

#[allow(clippy::too_many_lines)] // dispatch: one arm per key, same as the board always was
pub fn handle_key(app: &mut AppView, key: KeyEvent) -> Result<()> {
    app.fleet_view.selection = None;
    app.fleet_view.copy_feedback.clear();
    if app.fleet_view.section == Section::Runs {
        if app.fleet_view.run_open.is_some() {
            runs_transcript_key(app, key);
        } else {
            runs_key(app, key);
        }
        return Ok(());
    }
    if let Some(error) = &mut app.fleet_view.merge_error {
        if error.key(key) {
            app.fleet_view.merge_error = None;
        }
        return Ok(());
    }
    if let Some(id) = app.fleet_view.attached {
        terminal_key(app, id, key);
        return Ok(());
    }
    if app.fleet_view.launcher.is_some() {
        launcher_key(app, key);
        return Ok(());
    }
    if app.fleet_view.review.is_some() {
        return review::handle_key(app, key);
    }
    let rows = rows(app);
    let chosen = selected(app, &rows);
    if let Some(id) = app.fleet_view.confirm_stop {
        match super::classify_confirm_delete_key(key) {
            Some(super::ConfirmDeleteAction::Yes) => {
                app.fleet_view.confirm_stop = None;
                app.execute(AppCommand::Fleet {
                    action: FleetAction::Stop { id },
                })?;
            }
            Some(super::ConfirmDeleteAction::No) => app.fleet_view.confirm_stop = None,
            None => {}
        }
        return Ok(());
    }
    if let Some(text) = app.fleet_view.steer.take() {
        return steer_key(app, chosen, text, key);
    }
    let last = rows.len().saturating_sub(1);
    if app.fleet_view.grid && panes::grid_move(app, key, rows.len()) {
        return Ok(());
    }
    match key.code {
        KeyCode::Esc => app.popup = Popup::None,
        KeyCode::Tab | KeyCode::BackTab => app.fleet_view.section = Section::Runs,
        KeyCode::Char('v') => app.fleet_view.grid = !app.fleet_view.grid,
        KeyCode::Char('[') if key.modifiers.is_empty() => cycle_tab(app, false),
        KeyCode::Char(']') if key.modifiers.is_empty() => cycle_tab(app, true),
        KeyCode::PageUp | KeyCode::PageDown => {
            if let Some(agent) = &chosen {
                let step = SCROLL_STEP.cast_signed();
                let step = if key.code == KeyCode::PageUp {
                    step
                } else {
                    -step
                };
                panes::scroll_by(app, agent.id, step);
            }
        }
        KeyCode::Up | KeyCode::Char('k') => {
            app.fleet_view.selected = app.fleet_view.selected.min(last).saturating_sub(1);
        }
        KeyCode::Down | KeyCode::Char('j') => {
            app.fleet_view.selected = app.fleet_view.selected.saturating_add(1).min(last);
        }
        KeyCode::Home => app.fleet_view.selected = 0,
        KeyCode::End => app.fleet_view.selected = last,
        KeyCode::Enter => {
            if let Some(agent) = chosen {
                attach(app, agent.id);
            }
        }
        KeyCode::Char('d') if key.modifiers.contains(KeyModifiers::CONTROL) => {
            app.fleet_view.confirm_stop = chosen.map(|agent| agent.id);
        }
        KeyCode::Char('n') => app.fleet_view.launcher = Some(Launcher::default()),
        KeyCode::Char('s') if chosen.as_ref().is_some_and(|agent| agent.state.live()) => {
            app.fleet_view.steer = Some(String::new());
        }
        KeyCode::Char('d') if !key.modifiers.contains(KeyModifiers::CONTROL) => {
            if let Some(agent) = chosen {
                review::open(app, agent.id, review::DIFF);
            }
        }
        KeyCode::Char('c') => {
            if let Some(agent) = chosen {
                app.execute(AppCommand::Fleet {
                    action: FleetAction::Check { id: agent.id },
                })?;
            }
        }
        KeyCode::Char('m') => {
            if let Some(agent) = chosen {
                merge(app, agent.id);
            }
        }
        _ => {}
    }
    Ok(())
}

/// Keys for the runs section: Tab switches to the fleet, the rest behave like
/// the old `/agents` list.
fn runs_key(app: &mut AppView, key: KeyEvent) {
    let runs = runs_newest_first(app);
    let total = runs.len();
    let view = &mut app.fleet_view;
    match key.code {
        KeyCode::Esc => app.popup = Popup::None,
        KeyCode::Tab | KeyCode::BackTab => view.section = view.section.next(),
        KeyCode::Up | KeyCode::Char('k') => view.run_selected = view.run_selected.saturating_sub(1),
        KeyCode::Down | KeyCode::Char('j') if total > 0 => {
            view.run_selected = (view.run_selected + 1).min(total - 1);
        }
        KeyCode::PageUp => view.run_selected = view.run_selected.saturating_sub(10),
        KeyCode::PageDown => {
            view.run_selected = (view.run_selected + 10).min(total.saturating_sub(1));
        }
        KeyCode::Home => view.run_selected = 0,
        KeyCode::End => view.run_selected = total.saturating_sub(1),
        KeyCode::Enter if total > 0 => {
            view.run_open = Some(runs[view.run_selected.min(total - 1)].id.clone());
            view.run_scroll = 0;
        }
        _ => {}
    }
}

/// Keys while one run's transcript is open.
fn runs_transcript_key(app: &mut AppView, key: KeyEvent) {
    let view = &mut app.fleet_view;
    let page = 10;
    match key.code {
        KeyCode::Esc => view.run_open = None,
        KeyCode::Tab | KeyCode::BackTab => view.section = view.section.next(),
        KeyCode::Up | KeyCode::Char('k') => view.run_scroll += 1,
        KeyCode::Down | KeyCode::Char('j') => view.run_scroll = view.run_scroll.saturating_sub(1),
        KeyCode::PageUp => view.run_scroll += page,
        KeyCode::PageDown => view.run_scroll = view.run_scroll.saturating_sub(page),
        KeyCode::Home | KeyCode::Char('g') => view.run_scroll = usize::MAX / 2,
        KeyCode::End | KeyCode::Char('G') => view.run_scroll = 0,
        KeyCode::Char('t') => view.tools_open = !view.tools_open,
        KeyCode::Char('r') if !key.modifiers.contains(KeyModifiers::CONTROL) => {
            view.hide_reasoning = !view.hide_reasoning;
        }
        _ => {}
    }
}

/// A key while a follow-up is being typed for the picked agent.
fn steer_key(
    app: &mut AppView,
    chosen: Option<AgentInfo>,
    mut text: String,
    key: KeyEvent,
) -> Result<()> {
    match super::classify_edit_key(key) {
        Some(super::EditAction::Cancel) => {}
        Some(super::EditAction::Save) => {
            if let Some(agent) = chosen.filter(|_| !text.trim().is_empty()) {
                app.execute(AppCommand::Fleet {
                    action: FleetAction::Send { id: agent.id, text },
                })?;
            }
        }
        Some(super::EditAction::Backspace) => {
            text.pop();
            app.fleet_view.steer = Some(text);
        }
        Some(super::EditAction::Push(c)) => {
            text.push(c);
            app.fleet_view.steer = Some(text);
        }
        None => app.fleet_view.steer = Some(text),
    }
    Ok(())
}

/// A key in the new-agent form: arrows pick the CLI, text is the job, Enter
/// starts it and opens its terminal.
fn launcher_key(app: &mut AppView, key: KeyEvent) {
    let Some(launcher) = app.fleet_view.launcher.as_mut() else {
        return;
    };
    let kinds = launcher.kinds.len() + 1;
    match key.code {
        KeyCode::Left | KeyCode::BackTab | KeyCode::Right | KeyCode::Tab => {
            let back = matches!(key.code, KeyCode::Left | KeyCode::BackTab);
            launcher.kind = (launcher.kind + if back { kinds - 1 } else { 1 }) % kinds;
            launcher.skip_approvals = false;
            launcher.error = None;
            if launcher.is_shell() && launcher.field == Field::Model {
                launcher.field = Field::Job;
            }
        }
        KeyCode::Esc => {
            app.fleet_view.launcher = None;
            // Nothing to go back to: the form was the whole view.
            if app.fleet.list(None).is_empty() {
                app.popup = Popup::None;
            }
        }
        KeyCode::Up => launcher.step_field(false),
        KeyCode::Down => launcher.step_field(true),
        KeyCode::Char('t') if key.modifiers.contains(KeyModifiers::CONTROL) => {
            launcher.isolate = !launcher.isolate;
            launcher.skip_approvals = false;
            launcher.error = None;
        }
        KeyCode::Char('p') if key.modifiers.contains(KeyModifiers::CONTROL) => {
            if launcher.can_skip_approvals() {
                launcher.skip_approvals = !launcher.skip_approvals;
                launcher.error = None;
            }
        }
        KeyCode::Enter => {
            let text = |value: &str| {
                let value = value.trim();
                (!value.is_empty()).then(|| value.to_string())
            };
            let cwd = tab(app);
            let Some(launcher) = app.fleet_view.launcher.as_ref() else {
                return;
            };
            let action = if let Some(kind) = launcher.chosen() {
                FleetAction::Start {
                    kind,
                    prompt: launcher.job.trim().to_string(),
                    model: text(&launcher.model),
                    isolate: launcher.isolate,
                    skip_approvals: launcher.skip_approvals,
                    role: text(&launcher.role),
                    cwd,
                }
            } else {
                FleetAction::Shell {
                    command: launcher.job.trim().to_string(),
                    isolate: launcher.isolate,
                    role: text(&launcher.role),
                    cwd,
                }
            };
            match app.core.execute(AppCommand::Fleet { action }) {
                Ok(()) => attach_newest(app),
                Err(error) => {
                    if let Some(launcher) = app.fleet_view.launcher.as_mut() {
                        launcher.skip_approvals = false;
                        launcher.error = Some(format!("{error:#}"));
                    }
                }
            }
        }
        KeyCode::Backspace => {
            launcher.text().pop();
        }
        KeyCode::Char(c) if !super::is_chord(key) => launcher.text().push(c),
        _ => {}
    }
}

/// A key while an agent's terminal is open: everything is the agent's except
/// the detach chord and the scrollback keys.
fn terminal_key(app: &mut AppView, id: u64, key: KeyEvent) {
    let live = app.fleet.info(id).is_some_and(|agent| agent.state.live());
    let detach = key.modifiers.contains(KeyModifiers::CONTROL)
        && matches!(key.code, KeyCode::Char(']' | '5'));
    if detach || (!live && key.code == KeyCode::Esc) {
        app.fleet.scroll(id, 0);
        app.fleet_view.attached = None;
        return;
    }
    let shift = key.modifiers.contains(KeyModifiers::SHIFT);
    let step = SCROLL_STEP.cast_signed();
    let scrolled = match key.code {
        KeyCode::PageUp if shift || !live => Some(step),
        KeyCode::PageDown if shift || !live => Some(-step),
        _ => None,
    };
    if let Some(step) = scrolled {
        panes::scroll_by(app, id, step);
        return;
    }
    if !live {
        return;
    }
    // Typing brings the terminal back to its output.
    app.fleet.scroll(id, 0);
    let application_cursor = app
        .fleet
        .with_screen(id, Screen::application_cursor)
        .unwrap_or_default();
    let bytes = encode_key(key, application_cursor);
    if !bytes.is_empty()
        && let Err(error) = app.fleet.write(id, &bytes)
    {
        app.push_status(format!("fleet: {error:#}"));
    }
}

#[cfg(all(test, unix))]
mod tests {
    use super::*;
    use dugix_core::fleet::Launch;
    use ratatui::Terminal;
    use ratatui::backend::TestBackend;
    use std::time::Duration;

    fn script(title: &str, body: &str) -> Launch {
        Launch {
            label: "sh".into(),
            title: title.into(),
            role: None,
            argv: vec!["/bin/sh".into(), "-c".into(), body.into()],
            cwd: std::env::temp_dir(),
            isolate: false,
            auto: Vec::new(),
            require_worktree: false,
            manual: false,
        }
    }

    fn screen(app: &AppView, width: u16, height: u16) -> String {
        let mut terminal = Terminal::new(TestBackend::new(width, height)).unwrap();
        terminal.draw(|f| render(f, app)).unwrap();
        let buffer = terminal.backend().buffer().clone();
        buffer
            .content
            .chunks(usize::from(width))
            .map(|row| {
                row.iter()
                    .map(ratatui::buffer::Cell::symbol)
                    .collect::<String>()
            })
            .collect::<Vec<_>>()
            .join("\n")
    }

    async fn until(app: &AppView, what: &str, done: impl Fn(&AppView) -> bool) {
        for _ in 0..200 {
            if done(app) {
                return;
            }
            tokio::time::sleep(Duration::from_millis(50)).await;
        }
        panic!("timed out waiting for {what}");
    }

    fn key(code: KeyCode) -> KeyEvent {
        KeyEvent::new(code, KeyModifiers::NONE)
    }

    #[test]
    fn keys_encode_as_a_terminal_sends_them() {
        let ctrl = |c| KeyEvent::new(KeyCode::Char(c), KeyModifiers::CONTROL);
        assert_eq!(encode_key(key(KeyCode::Char('é')), false), "é".as_bytes());
        assert_eq!(encode_key(ctrl('c'), false), [3]);
        assert_eq!(encode_key(key(KeyCode::Enter), false), b"\r");
        assert_eq!(
            encode_key(KeyEvent::new(KeyCode::Enter, KeyModifiers::SHIFT), false),
            b"\x1b\r"
        );
        assert_eq!(encode_key(key(KeyCode::Up), false), b"\x1b[A");
        assert_eq!(encode_key(key(KeyCode::Up), true), b"\x1bOA");
        assert_eq!(
            encode_key(KeyEvent::new(KeyCode::Char('b'), KeyModifiers::ALT), false),
            b"\x1bb"
        );
        assert_eq!(encode_key(key(KeyCode::F(5)), false), b"\x1b[15~");
        assert_eq!(encode_key(key(KeyCode::BackTab), false), b"\x1b[Z");
    }

    #[test]
    fn the_agy_launcher_requires_opt_in_for_each_worktree_launch() {
        let mut app = crate::ui::popups::tests::test_app();
        open(&mut app, Section::Fleet);
        let ctrl = |c| KeyEvent::new(KeyCode::Char(c), KeyModifiers::CONTROL);
        assert!(!screen(&app, 110, 30).contains("approvals"));
        while app.fleet_view.launcher.as_ref().unwrap().chosen() != Some(Kind::Agy) {
            handle_key(&mut app, key(KeyCode::Right)).unwrap();
        }
        assert!(screen(&app, 110, 30).contains("approvals"));
        assert!(!screen(&app, 110, 30).contains("Approvals off"));
        handle_key(&mut app, ctrl('p')).unwrap();
        assert!(screen(&app, 110, 30).contains("Approvals off for this launch"));
        handle_key(&mut app, ctrl('t')).unwrap();
        handle_key(&mut app, ctrl('p')).unwrap();
        assert!(!screen(&app, 110, 30).contains("approvals"));
        handle_key(&mut app, ctrl('t')).unwrap();
        assert!(!screen(&app, 110, 30).contains("Approvals off"));
        handle_key(&mut app, ctrl('p')).unwrap();
        handle_key(&mut app, key(KeyCode::Right)).unwrap();
        handle_key(&mut app, key(KeyCode::Left)).unwrap();
        assert!(!screen(&app, 110, 30).contains("Approvals off"));
    }

    #[test]
    fn the_launcher_offers_only_the_shell_when_no_agent_cli_is_installed() {
        let mut app = crate::ui::popups::tests::test_app();
        open(&mut app, Section::Fleet);
        app.fleet_view.launcher.as_mut().unwrap().kinds = vec![Kind::Codex];
        let form = screen(&app, 110, 30);
        assert!(form.contains("codex") && !form.contains("claude"), "{form}");
        app.fleet_view.launcher.as_mut().unwrap().kinds.clear();
        let form = screen(&app, 160, 40);
        assert!(form.contains("No agent CLI found on PATH"), "{form}");
        assert!(form.contains("Opens your shell"), "{form}");
        handle_key(&mut app, key(KeyCode::Right)).unwrap();
        assert!(app.fleet_view.launcher.as_ref().unwrap().is_shell());
    }

    #[tokio::test]
    async fn the_board_lists_agents_blocked_first_and_attaching_types_into_one() {
        let mut app = crate::ui::popups::tests::test_app();
        assert_eq!(
            app.parse_command("fleet").unwrap(),
            AppCommand::Fleet {
                action: FleetAction::Open
            }
        );
        open(&mut app, Section::Fleet);
        let form = screen(&app, 110, 30);
        assert!(
            form.contains("New agent") && form.contains("pi") && form.contains("agy"),
            "{form}"
        );
        assert!(form.contains("Opens claude in its own terminal"), "{form}");
        assert!(form.contains("own branch and worktree"), "{form}");
        handle_key(&mut app, key(KeyCode::Right)).unwrap();
        for c in "fix it".chars() {
            handle_key(&mut app, key(KeyCode::Char(c))).unwrap();
        }
        // Down moves typing to the role, then the model; Ctrl+T works in your tree instead.
        handle_key(&mut app, key(KeyCode::Down)).unwrap();
        for c in "tests".chars() {
            handle_key(&mut app, key(KeyCode::Char(c))).unwrap();
        }
        handle_key(&mut app, key(KeyCode::Down)).unwrap();
        for c in "haiku".chars() {
            handle_key(&mut app, key(KeyCode::Char(c))).unwrap();
        }
        handle_key(
            &mut app,
            KeyEvent::new(KeyCode::Char('t'), KeyModifiers::CONTROL),
        )
        .unwrap();
        let launcher = app.fleet_view.launcher.as_ref().unwrap();
        assert_eq!(
            (
                launcher.job.as_str(),
                launcher.role.as_str(),
                launcher.model.as_str(),
                launcher.isolate
            ),
            ("fix it", "tests", "haiku", false)
        );
        let form = screen(&app, 110, 30);
        assert!(
            form.contains("Opens codex in its own terminal")
                && form.contains("❯ fix it")
                && form.contains("❯ tests")
                && form.contains("❯ haiku")
                && form.contains("directly in your tree"),
            "{form}"
        );
        handle_key(&mut app, key(KeyCode::Esc)).unwrap();
        assert_eq!(app.popup, Popup::None, "nothing to go back to");

        let asking = app
            .fleet
            .spawn(
                "",
                script(
                    "delete the build dir",
                    "echo 'Do you want to proceed? (y/n)'; read a; echo \"answer=$a\"; read b",
                ),
            )
            .unwrap();
        app.fleet
            .spawn("", script("write the docs", "echo drafting; read a"))
            .unwrap();
        open(&mut app, Section::Fleet);
        assert!(app.fleet_view.launcher.is_none(), "agents exist: the board");
        handle_key(&mut app, key(KeyCode::Char('n'))).unwrap();
        assert!(screen(&app, 110, 30).contains("New agent"));
        handle_key(&mut app, key(KeyCode::Esc)).unwrap();
        assert_eq!(app.popup, Popup::Agents, "Esc returns to the board");
        until(&app, "both agents to settle", |app| {
            app.fleet.blocked() == 1
                && app
                    .fleet
                    .list(None)
                    .iter()
                    .all(|agent| agent.state != State::Working)
        })
        .await;
        let board = screen(&app, 110, 30);
        assert!(board.contains("2 running · 1 need you"), "{board}");
        let blocked = board.find("sh 1 delete the build dir").expect(&board);
        let idle = board.find("sh 2 write the docs").expect(&board);
        assert!(blocked < idle, "the blocked agent leads:\n{board}");
        assert!(board.contains("blocked · 0m0"), "{board}");
        assert!(board.contains("Do you want to proceed? (y/n)"), "{board}");

        // `s` steers from the board without attaching.
        handle_key(&mut app, key(KeyCode::Down)).unwrap();
        handle_key(&mut app, key(KeyCode::Char('s'))).unwrap();
        for c in "go".chars() {
            handle_key(&mut app, key(KeyCode::Char(c))).unwrap();
        }
        assert!(screen(&app, 110, 30).contains("tell sh 2 ❯ go"));
        handle_key(&mut app, key(KeyCode::Esc)).unwrap();
        assert_eq!(app.popup, Popup::Agents, "Esc leaves the steer line first");

        // Enter attaches to the blocked agent; its terminal takes the keys.
        handle_key(&mut app, key(KeyCode::Up)).unwrap();
        handle_key(&mut app, key(KeyCode::Enter)).unwrap();
        assert_eq!(app.fleet_view.attached, Some(asking));
        assert!(captures(&app));
        let terminal = screen(&app, 110, 30);
        assert!(terminal.contains("sh 1 · blocked"), "{terminal}");
        assert!(terminal.contains("^] detach"), "{terminal}");
        assert!(
            terminal.contains("Do you want to proceed? (y/n)"),
            "{terminal}"
        );
        handle_key(&mut app, key(KeyCode::Char('y'))).unwrap();
        handle_key(&mut app, key(KeyCode::Enter)).unwrap();
        until(&app, "the answer", |app| {
            screen(app, 110, 30).contains("answer=y")
        })
        .await;
        assert!(paste(&mut app, "pasted"));
        handle_key(
            &mut app,
            KeyEvent::new(KeyCode::Char(']'), KeyModifiers::CONTROL),
        )
        .unwrap();
        assert_eq!(app.fleet_view.attached, None);
        assert!(!paste(&mut app, "ignored"));

        // Two keys stop an agent.
        let stop = KeyEvent::new(KeyCode::Char('d'), KeyModifiers::CONTROL);
        handle_key(&mut app, stop).unwrap();
        assert!(screen(&app, 110, 30).contains("Stop agent?"));
        handle_key(&mut app, stop).unwrap();
        assert_eq!(app.fleet.list(None).len(), 1);

        // Starting an agent lands in its terminal, not on the board.
        attach_newest(&mut app);
        assert_eq!(
            app.fleet_view.attached,
            app.fleet.list(None).last().map(|a| a.id)
        );
        assert!(screen(&app, 110, 30).contains("^] detach"));
        app.fleet.shutdown();
    }

    fn wheel(app: &mut AppView, kind: crossterm::event::MouseEventKind, column: u16, row: u16) {
        assert!(mouse(
            app,
            crossterm::event::MouseEvent {
                kind,
                column,
                row,
                modifiers: KeyModifiers::NONE,
            }
        ));
    }

    #[tokio::test]
    async fn dragging_over_the_fleet_terminal_highlights_and_copies_text() {
        use crossterm::event::{MouseButton::Left, MouseEventKind as Mouse};

        let mut app = crate::ui::popups::tests::test_app();
        app.clipboard = None;
        let id = app.fleet
            .spawn(
                "",
                script("host", r"stty -echo; printf 'prefix DEMO-CODE suffix'; read a; printf '\r\033[Knew-output'; read a"),
            )
            .unwrap();
        attach_newest(&mut app);
        until(&app, "terminal text", |app| {
            screen(app, 110, 30).contains("prefix DEMO-CODE suffix")
        })
        .await;
        let area = app.fleet_view.panes.borrow()[0].area;
        let (first, last) = (area.x + 7, area.x + 15);
        // The PTY can advance between the frame the user saw and their press.
        app.fleet.write(id, b"\n").unwrap();
        until(&app, "new output without a redraw", |app| {
            app.fleet
                .with_screen(id, |screen| screen.contents().contains("new-output"))
                == Some(true)
        })
        .await;
        wheel(&mut app, Mouse::Down(Left), last, area.y);
        wheel(&mut app, Mouse::Drag(Left), first, area.y);
        assert_eq!(
            app.fleet_view.selection.as_ref().unwrap().text(),
            "DEMO-CODE"
        );

        let mut terminal = Terminal::new(TestBackend::new(110, 30)).unwrap();
        terminal.draw(|f| render(f, &app)).unwrap();
        let buffer = terminal.backend().buffer();
        assert_eq!(buffer[(first, area.y)].bg, app.theme.selection);
        assert_eq!(buffer[(last, area.y)].bg, app.theme.selection);
        assert_ne!(buffer[(first - 1, area.y)].bg, app.theme.selection);
        assert_ne!(buffer[(last + 1, area.y)].bg, app.theme.selection);

        wheel(&mut app, Mouse::Up(Left), first, area.y);
        assert!(screen(&app, 110, 30).contains("clipboard unavailable"));
        app.fleet.shutdown();
    }

    #[tokio::test]
    async fn the_grid_shows_every_agent_with_its_role_and_scrolls_under_the_wheel() {
        use crossterm::event::{MouseButton, MouseEventKind};
        let mut app = crate::ui::popups::tests::test_app();
        let mut tests = script("cover the parser", "seq 1 200; echo tests-ready; read a");
        tests.role = Some("tests".into());
        let tests = app.fleet.spawn("", tests).unwrap();
        let mut review = script("review the diff", "echo review-ready; read a");
        review.role = Some("reviewer".into());
        let review = app.fleet.spawn("", review).unwrap();
        open(&mut app, Section::Fleet);
        until(&app, "both agents to draw", |app| {
            let board = screen(app, 160, 40);
            board.contains("review-ready")
        })
        .await;

        // The board: the list with roles, the picked agent live beside it.
        let board = screen(&app, 160, 40);
        assert!(board.contains("sh 2 reviewer review the diff"), "{board}");
        assert!(board.contains("sh 1 tests cover the parser"), "{board}");
        assert!(
            board.contains("tests, reviewer") || board.contains("reviewer, tests"),
            "{board}"
        );
        assert!(board.contains("review-ready"), "the preview: {board}");

        // v: every terminal at once.
        handle_key(&mut app, key(KeyCode::Char('v'))).unwrap();
        until(&app, "the tests agent to draw", |app| {
            screen(app, 160, 40).contains("tests-ready")
        })
        .await;
        let grid = screen(&app, 160, 40);
        assert!(
            grid.contains("review-ready") && grid.contains("tests-ready"),
            "{grid}"
        );
        assert_eq!(app.fleet_view.panes.borrow().len(), 2);

        // The wheel scrolls the terminal under it, and only that one.
        let tile = app
            .fleet_view
            .panes
            .borrow()
            .iter()
            .find(|pane| pane.id == tests)
            .map(|pane| pane.frame)
            .unwrap();
        let (x, y) = (tile.x + 2, tile.y + 2);
        for _ in 0..4 {
            wheel(&mut app, MouseEventKind::ScrollUp, x, y);
        }
        assert_eq!(panes::scrolled(&app, tests), 12);
        assert_eq!(panes::scrolled(&app, review), 0);
        assert!(screen(&app, 160, 40).contains("12 rows back"));
        wheel(&mut app, MouseEventKind::ScrollDown, x, y);
        assert_eq!(panes::scrolled(&app, tests), 9);

        // A click picks a tile, a second types into it in place.
        for _ in 0..2 {
            wheel(&mut app, MouseEventKind::Down(MouseButton::Left), x, y);
            wheel(&mut app, MouseEventKind::Up(MouseButton::Left), x, y);
        }
        assert_eq!(app.fleet_view.attached, Some(tests));
        assert!(app.fleet_view.grid, "typing stays in the grid");
        assert_eq!(panes::scrolled(&app, tests), 0, "typing follows the output");
        assert!(captures(&app));
        assert!(screen(&app, 160, 40).contains("stop typing"));
        handle_key(
            &mut app,
            KeyEvent::new(KeyCode::Char(']'), KeyModifiers::CONTROL),
        )
        .unwrap();
        assert_eq!(app.fleet_view.attached, None);

        // PgUp scrolls the picked agent from the keyboard.
        handle_key(&mut app, key(KeyCode::PageUp)).unwrap();
        let picked = selected(&app, &rows(&app)).unwrap().id;
        assert_eq!(panes::scrolled(&app, picked), SCROLL_STEP);
        app.fleet.shutdown();
    }

    #[tokio::test]
    async fn project_tabs_split_the_fleet_and_the_shell_tab_opens_any_command() {
        let mut app = crate::ui::popups::tests::test_app();
        let base = std::env::temp_dir().join(format!("dugix-tabs-{}", uuid::Uuid::new_v4()));
        let (web, api) = (base.join("web"), base.join("api"));
        std::fs::create_dir_all(&web).unwrap();
        std::fs::create_dir_all(&api).unwrap();
        for (home, title) in [
            (&web, "style the page"),
            (&api, "add the route"),
            (&api, "test it"),
        ] {
            let mut launch = script(title, "echo up; read a");
            launch.cwd.clone_from(home);
            app.fleet.spawn("", launch).unwrap();
        }
        open(&mut app, Section::Fleet);
        handle_key(&mut app, key(KeyCode::Tab)).unwrap();
        assert!(
            screen(&app, 160, 40).contains("Agents · runs"),
            "Tab should switch views even when Fleet has project tabs"
        );
        handle_key(&mut app, key(KeyCode::Tab)).unwrap();
        assert!(app.fleet_view.section == Section::Fleet);
        let board = screen(&app, 160, 40);
        assert!(
            board.contains("all 3") && board.contains("web 1") && board.contains("api 2"),
            "{board}"
        );
        assert!(
            board.contains("Tab agents") && board.contains("[ / ] project"),
            "{board}"
        );
        assert_eq!(rows(&app).len(), 3);

        // The bracket keys change projects without leaving Fleet.
        handle_key(&mut app, key(KeyCode::Char(']'))).unwrap();
        assert_eq!(app.fleet_view.tab.as_deref(), Some(web.as_path()));
        let titles = |app: &AppView| {
            rows(app)
                .into_iter()
                .map(|agent| agent.title)
                .collect::<Vec<_>>()
        };
        assert_eq!(titles(&app), ["style the page"]);
        handle_key(&mut app, key(KeyCode::Char(']'))).unwrap();
        assert_eq!(titles(&app), ["test it", "add the route"]);
        assert!(!screen(&app, 160, 40).contains("style the page"));
        handle_key(&mut app, key(KeyCode::Tab)).unwrap();
        assert!(app.fleet_view.section == Section::Runs);
        handle_key(&mut app, key(KeyCode::Tab)).unwrap();
        assert_eq!(
            titles(&app),
            ["test it", "add the route"],
            "project survives switching views"
        );

        // The shell tab: no model field, and it starts in the open project.
        handle_key(&mut app, key(KeyCode::Char('n'))).unwrap();
        for _ in 0..Kind::ALL.len() {
            handle_key(&mut app, key(KeyCode::Right)).unwrap();
        }
        let form = screen(&app, 160, 40);
        assert!(
            form.contains("Opens your shell for api") && !form.contains("model (empty"),
            "{form}"
        );
        handle_key(&mut app, key(KeyCode::Down)).unwrap();
        handle_key(&mut app, key(KeyCode::Down)).unwrap();
        assert!(
            app.fleet_view.launcher.as_ref().unwrap().field == Field::Job,
            "the model field is skipped"
        );
        handle_key(&mut app, key(KeyCode::BackTab)).unwrap();
        handle_key(&mut app, key(KeyCode::Esc)).unwrap();

        handle_key(&mut app, key(KeyCode::Char('['))).unwrap();
        handle_key(&mut app, key(KeyCode::Char('['))).unwrap();
        assert_eq!(app.fleet_view.tab, None, "back on all");
        assert_eq!(rows(&app).len(), 3);
        app.fleet.shutdown();
        let _ = std::fs::remove_dir_all(base);
    }

    #[tokio::test]
    async fn the_wheel_reaches_full_screen_agents_as_a_terminal_sends_it() {
        let app = crate::ui::popups::tests::test_app();
        let mouse = app
            .fleet
            .spawn(
                "",
                script(
                    "mouse",
                    r"printf '\033[?1049h\033[?1000h\033[?1006hready'; read a",
                ),
            )
            .unwrap();
        let alternate = app
            .fleet
            .spawn("", script("alt", r"printf '\033[?1049hready'; read a"))
            .unwrap();
        let plain = app
            .fleet
            .spawn("", script("plain", "echo ready; read a"))
            .unwrap();
        until(&app, "the agents to set their modes", |app| {
            [mouse, alternate, plain].iter().all(|id| {
                app.fleet
                    .with_screen(*id, |screen| screen.contents().contains("ready"))
                    .unwrap_or_default()
            })
        })
        .await;
        let notch = |id, up| {
            app.fleet
                .with_screen(id, |screen| panes::wheel_bytes(screen, up, (5, 3)))
                .flatten()
        };
        assert_eq!(notch(mouse, true), Some(b"\x1b[<64;5;3M".to_vec()));
        assert_eq!(notch(mouse, false), Some(b"\x1b[<65;5;3M".to_vec()));
        assert_eq!(notch(alternate, true), Some(b"\x1b[A".to_vec()));
        assert_eq!(notch(plain, true), None, "its own scrollback moves");
        app.fleet.shutdown();
    }

    fn git(dir: &std::path::Path, args: &[&str]) {
        let output = std::process::Command::new("git")
            .arg("-C")
            .arg(dir)
            .args([
                "-c",
                "user.name=t",
                "-c",
                "user.email=t@t.invalid",
                "-c",
                "commit.gpgsign=false",
            ])
            .args(args)
            .output()
            .unwrap();
        assert!(output.status.success(), "git {args:?}: {output:?}");
    }

    #[tokio::test]
    async fn reviewing_an_agent_shows_its_diff_and_check_before_merging() {
        let repo = std::env::temp_dir().join(format!("dugix-review-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(repo.join("scripts")).unwrap();
        let repo = repo.canonicalize().unwrap();
        std::fs::write(repo.join("calc.py"), "def add(a, b):\n    return a - b\n").unwrap();
        std::fs::write(
            repo.join("scripts/check.sh"),
            "grep -q 'a + b' calc.py && echo 'all green'\n",
        )
        .unwrap();
        git(&repo, &["init", "-q", "-b", "main"]);
        git(&repo, &["add", "-A"]);
        git(&repo, &["commit", "-q", "-m", "init"]);

        let mut app = crate::ui::popups::tests::test_app();
        let mut launch = script(
            "fix add",
            "printf 'def add(a, b):\\n    return a + b\\n' > calc.py; echo fixed; read gone",
        );
        launch.cwd = repo.clone();
        launch.isolate = true;
        let id = app.fleet.spawn("", launch).unwrap();
        open(&mut app, Section::Fleet);
        until(&app, "the fix to be measured", |app| {
            app.fleet.info(id).is_some_and(|agent| {
                agent.state == State::Idle && agent.changes.is_some_and(|c| c.files == 1)
            })
        })
        .await;
        assert!(screen(&app, 110, 30).contains("1 file +1 −1"));

        handle_key(&mut app, key(KeyCode::Char('d'))).unwrap();
        let diff = screen(&app, 110, 30);
        assert!(
            diff.contains("Review sh 1") && diff.contains("calc.py"),
            "{diff}"
        );
        assert!(
            diff.contains("return a + b") && diff.contains("return a - b"),
            "{diff}"
        );

        handle_key(&mut app, key(KeyCode::Tab)).unwrap();
        assert!(screen(&app, 110, 30).contains("Not checked since its last change"));
        handle_key(&mut app, key(KeyCode::Char('c'))).unwrap();
        until(&app, "the check to pass", |app| {
            app.fleet
                .info(id)
                .and_then(|agent| agent.check)
                .is_some_and(|check| check.passed() == Some(true))
        })
        .await;
        let check = screen(&app, 110, 30);
        assert!(
            check.contains("check passed in") && check.contains("$ sh scripts/check.sh"),
            "{check}"
        );
        assert!(check.contains("all green"), "{check}");

        handle_key(&mut app, key(KeyCode::Char('m'))).unwrap();
        assert_eq!(
            std::fs::read_to_string(repo.join("calc.py")).unwrap(),
            "def add(a, b):\n    return a + b\n"
        );
        handle_key(&mut app, key(KeyCode::Tab)).unwrap();
        assert!(screen(&app, 110, 30).contains("no changes yet"));
        handle_key(&mut app, key(KeyCode::Esc)).unwrap();
        assert!(app.fleet_view.review.is_none(), "back on the board");
        assert_eq!(app.popup, Popup::Agents);
        app.fleet.shutdown();
        let _ = std::fs::remove_dir_all(repo);
    }
}
