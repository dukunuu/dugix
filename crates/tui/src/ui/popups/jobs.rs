use anyhow::{Context, Result};
use crossterm::event::{KeyCode, KeyEvent, KeyModifiers};
use dugix_core::app::{AppCommand, Popup, clamp_cursor};
use dugix_core::jobs::{Job, JobRun, JobSpec};
use ratatui::Frame;
use ratatui::layout::Rect;
use ratatui::style::Style;
use ratatui::text::Line;
use ratatui::widgets::{ListItem, ListState, Paragraph};

use crate::app_view::AppView;
use crate::path_completion::{self, Action, Kind, PathMenu};

use super::chrome::{self, PopupFrame, ctrl, hint, keys};

const ROOT: usize = 2;
const LABELS: [&str; 12] = [
    "name",
    "prompt",
    "root",
    "mode (agent|auto)",
    "trigger (interval|once|until_done)",
    "interval minutes",
    "run-at (RFC 3339)",
    "stop command",
    "max iterations",
    "max cost USD",
    "max wall minutes",
    "notify (always|on_failure|on_change)",
];

#[derive(Default)]
pub struct JobsPopup {
    pub jobs: Vec<Job>,
    pub runs: Vec<JobRun>,
    pub selected: usize,
    pub confirm_delete: bool,
    pub form: Option<JobForm>,
    pub logs: Option<String>,
    pub scroll: u16,
}

pub struct JobForm {
    pub values: [String; 12],
    pub field: usize,
    pub error: String,
    paths: PathMenu,
}

impl JobForm {
    fn new(root: String) -> Self {
        Self {
            values: [
                String::new(),
                String::new(),
                root,
                "agent".into(),
                "until_done".into(),
                "1440".into(),
                String::new(),
                String::new(),
                "5".into(),
                "1.00".into(),
                "30".into(),
                "always".into(),
            ],
            field: 0,
            error: String::new(),
            paths: PathMenu::default(),
        }
    }

    fn refresh_paths(&mut self) {
        if self.field == ROOT {
            self.paths.refresh(
                Kind::Directory,
                &self.values[ROOT],
                &path_completion::cwd(),
                None,
            );
        } else {
            self.paths.reset();
        }
    }

    fn spec(&self) -> Result<JobSpec> {
        let value = &self.values;
        let spec = JobSpec {
            name: value[0].clone(),
            prompt: value[1].clone(),
            root: value[2].clone(),
            mode: value[3].clone(),
            trigger_kind: value[4].clone(),
            interval_minutes: value[5].parse().context("interval must be an integer")?,
            run_at: (!value[6].is_empty()).then(|| value[6].clone()),
            stop_command: (!value[7].is_empty()).then(|| value[7].clone()),
            max_iters: value[8].parse().context("iterations must be an integer")?,
            max_cost_usd: value[9].parse().context("cost must be a number")?,
            max_wall_minutes: value[10]
                .parse()
                .context("wall minutes must be an integer")?,
            notify: value[11].clone(),
            ..JobSpec::default()
        };
        spec.validate()?;
        Ok(spec)
    }
}

pub fn open(app: &mut AppView, create: bool) -> Result<()> {
    app.collect_job_notifications()?;
    refresh(app)?;
    app.jobs_popup.confirm_delete = false;
    app.jobs_popup.logs = None;
    app.jobs_popup.scroll = 0;
    app.jobs_popup.form = if create {
        Some(JobForm::new(
            app.workspace
                .as_ref()
                .map(|workspace| workspace.root().display().to_string())
                .unwrap_or_default(),
        ))
    } else {
        None
    };
    app.popup = Popup::Jobs;
    Ok(())
}

fn refresh(app: &mut AppView) -> Result<()> {
    app.jobs_popup.jobs = app.db.list_jobs()?;
    app.jobs_popup.runs = app.db.list_job_runs()?;
    app.jobs_popup.selected = app
        .jobs_popup
        .selected
        .min(app.jobs_popup.jobs.len().saturating_sub(1));
    Ok(())
}

#[allow(clippy::too_many_lines)] // list rows + confirmation chrome
pub fn render(frame: &mut Frame, app: &AppView) {
    let area = chrome::popup_area(app, frame.area(), "jobs", chrome::WIDE);
    if let Some(logs) = &app.jobs_popup.logs {
        render_logs(frame, app, area, logs);
        return;
    }
    if let Some(form) = &app.jobs_popup.form {
        render_form(frame, app, area, form);
        return;
    }
    let device = app.db.device_id().unwrap_or_default();
    let selected = app.jobs_popup.jobs.get(app.jobs_popup.selected);
    let confirming = app.jobs_popup.confirm_delete;
    let total = app.jobs_popup.jobs.len();
    let parked = app
        .jobs_popup
        .runs
        .iter()
        .filter(|run| run.status == "parked")
        .count();
    let count = format!("{total} job{}", if total == 1 { "" } else { "s" });
    let count = if parked > 0 {
        format!("{count} · {parked} parked")
    } else {
        count
    };
    let (title, hints) = if confirming {
        (
            "Delete job?",
            vec![hint(ctrl('d'), "delete"), hint(keys::ESC, "cancel")],
        )
    } else {
        let mut hints = vec![
            hint(keys::MOVE, ""),
            hint(keys::ENTER, "logs"),
            hint("n", "new"),
        ];
        if selected.is_some_and(|job| job.device_id == device) {
            hints.extend([
                hint(keys::SPACE, "enable"),
                hint("w", "daily"),
                hint("r", "run"),
                hint(ctrl('d'), "delete"),
            ]);
        }
        hints.push(hint(keys::ESC, "close"));
        ("Jobs", hints)
    };
    let inner = chrome::render_popup(
        frame,
        area,
        &PopupFrame {
            title,
            count: if confirming { "" } else { &count },
            hints: &hints,
            tone: if confirming {
                chrome::Tone::Danger
            } else {
                chrome::Tone::Normal
            },
            focused: true,
        },
        app,
    );
    let detail = selected.map_or_else(String::new, |job| {
        if confirming {
            format!("“{}” and its run history will be deleted.", job.spec.name)
        } else {
            app.jobs_popup
                .runs
                .iter()
                .find(|run| run.job_id == job.id)
                .map_or_else(String::new, |run| run_details(job, run))
        }
    });
    let (list_area, detail_area) = chrome::split_with_detail(inner, &detail);
    chrome::render_detail(frame, detail_area, &detail, &app.theme);
    let items: Vec<_> = app
        .jobs_popup
        .jobs
        .iter()
        .map(|job| {
            let run = app.jobs_popup.runs.iter().find(|run| run.job_id == job.id);
            let status = run.map_or("never run", |run| run.status.as_str());
            ListItem::new(Line::from(format!(
                "{} · {} · {} · {} · {status}{}",
                job.spec.topic.as_deref().unwrap_or(&job.spec.name),
                job.spec.kind,
                job.spec.trigger_kind,
                if job.enabled == 1 {
                    "enabled"
                } else {
                    "disabled"
                },
                if job.device_id == device {
                    ""
                } else {
                    " · other device (read-only)"
                }
            )))
        })
        .collect();
    let mut state = ListState::default();
    if !app.jobs_popup.jobs.is_empty() {
        state.select(Some(app.jobs_popup.selected));
    }
    chrome::render_list(
        frame,
        chrome::standard_list(items, &app.theme),
        &mut state,
        list_area,
        app.jobs_popup.jobs.len(),
        1,
        app,
    );
    if app.jobs_popup.jobs.is_empty() {
        chrome::render_empty(frame, list_area, "No jobs yet. n creates one.", &app.theme);
    }
}

fn render_form(frame: &mut Frame, app: &AppView, area: Rect, form: &JobForm) {
    let inner = chrome::render_popup(
        frame,
        area,
        &PopupFrame {
            title: "New job",
            count: "",
            hints: &[
                hint(
                    keys::TAB,
                    if form.paths.items.is_empty() {
                        "field"
                    } else {
                        "insert path"
                    },
                ),
                hint(keys::ENTER, "next"),
                hint(ctrl('s'), "save"),
                hint(keys::ESC, "cancel"),
            ],
            tone: chrome::Tone::Normal,
            focused: true,
        },
        app,
    );
    let inner = chrome::render_field(
        frame,
        inner,
        "✎",
        &form.values[form.field],
        LABELS[form.field],
        true,
        &app.theme,
    );
    let inner = crate::ui::input::render_path_rows(frame, app, inner, &form.paths);
    let dim = Style::default().fg(app.theme.fg_dim);
    let mut lines: Vec<Line<'_>> = LABELS
        .iter()
        .enumerate()
        .map(|(index, label)| {
            Line::styled(
                format!(
                    "{} {label}: {}",
                    if index == form.field { "▸" } else { " " },
                    form.values[index].replace('\n', " ")
                ),
                if index == form.field {
                    Style::default().fg(app.theme.accent)
                } else {
                    dim
                },
            )
        })
        .collect();
    lines.push(Line::styled(
        &form.error,
        Style::default().fg(app.theme.accent),
    ));
    frame.render_widget(Paragraph::new(lines), inner);
}

fn render_logs(frame: &mut Frame, app: &AppView, area: Rect, logs: &str) {
    let name = app
        .jobs_popup
        .jobs
        .get(app.jobs_popup.selected)
        .map_or("Job", |job| job.spec.name.as_str());
    let inner = chrome::render_popup(
        frame,
        area,
        &PopupFrame {
            title: &format!("{name} logs"),
            count: "",
            hints: &[hint(keys::MOVE, "scroll"), hint(keys::ESC, "back")],
            tone: chrome::Tone::Normal,
            focused: true,
        },
        app,
    );
    let max = logs
        .lines()
        .count()
        .saturating_sub(usize::from(inner.height));
    let scroll = app
        .jobs_popup
        .scroll
        .min(u16::try_from(max).unwrap_or(u16::MAX));
    frame.render_widget(Paragraph::new(logs).scroll((scroll, 0)), inner);
}

fn run_details(job: &Job, run: &JobRun) -> String {
    let location = if job.spec.kind == "research" {
        "research"
    } else {
        run.branch.as_deref().unwrap_or("non-git copy")
    };
    let judgement = (job.spec.kind == "agent")
        .then(|| {
            run.summary
                .lines()
                .rev()
                .find(|line| line.starts_with("[judge] "))
        })
        .flatten();
    if let Some(judgement) = judgement {
        format!("{location}\n{judgement}\n{}", run.summary)
    } else {
        format!("{location}\n{}", run.summary)
    }
}

pub fn handle_key(app: &mut AppView, key: KeyEvent) -> Result<()> {
    if app.jobs_popup.form.is_some() {
        return form_key(app, key);
    }
    if app.jobs_popup.logs.is_some() {
        logs_key(app, key);
        return Ok(());
    }
    let job = app.jobs_popup.jobs.get(app.jobs_popup.selected).cloned();
    if app.jobs_popup.confirm_delete {
        match super::classify_confirm_delete_key(key) {
            Some(super::ConfirmDeleteAction::Yes) => {
                if let Some(job) = job {
                    app.core.execute(AppCommand::DeleteJob { id: job.id })?;
                    refresh(app)?;
                }
                app.jobs_popup.confirm_delete = false;
            }
            Some(super::ConfirmDeleteAction::No) => app.jobs_popup.confirm_delete = false,
            None => {}
        }
        return Ok(());
    }
    match key.code {
        KeyCode::Esc => app.popup = Popup::None,
        KeyCode::Up | KeyCode::Char('k') => {
            app.jobs_popup.selected =
                clamp_cursor(app.jobs_popup.selected, app.jobs_popup.jobs.len(), -1);
        }
        KeyCode::Down | KeyCode::Char('j') => {
            app.jobs_popup.selected =
                clamp_cursor(app.jobs_popup.selected, app.jobs_popup.jobs.len(), 1);
        }
        KeyCode::PageUp | KeyCode::PageDown | KeyCode::Home | KeyCode::End => {
            if let Some(action) = super::classify_browse_key(key, false, false) {
                super::apply_page(
                    |delta| {
                        app.jobs_popup.selected =
                            clamp_cursor(app.jobs_popup.selected, app.jobs_popup.jobs.len(), delta);
                    },
                    action,
                    10,
                );
            }
        }
        KeyCode::Char('n') => return open(app, true),
        KeyCode::Char('d') if key.modifiers.contains(KeyModifiers::CONTROL) => {
            if job.is_some_and(|job| job.device_id == app.db.device_id().unwrap_or_default()) {
                app.jobs_popup.confirm_delete = true;
            }
        }
        KeyCode::Char(' ' | 'w' | 'r') => {
            if let Some(job) = job
                && job.device_id == app.db.device_id().unwrap_or_default()
            {
                let cmd = match key.code {
                    KeyCode::Char(' ') => AppCommand::SetJobEnabled {
                        id: job.id,
                        on: job.enabled != 1,
                    },
                    KeyCode::Char('w') => AppCommand::ToggleResearchRepeat { id: job.id },
                    _ => AppCommand::RunJobNow { id: job.id },
                };
                app.core.execute(cmd)?;
                refresh(app)?;
            }
        }
        KeyCode::Enter => {
            if let Some(job) = job
                && let Some(run) = app.jobs_popup.runs.iter().find(|run| run.job_id == job.id)
            {
                app.jobs_popup.logs = Some(
                    app.db
                        .load_messages(&run.id)?
                        .iter()
                        .map(|message| format!("{}\n{}", message.role, message.content))
                        .collect::<Vec<_>>()
                        .join("\n\n"),
                );
                app.jobs_popup.scroll = 0;
            }
        }
        _ => {}
    }
    Ok(())
}

fn logs_key(app: &mut AppView, key: KeyEvent) {
    let height = app
        .popup_hit
        .get()
        .map_or(1, |hit| hit.rect.height.saturating_sub(2));
    let lines = app
        .jobs_popup
        .logs
        .as_ref()
        .map_or(0, |logs| logs.lines().count());
    let max = u16::try_from(lines.saturating_sub(usize::from(height))).unwrap_or(u16::MAX);
    let scroll = app.jobs_popup.scroll.min(max);
    match key.code {
        KeyCode::Esc => app.jobs_popup.logs = None,
        KeyCode::Up | KeyCode::Char('k') => app.jobs_popup.scroll = scroll.saturating_sub(1),
        KeyCode::Down | KeyCode::Char('j') => {
            app.jobs_popup.scroll = scroll.saturating_add(1).min(max);
        }
        KeyCode::PageUp => app.jobs_popup.scroll = scroll.saturating_sub(10),
        KeyCode::PageDown => app.jobs_popup.scroll = scroll.saturating_add(10).min(max),
        KeyCode::Home => app.jobs_popup.scroll = 0,
        KeyCode::End => app.jobs_popup.scroll = max,
        _ => {}
    }
}

pub(crate) fn paste_form(app: &mut AppView, text: &str) {
    if let Some(form) = &mut app.jobs_popup.form {
        form.values[form.field].push_str(text);
        form.refresh_paths();
    }
}

fn form_key(app: &mut AppView, key: KeyEvent) -> Result<()> {
    let form = app.jobs_popup.form.as_mut().expect("job form");
    match form.paths.key(key) {
        Action::Insert(path) => {
            form.values[ROOT] = path;
            form.refresh_paths();
            return Ok(());
        }
        Action::Handled => return Ok(()),
        Action::None => {}
    }
    let save = key.code == KeyCode::Char('s') && key.modifiers.contains(KeyModifiers::CONTROL)
        || key.code == KeyCode::Enter && form.field == LABELS.len() - 1;
    if save {
        let result = form
            .spec()
            .and_then(|spec| app.core.execute(AppCommand::CreateJob { spec }));
        if let Err(error) = result {
            app.jobs_popup.form.as_mut().expect("job form").error = error.to_string();
        } else {
            open(app, false)?;
        }
        return Ok(());
    }
    match key.code {
        KeyCode::Esc => {
            app.jobs_popup.form = None;
            return Ok(());
        }
        KeyCode::Tab | KeyCode::Down | KeyCode::Enter => {
            form.field = (form.field + 1) % LABELS.len();
        }
        KeyCode::BackTab | KeyCode::Up => {
            form.field = (form.field + LABELS.len() - 1) % LABELS.len();
        }
        KeyCode::Backspace => {
            form.values[form.field].pop();
        }
        KeyCode::Char(ch) if !key.modifiers.contains(KeyModifiers::CONTROL) => {
            form.values[form.field].push(ch);
        }
        _ => {}
    }
    form.refresh_paths();
    Ok(())
}

#[cfg(test)]
#[path = "research_jobs_tests.rs"]
mod research_jobs_tests;

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn job_new_defaults_to_agent_workspace_and_keeps_invalid_form_open() {
        use dugix_core::app::{App, WorkMode};
        use dugix_core::db::Db;
        use dugix_core::space::Space;

        let dir = std::env::temp_dir().join(format!("dugix-job-form-{}", uuid::Uuid::new_v4()));
        let root = dir.join("workspace");
        let data = dir.join("data");
        std::fs::create_dir_all(&root).unwrap();
        std::fs::create_dir_all(data.join("spaces")).unwrap();
        let mut app = AppView::new(App::new(
            Db::open_in_memory().unwrap(),
            None,
            Space { root: data },
        ));
        app.execute(AppCommand::SetWorkMode {
            mode: WorkMode::Agent,
            root: Some(root.display().to_string()),
        })
        .unwrap();
        app.run_command("job new").unwrap();
        assert_eq!(app.popup, Popup::Jobs);
        let save = KeyEvent::new(KeyCode::Char('s'), KeyModifiers::CONTROL);
        handle_key(&mut app, save).unwrap();
        let form = app.jobs_popup.form.as_mut().unwrap();
        assert!(form.error.contains("name"));
        assert_eq!(
            std::path::Path::new(&form.values[2]),
            root.canonicalize().unwrap()
        );
        form.values[0] = "fix tests".into();
        form.values[1] = "fix the test suite".into();
        form.values[9] = "0".into();
        handle_key(&mut app, save).unwrap();
        assert!(app.jobs_popup.form.as_ref().unwrap().error.contains("cost"));
        assert!(app.db.list_jobs().unwrap().is_empty());
        app.jobs_popup.form.as_mut().unwrap().values[9] = "1".into();
        handle_key(&mut app, save).unwrap();
        assert!(app.jobs_popup.form.is_none());
        assert_eq!(app.jobs_popup.jobs.len(), 1);
        assert_eq!(app.jobs_popup.jobs[0].spec.prompt, "fix the test suite");
        drop(app);
        std::fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn form_validates_required_fields_trigger_and_budgets() {
        let mut form = JobForm::new("/workspace".into());
        assert!(form.spec().unwrap_err().to_string().contains("name"));
        form.values[0] = "fix tests".into();
        assert!(form.spec().unwrap_err().to_string().contains("prompt"));
        form.values[1] = "fix the failing tests".into();
        assert!(form.spec().is_ok());
        form.values[4] = "once".into();
        assert!(form.spec().is_err());
        form.values[6] = "2026-01-01T18:00:00Z".into();
        assert!(form.spec().is_ok());
        form.values[9] = "NaN".into();
        assert!(form.spec().is_err());
    }
}
