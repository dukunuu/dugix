//! Merge refusals need acknowledgement, not an expiring status line.

use std::cell::Cell;

use crossterm::event::{KeyCode, KeyEvent};
use ratatui::Frame;
use ratatui::text::Line;
use ratatui::widgets::Paragraph;

use crate::app_view::AppView;

use super::super::chrome::{self, PopupFrame, hint, keys};

pub(super) struct MergeError {
    message: String,
    scroll: usize,
    max_scroll: Cell<usize>,
}

impl MergeError {
    pub(super) fn new(message: String) -> Self {
        Self {
            message,
            scroll: 0,
            max_scroll: Cell::new(0),
        }
    }

    pub(super) fn render(&self, f: &mut Frame, app: &AppView) {
        const ID: &str = "fleet-merge-error";
        const SIZE: (u16, u16) = (76, 28);
        let width = usize::from(
            chrome::popup_rect(app, f.area(), ID, SIZE)
                .width
                .saturating_sub(2)
                .max(1),
        );
        let lines: Vec<_> = self
            .message
            .lines()
            .flat_map(|line| textwrap::wrap(line, width))
            .map(Line::from)
            .collect();
        let area = chrome::popup_area_fit(app, f.area(), ID, SIZE, lines.len());
        let scrollable = lines.len() > usize::from(area.height.saturating_sub(2));
        let mut hints = vec![hint(keys::ENTER, "dismiss"), hint(keys::ESC, "dismiss")];
        if scrollable {
            hints.push(hint(keys::MOVE, "scroll"));
        }
        let inner = chrome::render_popup(
            f,
            area,
            &PopupFrame {
                title: "Merge failed",
                count: "",
                hints: &hints,
                tone: chrome::Tone::Danger,
                focused: true,
            },
            app,
        );
        let height = usize::from(inner.height);
        let max = lines.len().saturating_sub(height);
        self.max_scroll.set(max);
        let visible: Vec<_> = lines
            .into_iter()
            .skip(self.scroll.min(max))
            .take(height)
            .collect();
        f.render_widget(Paragraph::new(visible), inner);
    }

    /// Return true when the user has acknowledged the error.
    pub(super) fn key(&mut self, key: KeyEvent) -> bool {
        let max = self.max_scroll.get();
        match key.code {
            KeyCode::Enter | KeyCode::Esc => return true,
            KeyCode::Up => self.scroll = self.scroll.min(max).saturating_sub(1),
            KeyCode::Down => self.scroll = self.scroll.saturating_add(1).min(max),
            _ => {}
        }
        false
    }
}
