//! Shared pieces of the runs section of the unified `/agents` board
//! (`popups/fleet.rs`): the popup state shape, row renderer, and transcript.
//! `task` sub-agents, each with a live transcript.

use std::collections::HashMap;

use dugix_core::app::{SubagentRun, SubagentStatus};
use ratatui::style::{Modifier, Style};
use ratatui::text::{Line, Span, Text};
use ratatui::widgets::ListItem;

use crate::theme::Theme;
use crate::ui::style::{SEP, glyph};

use super::chrome;

#[derive(Default)]
pub struct TranscriptView {
    pub tools_open: bool,
    pub hide_reasoning: bool,
}

/// Whether the open conversation has sub-agents this process ran.
#[must_use]
pub fn has_live(app: &crate::app_view::AppView) -> bool {
    app.session.as_ref().is_some_and(|session| {
        app.subagent_runs
            .iter()
            .any(|run| run.session_id == session.id)
    })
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

fn cost_label(cost: Option<f64>) -> String {
    cost.map_or_else(|| "cost unknown".into(), |cost| format!("${cost:.4}"))
}

fn status_mark(run: &SubagentRun, theme: &Theme) -> (&'static str, ratatui::style::Color) {
    match run.status {
        SubagentStatus::Running => (glyph::RUNNING, theme.accent2),
        SubagentStatus::Done => (glyph::OK, theme.success),
        SubagentStatus::Failed => (glyph::FAIL, theme.error),
    }
}

/// `helper/fast · read-only · 4/20 steps · 12.3k tokens · $0.0123 · 18s`
fn stats(run: &SubagentRun) -> String {
    [
        run.model.clone(),
        if run.writable {
            "workspace"
        } else {
            "read-only"
        }
        .to_string(),
        format!("{}/{} steps", run.steps, run.max_steps),
        tokens_label(run.tokens),
        cost_label(run.cost),
        format!("{:.0}s", run.secs),
    ]
    .join(SEP)
}

pub(crate) fn list_rows(
    runs: &[SubagentRun],
    theme: &Theme,
    width: usize,
) -> Vec<ListItem<'static>> {
    let dim = Style::default().fg(theme.fg_dim);
    runs.iter()
        .map(|run| {
            let (mark, color) = status_mark(run, theme);
            ListItem::new(Text::from(vec![
                Line::from(vec![
                    Span::styled(format!("{mark} "), Style::default().fg(color)),
                    Span::styled(format!("#{} ", run.number), dim),
                    Span::styled(
                        chrome::truncate(run.title(), width.saturating_sub(8)),
                        Style::default().fg(theme.fg).add_modifier(Modifier::BOLD),
                    ),
                ]),
                Line::from(Span::styled(
                    format!(
                        "  {}",
                        chrome::truncate(&stats(run), width.saturating_sub(2))
                    ),
                    dim,
                )),
            ]))
        })
        .collect()
}

/// The whole transcript of one run, wrapped to `width`.
pub fn transcript(
    run: &SubagentRun,
    view: &TranscriptView,
    settings: &dugix_core::app::Settings,
    files_dir: &std::path::Path,
    width: usize,
    theme: &Theme,
) -> Vec<Line<'static>> {
    let dim = Style::default().fg(theme.fg_dim);
    let settings = dugix_core::app::Settings {
        show_reasoning: !view.hide_reasoning,
        ..settings.clone()
    };
    let mut out = vec![crate::ui::style::section(theme, "task", width)];
    out.extend(crate::ui::cards::tool_markdown(&run.prompt, width, theme));
    out.push(Line::default());
    let mut image_at_line = Vec::new();
    let mut image_cache = HashMap::new();
    for row in &run.rows {
        match row.role.as_str() {
            "tool_call" => crate::ui::cards::push_tool_call_with_rows(
                &mut out,
                &row.content,
                view.tools_open,
                &settings,
                width,
                theme,
                crate::ui::cards::CardEnv {
                    files_dir,
                    studio_linked: false,
                    image_at_line: &mut image_at_line,
                    image_cache: &mut image_cache,
                },
                None,
            ),
            "assistant" => {
                crate::ui::cards::push_round_preamble(
                    &mut out,
                    &[row.reasoning.clone().unwrap_or_default()],
                    "",
                    &settings,
                    width,
                    theme,
                );
                out.push(Line::from(Span::styled(
                    format!("{} answer", glyph::ASSISTANT),
                    Style::default()
                        .fg(theme.accent2)
                        .add_modifier(Modifier::BOLD),
                )));
                out.extend(crate::ui::cards::tool_markdown(&row.content, width, theme));
                out.push(Line::default());
            }
            _ => {
                out.push(Line::from(Span::styled(
                    format!("{} {}", glyph::FAIL, row.content),
                    Style::default().fg(theme.error),
                )));
                out.push(Line::default());
            }
        }
    }
    if run.status == SubagentStatus::Running {
        crate::ui::cards::push_round_preamble(
            &mut out,
            std::slice::from_ref(&run.live_reasoning),
            "",
            &settings,
            width,
            theme,
        );
        if !run.live_content.trim().is_empty() {
            out.extend(crate::ui::cards::tool_markdown(
                &run.live_content,
                width,
                theme,
            ));
        }
        out.push(Line::from(Span::styled(
            format!(
                "{} working{SEP}step {}/{}",
                glyph::RUNNING,
                (run.steps + 1).min(run.max_steps.max(1)),
                run.max_steps
            ),
            Style::default().fg(theme.accent2),
        )));
    }
    if let Some(review) = &run.review {
        out.push(crate::ui::style::section(theme, "review", width));
        let (head, diff) = review.split_once('\n').unwrap_or((review, ""));
        out.extend(crate::ui::diff::escaped_rows(head, width, dim, dim));
        if !diff.trim().is_empty() {
            out.extend(crate::ui::diff::expanded(diff, width, theme));
        }
    }
    out.push(Line::from(Span::styled(stats(run), dim)));
    out
}
