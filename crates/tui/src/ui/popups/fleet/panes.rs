//! Agents' terminals drawn side by side: the live preview beside the board,
//! the grid of every agent at once, and the wheel scrolling them all.

use std::sync::Arc;

use crossterm::event::{KeyCode, KeyEvent, MouseButton, MouseEvent, MouseEventKind};
use dugix_core::fleet::{AgentInfo, MouseProtocolEncoding, MouseProtocolMode, Screen};
use ratatui::Frame;
use ratatui::layout::{Position, Rect};
use ratatui::style::{Modifier, Style};
use ratatui::text::{Line, Span};
use ratatui::widgets::{Block, BorderType, Borders};

use crate::app_view::AppView;
use crate::ui::style::SEP;

use super::{
    chrome, draw_pane_screen, mark,
    selection::{Selection, Viewport},
};

pub(super) struct PaintedPane {
    pub(super) id: u64,
    pub(super) frame: Rect,
    pub(super) area: Rect,
    pub(super) screen: Arc<Viewport>,
}

/// Rows one wheel notch scrolls an agent's terminal.
const WHEEL_STEP: isize = 3;
/// Narrowest and shortest a grid tile gets before the grid pages instead.
const TILE_MIN: (u16, u16) = (36, 8);

/// How a pane takes part: looked at, picked, or typed into.
#[derive(Clone, Copy, PartialEq, Eq)]
pub enum Focus {
    None,
    Selected,
    Typing,
}

/// Rows the agent's terminal is scrolled back; 0 follows its output.
#[must_use]
pub fn scrolled(app: &AppView, id: u64) -> usize {
    app.fleet
        .with_screen(id, Screen::scrollback)
        .unwrap_or_default()
}

/// Scroll the agent's terminal by `delta` rows (back is positive); the
/// terminal clamps to the scrollback it has.
pub fn scroll_by(app: &AppView, id: u64, delta: isize) {
    let rows = scrolled(app, id).saturating_add_signed(delta);
    app.fleet.scroll(id, rows);
}

/// The grid's columns for `count` agents in `area`: as square as the tiles
/// allow, never narrower than [`TILE_MIN`].
#[must_use]
pub fn grid_cols(count: usize, area: Rect) -> usize {
    let want = match count {
        0 | 1 => 1,
        2..=4 => 2,
        5 | 6 => 3,
        _ => 4,
    };
    let fit = usize::from((area.width / TILE_MIN.0).max(1));
    want.min(fit)
}

/// The tiles for `count` agents with `selected` among them: its page of the
/// grid, as (index, rect) pairs.
#[must_use]
pub fn grid(count: usize, selected: usize, area: Rect) -> Vec<(usize, Rect)> {
    if count == 0 || area.width == 0 || area.height == 0 {
        return Vec::new();
    }
    let cols = grid_cols(count, area);
    let fit_rows = usize::from((area.height / TILE_MIN.1).max(1));
    let rows = count.div_ceil(cols).min(fit_rows);
    let page = cols * rows;
    let first = selected.min(count - 1) / page * page;
    let shown = (count - first).min(page);
    let used_rows = shown.div_ceil(cols);
    let cell = |total: u16, parts: usize, at: usize| -> (u16, u16) {
        let parts = u16::try_from(parts).unwrap_or(1).max(1);
        let at = u16::try_from(at).unwrap_or(0);
        let start = total * at / parts;
        let end = total * (at + 1) / parts;
        (start, end - start)
    };
    (0..shown)
        .map(|n| {
            let row = n / cols;
            // The last row's tiles share its width.
            let in_row = if row + 1 == used_rows {
                shown - row * cols
            } else {
                cols
            };
            let (x, width) = cell(area.width, in_row, n % cols);
            let (y, height) = cell(area.height, used_rows, row);
            (
                first + n,
                Rect {
                    x: area.x + x,
                    y: area.y + y,
                    width,
                    height,
                },
            )
        })
        .collect()
}

/// The agent's terminal in a titled frame, fitted to `area`: its name, role
/// and state on top, its branch and work below. Returns the cursor position
/// when it is being typed into.
pub fn render_pane(
    f: &mut Frame,
    app: &AppView,
    area: Rect,
    agent: &AgentInfo,
    focus: Focus,
) -> Option<Position> {
    let theme = &app.theme;
    let (glyph, color) = mark(agent.state, theme);
    let back = scrolled(app, agent.id);
    let border = match focus {
        Focus::Typing => theme.accent,
        Focus::Selected => theme.accent2,
        Focus::None => theme.border_dim,
    };
    let mut top = vec![
        Span::raw(" "),
        Span::styled(format!("{glyph} "), Style::default().fg(color)),
        Span::styled(
            agent.name(),
            Style::default()
                .fg(theme.accent2)
                .add_modifier(Modifier::BOLD),
        ),
    ];
    if let Some(role) = &agent.role {
        top.push(Span::styled(
            format!(" {role}"),
            Style::default().fg(theme.accent),
        ));
    }
    let used: usize = top
        .iter()
        .map(|span| crate::ui::style::width(&span.content))
        .sum();
    let room = usize::from(area.width).saturating_sub(used + 6);
    top.push(Span::styled(
        format!(
            "{SEP}{} ",
            chrome::truncate(
                &format!("{}{SEP}{}", agent.state.label(), agent.title),
                room
            )
        ),
        Style::default().fg(theme.fg_dim),
    ));
    let mut bottom = Vec::new();
    if back > 0 {
        bottom.push(format!("↑ {back} rows back · wheel down to follow"));
    } else {
        if let Some(branch) = &agent.branch {
            bottom.push(branch.clone());
        }
        if let Some(changes) = agent.changes {
            bottom.push(changes.label());
        }
        if let Some(check) = &agent.check {
            bottom.push(check.label());
        }
        if focus == Focus::Typing {
            bottom.push("^] stop typing".into());
        }
    }
    let mut block = Block::default()
        .borders(Borders::ALL)
        .border_type(BorderType::Rounded)
        .border_style(Style::default().fg(border))
        .title(Line::from(top));
    if !bottom.is_empty() {
        let text = chrome::truncate(&bottom.join(SEP), usize::from(area.width.saturating_sub(4)));
        block = block.title_bottom(Line::from(Span::styled(
            format!(" {text} "),
            Style::default().fg(if back > 0 {
                theme.warning
            } else {
                theme.fg_dim
            }),
        )));
    }
    let inner = block.inner(area);
    f.render_widget(ratatui::widgets::Clear, area);
    f.render_widget(block, area);
    let cursor = draw_pane_screen(f, app, agent.id, area, inner);
    cursor.filter(|_| focus == Focus::Typing && back == 0 && agent.state.live())
}

/// The agent whose pane is under the mouse.
fn pane_at(app: &AppView, m: MouseEvent) -> Option<u64> {
    let at = Position::new(m.column, m.row);
    app.fleet_view
        .panes
        .borrow()
        .iter()
        .find(|pane| pane.frame.contains(at))
        .map(|pane| pane.id)
}

/// Where agent `id`'s screen was drawn last frame.
fn screen_area(app: &AppView, id: u64) -> Option<Rect> {
    app.fleet_view
        .panes
        .borrow()
        .iter()
        .find(|pane| pane.id == id)
        .map(|pane| pane.area)
}

/// What a terminal sends a program for one wheel notch at `cell` (1-based,
/// on its screen), as a real terminal would: a wheel report when it asked
/// for the mouse — full-screen CLIs scroll their own view on it — an arrow
/// when it drew on the alternate screen, which keeps no scrollback, and
/// nothing when the terminal's own scrollback should move instead.
#[must_use]
pub fn wheel_bytes(screen: &Screen, up: bool, cell: (u16, u16)) -> Option<Vec<u8>> {
    if screen.mouse_protocol_mode() != MouseProtocolMode::None {
        let button: u16 = if up { 64 } else { 65 };
        let (col, row) = cell;
        return Some(match screen.mouse_protocol_encoding() {
            MouseProtocolEncoding::Sgr => format!("\x1b[<{button};{col};{row}M").into_bytes(),
            MouseProtocolEncoding::Utf8 => {
                let mut bytes = b"\x1b[M".to_vec();
                for value in [button, col, row] {
                    let c = char::from_u32(u32::from(value) + 32).unwrap_or(' ');
                    bytes.extend(c.to_string().into_bytes());
                }
                bytes
            }
            MouseProtocolEncoding::Default => {
                let byte = |value: u16| u8::try_from(value + 32).unwrap_or(u8::MAX);
                vec![0x1b, b'[', b'M', byte(button), byte(col), byte(row)]
            }
        });
    }
    if screen.alternate_screen() {
        let letter = if up { 'A' } else { 'B' };
        let arrow = if screen.application_cursor() {
            format!("\x1bO{letter}")
        } else {
            format!("\x1b[{letter}")
        };
        return Some(arrow.into_bytes());
    }
    None
}

/// One wheel notch over agent `id`: to the program when it handles scrolling
/// itself, else through the terminal's scrollback.
fn wheel(app: &mut AppView, id: u64, up: bool, m: MouseEvent) {
    let live = app.fleet.info(id).is_some_and(|agent| agent.state.live());
    let cell = screen_area(app, id).map_or((1, 1), |area| {
        (
            m.column
                .saturating_sub(area.x)
                .min(area.width.saturating_sub(1))
                + 1,
            m.row
                .saturating_sub(area.y)
                .min(area.height.saturating_sub(1))
                + 1,
        )
    });
    let bytes = app
        .fleet
        .with_screen(id, |screen| wheel_bytes(screen, up, cell))
        .flatten()
        .filter(|_| live && scrolled(app, id) == 0);
    match bytes {
        Some(bytes) => {
            if let Err(error) = app.fleet.write(id, &bytes) {
                app.push_status(format!("fleet: {error:#}"));
            }
        }
        None => scroll_by(app, id, if up { WHEEL_STEP } else { -WHEEL_STEP }),
    }
}

/// A click picks a tile, then a click on the picked tile types into it.
fn click(app: &mut AppView, id: u64) {
    let view = &app.fleet_view;
    if view.attached == Some(id) {
        return;
    }
    let rows = super::rows(app);
    if let Some(index) = rows.iter().position(|agent| agent.id == id) {
        let picked = index == view.selected.min(rows.len().saturating_sub(1));
        let typing = view.attached.is_some();
        app.fleet_view.selected = index;
        if picked || typing {
            super::attach(app, id);
        }
    }
}

/// The wheel scrolls the terminal under it. A left drag copies text on release.
/// `false` leaves the event to the list.
pub fn mouse(app: &mut AppView, m: MouseEvent) -> bool {
    let attached = app.fleet_view.attached;
    let over = pane_at(app, m);
    let at = Position::new(m.column, m.row);
    let view = &mut app.fleet_view;
    match m.kind {
        MouseEventKind::ScrollUp | MouseEventKind::ScrollDown => {
            if view.selection.is_some() {
                return true;
            }
            view.copy_feedback.clear();
            let Some(id) = over.or(attached) else {
                return false;
            };
            wheel(app, id, m.kind == MouseEventKind::ScrollUp, m);
            true
        }
        MouseEventKind::Down(MouseButton::Left) => {
            view.selection = None;
            view.copy_feedback.clear();
            let Some(id) = over else {
                return attached.is_some();
            };
            view.selection = view
                .panes
                .borrow()
                .iter()
                .find(|pane| pane.id == id && pane.area.contains(at))
                .map(|pane| Selection::new(id, pane.area, Arc::clone(&pane.screen), at));
            if view.selection.is_none() {
                click(app, id);
            }
            true
        }
        MouseEventKind::Drag(MouseButton::Left) => {
            if let Some(selection) = &mut view.selection {
                selection.extend(at);
                return true;
            }
            attached.is_some() || over.is_some()
        }
        MouseEventKind::Up(MouseButton::Left) => {
            let Some(mut selection) = view.selection.take() else {
                return attached.is_some() || over.is_some();
            };
            if screen_area(app, selection.id) != Some(selection.area) {
                return true;
            }
            selection.extend(at);
            if selection.dragged {
                app.fleet_view.copy_feedback =
                    crate::composer::copy_to_clipboard(&mut app.clipboard, &selection.text());
            } else if selection.area.contains(at) {
                click(app, selection.id);
            }
            true
        }
        _ => attached.is_some() || over.is_some(),
    }
}

/// Grid navigation: the arrows move across and down the tiles.
pub fn grid_move(app: &mut AppView, key: KeyEvent, count: usize) -> bool {
    let cols = app.fleet_view.grid_cols.get().max(1);
    let last = count.saturating_sub(1);
    let at = app.fleet_view.selected.min(last);
    app.fleet_view.selected = match key.code {
        KeyCode::Left | KeyCode::Char('h') => at.saturating_sub(1),
        KeyCode::Right | KeyCode::Char('l') => (at + 1).min(last),
        KeyCode::Up | KeyCode::Char('k') => at.saturating_sub(cols),
        KeyCode::Down | KeyCode::Char('j') => (at + cols).min(last),
        _ => return false,
    };
    true
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_grid_fills_the_area_and_pages_past_what_fits() {
        let area = Rect::new(0, 0, 160, 48);
        let one = grid(1, 0, area);
        assert_eq!(one, [(0, area)]);
        let three = grid(3, 0, area);
        assert_eq!(three.len(), 3);
        assert_eq!(three[0].1, Rect::new(0, 0, 80, 24));
        assert_eq!(three[2].1, Rect::new(0, 24, 160, 24), "the last row spans");
        assert_eq!(grid(8, 0, area).len(), 8);
        assert_eq!(grid_cols(8, area), 4);
        // Too small for every tile: a page of them, the selected one's.
        let small = Rect::new(0, 0, 80, 16);
        let page = grid(8, 5, small);
        assert_eq!(
            page.iter().map(|(n, _)| *n).collect::<Vec<_>>(),
            [4, 5, 6, 7]
        );
        assert!(grid(0, 0, area).is_empty());
    }
}
