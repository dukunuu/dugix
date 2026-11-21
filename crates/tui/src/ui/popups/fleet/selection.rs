//! A drag uses the visible terminal cells from the last painted frame.

use std::{ops::RangeInclusive, sync::Arc};

use dugix_core::fleet::{Cell, Screen};
use ratatui::layout::{Position, Rect};

/// A terminal position in reading order, unlike `Position` (x, y).
pub(super) type CellRange = RangeInclusive<(u16, u16)>;

/// Only the visible rows, not the PTY's scrollback or alternate buffer.
pub(super) struct Viewport {
    rows: Vec<Vec<Option<Cell>>>,
    wraps: Vec<bool>,
    pub(super) cursor: Option<Position>,
}

impl Viewport {
    pub(super) fn capture(screen: &Screen, area: Rect) -> Self {
        let (row, col) = screen.cursor_position();
        let cursor = (!screen.hide_cursor() && row < area.height && col < area.width)
            .then(|| Position::new(area.x + col, area.y + row));
        Self {
            rows: (0..area.height)
                .map(|row| {
                    (0..area.width)
                        .map(|col| screen.cell(row, col).cloned())
                        .collect()
                })
                .collect(),
            wraps: (0..area.height)
                .map(|row| screen.row_wrapped(row))
                .collect(),
            cursor,
        }
    }

    pub(super) fn cell(&self, row: u16, col: u16) -> Option<&Cell> {
        self.rows[usize::from(row)][usize::from(col)].as_ref()
    }
}

pub(super) struct Selection {
    pub(super) id: u64,
    pub(super) area: Rect,
    pub(super) screen: Arc<Viewport>,
    start: Position,
    end: Position,
    pub(super) dragged: bool,
}

impl Selection {
    pub(super) fn new(id: u64, area: Rect, screen: Arc<Viewport>, at: Position) -> Self {
        Self {
            id,
            area,
            screen,
            start: at,
            end: at,
            dragged: false,
        }
    }

    pub(super) fn extend(&mut self, at: Position) {
        self.dragged |= self.start != at;
        self.end = Position::new(
            at.x.clamp(self.area.x, self.area.right() - 1),
            at.y.clamp(self.area.y, self.area.bottom() - 1),
        );
    }

    pub(super) fn cells(&self) -> CellRange {
        let leading_cell = |at: Position| {
            let (row, col) = (at.y - self.area.y, at.x - self.area.x);
            let continuation = self
                .screen
                .cell(row, col)
                .is_some_and(Cell::is_wide_continuation);
            (row, col.saturating_sub(u16::from(continuation)))
        };
        let (start, end) = (leading_cell(self.start), leading_cell(self.end));
        start.min(end)..=start.max(end)
    }

    pub(super) fn text(&self) -> String {
        let cells = self.cells();
        let &(start_row, start_col) = cells.start();
        let &(end_row, end_col) = cells.end();
        let mut text = String::new();
        for row in start_row..=end_row {
            let first = if row == start_row { start_col } else { 0 };
            let last = if row == end_row {
                end_col
            } else {
                self.area.width - 1
            };
            let mut blanks = 0;
            for col in first..=last {
                match self.screen.cell(row, col) {
                    Some(cell) if cell.is_wide_continuation() => {}
                    Some(cell) if cell.has_contents() => {
                        text.extend(std::iter::repeat_n(' ', blanks));
                        blanks = 0;
                        text.push_str(cell.contents());
                    }
                    _ => blanks += 1,
                }
            }
            // Omit unpainted trailing cells and rejoin physical rows from a soft wrap.
            if row != end_row && !self.screen.wraps[usize::from(row)] {
                text.push('\n');
            }
        }
        text
    }
}
