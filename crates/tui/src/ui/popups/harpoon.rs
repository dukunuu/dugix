//! `/harpoon` and F3: a cross-space chat switcher with in-memory slots.

use anyhow::Result;
use crossterm::event::{KeyCode, KeyEvent};
use dugix_core::app::{HarpoonAction, Popup};
use dugix_core::db::SessionShortcut;
use ratatui::Frame;
use ratatui::style::Style;
use ratatui::text::{Line, Span};
use ratatui::widgets::{ListItem, ListState};

use crate::app_view::AppView;

use super::chrome::{self, PopupFrame, hint, keys};
use super::{BrowseAction, apply_page, classify_browse_key};

#[derive(Default)]
pub(crate) struct Switcher {
    recent: Vec<SessionShortcut>,
    pins: Vec<(usize, SessionShortcut)>,
    selected: usize,
    show_pins: bool,
    pinning: bool,
}

impl Switcher {
    fn len(&self) -> usize {
        if self.show_pins {
            self.pins.len()
        } else {
            self.recent.len()
        }
    }

    fn move_by(&mut self, delta: i32) {
        self.selected = dugix_core::app::clamp_cursor(self.selected, self.len(), delta);
    }

    fn selected_chat(&self) -> Option<&SessionShortcut> {
        if self.show_pins {
            self.pins.get(self.selected).map(|(_, chat)| chat)
        } else {
            self.recent.get(self.selected)
        }
    }
}

pub fn run(app: &mut AppView, action: HarpoonAction) -> Result<()> {
    if app.incognito {
        app.push_status("Harpoon is unavailable in incognito mode");
        return Ok(());
    }
    match action {
        HarpoonAction::Open => {
            app.reload_pins();
            let mut pins = Vec::new();
            for (slot, id) in app.session_pins.iter_mut().enumerate() {
                if let Some(key) = id {
                    if let Some(chat) = app.core.db.session_shortcut(key)? {
                        pins.push((slot, chat));
                    } else {
                        *id = None;
                    }
                }
            }
            let recent = app.core.db.recent_session_shortcuts(30)?;
            let selected = usize::from(
                recent.len() > 1 && app.session.as_ref().is_some_and(|s| s.id == recent[0].id),
            );
            app.harpoon = Switcher {
                recent,
                pins,
                selected,
                ..Switcher::default()
            };
            app.popup = Popup::Harpoon;
        }
        HarpoonAction::Jump(slot) if (1..=9).contains(&slot) => {
            let index = usize::from(slot - 1);
            let target = app.session_pins[index].clone();
            if target.as_deref().is_none_or(|id| can_switch(app, id)) {
                app.open_pin(index)?;
            }
        }
        HarpoonAction::Pin(slot) if (1..=9).contains(&slot) => {
            app.pin_session(usize::from(slot - 1));
        }
        HarpoonAction::Pin(_) | HarpoonAction::Jump(_) => {
            app.push_status("Harpoon slots are numbered 1–9");
        }
    }
    Ok(())
}

pub fn handle_key(app: &mut AppView, key: KeyEvent) -> Result<()> {
    if key.modifiers.is_empty() {
        match key.code {
            KeyCode::Char(c @ '1'..='9') => {
                let slot = u8::try_from(c.to_digit(10).expect("matched ASCII digit"))
                    .expect("one digit fits in a byte");
                let action = if app.harpoon.pinning {
                    HarpoonAction::Pin(slot)
                } else {
                    HarpoonAction::Jump(slot)
                };
                app.popup = Popup::None;
                return run(app, action);
            }
            KeyCode::Char('p') => {
                if app.session.is_some() {
                    app.harpoon.pinning = !app.harpoon.pinning;
                } else {
                    app.push_status("nothing to pin yet — open a chat first");
                }
                return Ok(());
            }
            KeyCode::Tab => {
                app.harpoon.show_pins = !app.harpoon.show_pins;
                app.harpoon.selected = 0;
                app.harpoon.pinning = false;
                return Ok(());
            }
            KeyCode::F(3) => {
                app.popup = Popup::None;
                return Ok(());
            }
            KeyCode::Enter if !app.harpoon.pinning => {
                if let Some(chat) = app.harpoon.selected_chat() {
                    let id = chat.id.clone();
                    app.popup = Popup::None;
                    if can_switch(app, &id) {
                        if app.db.get_session(&id)?.is_some() {
                            app.core.switch_to_session_by_id(&id)?;
                        } else {
                            app.push_status("that chat was deleted");
                        }
                    }
                }
                return Ok(());
            }
            _ => {}
        }
    }
    match classify_browse_key(key, false, false) {
        Some(BrowseAction::Close) if app.harpoon.pinning => app.harpoon.pinning = false,
        Some(BrowseAction::Close) => app.popup = Popup::None,
        Some(BrowseAction::MoveUp) => app.harpoon.move_by(-1),
        Some(BrowseAction::MoveDown) => app.harpoon.move_by(1),
        Some(action) => apply_page(|delta| app.harpoon.move_by(delta), action, 8),
        None => {}
    }
    Ok(())
}

pub fn render(f: &mut Frame, app: &AppView) {
    let area = chrome::popup_area(app, f.area(), "harpoon", chrome::STANDARD);
    let state = &app.harpoon;
    let (title, hints) = if state.pinning {
        (
            "Pin current chat",
            vec![hint("1–9", "choose slot"), hint(keys::ESC, "cancel")],
        )
    } else {
        (
            if state.show_pins {
                "Harpoon · Pins"
            } else {
                "Harpoon · Recent chats"
            },
            vec![
                hint("Tab", if state.show_pins { "recent" } else { "pins" }),
                hint(keys::MOVE, ""),
                hint(keys::ENTER, "open"),
                hint("1–9", "jump"),
                hint("p", "pin current"),
                hint(keys::ESC, "close"),
            ],
        )
    };
    let count = if state.show_pins {
        format!("{} / 9", state.pins.len())
    } else {
        "all spaces".to_string()
    };
    let inner = chrome::render_popup(
        f,
        area,
        &PopupFrame {
            title,
            count: &count,
            hints: &hints,
            tone: chrome::Tone::Normal,
            focused: true,
        },
        app,
    );
    if inner.is_empty() {
        return;
    }
    if state.len() == 0 {
        chrome::render_empty(
            f,
            inner,
            if state.show_pins {
                "No pins. Press p, then a slot number to pin the current chat."
            } else {
                "No saved chats yet."
            },
            &app.theme,
        );
        return;
    }
    let items = rows(app, usize::from(inner.width.saturating_sub(3)));
    chrome::render_list(
        f,
        chrome::standard_list(items, &app.theme),
        &mut ListState::default().with_selected(Some(state.selected)),
        inner,
        state.len(),
        1,
        app,
    );
}

fn rows(app: &AppView, cols: usize) -> Vec<ListItem<'static>> {
    let state = &app.harpoon;
    let row = |chat: &SessionShortcut, slot: Option<usize>| {
        let space = chrome::truncate(&crate::interactive::safe(&chat.space), (cols / 3).min(20));
        let dim = Style::default().fg(app.theme.fg_dim);
        let slot = slot.map_or_else(|| "  ".into(), |slot| format!("{} ", slot + 1));
        let title = chrome::truncate(
            &crate::interactive::safe(&chat.title),
            cols.saturating_sub(crate::ui::style::width(&space) + 5),
        );
        let current = app.session.as_ref().is_some_and(|s| s.id == chat.id);
        ListItem::new(chrome::fit_line(
            Line::from(vec![
                Span::styled(slot, Style::default().fg(app.theme.accent)),
                Span::styled(space, dim),
                Span::styled(" / ", dim),
                Span::styled(
                    title,
                    Style::default().fg(if current {
                        app.theme.accent
                    } else {
                        app.theme.fg
                    }),
                ),
            ]),
            cols,
        ))
    };
    if state.show_pins {
        state
            .pins
            .iter()
            .map(|(slot, chat)| row(chat, Some(*slot)))
            .collect()
    } else {
        state
            .recent
            .iter()
            .map(|chat| {
                let slot = state
                    .pins
                    .iter()
                    .find(|(_, pinned)| pinned.id == chat.id)
                    .map(|(slot, _)| *slot);
                row(chat, slot)
            })
            .collect()
    }
}

// Never carry a draft into a different chat (especially one in another space).
fn can_switch(app: &mut AppView, id: &str) -> bool {
    if app.session.as_ref().is_some_and(|current| current.id == id)
        || app.input_text().trim().is_empty()
    {
        return true;
    }
    app.push_status("Send or clear the current draft before switching chats");
    false
}
