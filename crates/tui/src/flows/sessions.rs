use anyhow::Result;

use dugix_core::app::{Popup, SessionMode};

use crate::app_view::AppView;

impl AppView {
    pub fn open_session_picker(&mut self) -> Result<()> {
        self.core.caches.sessions = self.core.db.list_sessions(&self.core.active_space.id)?;
        if self.core.caches.sessions.is_empty() {
            self.push_status("no sessions yet — send a message to start one".to_string());
            return Ok(());
        }
        self.session_selected = 0;
        self.session_filter.clear();
        self.session_mode = SessionMode::Browse;
        self.popup = Popup::Session;
        Ok(())
    }

    pub fn filtered_sessions(&self) -> Vec<&dugix_core::db::Session> {
        let needle = self.session_filter.trim();
        if needle.is_empty() {
            return self.core.caches.sessions.iter().collect();
        }
        dugix_core::app::fuzzy_filter_sorted(&self.core.caches.sessions, |s| {
            dugix_core::app::session_score(s, needle)
        })
    }

    pub fn selected_session(&self) -> Option<dugix_core::db::Session> {
        self.filtered_sessions()
            .get(self.session_selected)
            .map(|s| (*s).clone())
    }

    pub fn move_session_selection(&mut self, delta: i32) {
        self.session_selected = dugix_core::app::clamp_cursor(
            self.session_selected,
            self.filtered_sessions().len(),
            delta,
        );
    }

    pub fn session_filter_push(&mut self, c: char) {
        self.session_filter.insert_char(c);
        self.session_selected = 0;
    }

    pub fn session_filter_pop(&mut self) {
        self.session_filter.backspace();
        self.session_selected = 0;
    }

    pub fn start_rename(&mut self) {
        if let Some(s) = self.selected_session() {
            self.session_edit = s.title;
            self.session_mode = SessionMode::Rename;
        }
    }

    pub fn confirm_rename(&mut self) -> Result<()> {
        let title = self.session_edit.trim().to_string();
        if let (false, Some(s)) = (title.is_empty(), self.selected_session()) {
            self.core.db.set_session_title(&s.id, &title, None)?;
            if let Some(cached) = self.core.caches.sessions.iter_mut().find(|c| c.id == s.id) {
                cached.title.clone_from(&title);
            }
            if let Some(cur) = self.core.session.as_mut().filter(|c| c.id == s.id) {
                cur.title = title;
            }
        }
        self.session_mode = SessionMode::Browse;
        Ok(())
    }

    pub fn confirm_delete(&mut self) -> Result<()> {
        if let Some(s) = self.selected_session() {
            self.core.db.delete_session(&s.id)?;
            self.core.discard_chat_task(&s.id);
            self.core.unread.remove(&s.id);
            self.core.notifications.retain(|n| n.session_id != s.id);
            self.core.caches.sessions.retain(|c| c.id != s.id);
            if self.core.session.as_ref().is_some_and(|c| c.id == s.id) {
                self.core.session = None;
                self.core.messages.clear();
                self.core.meter.total = None;
                self.push_viewport_reset();
                self.core.cleanup_incognito_images();
            }
            self.push_status(format!("deleted: {}", s.title));
        }
        self.session_mode = SessionMode::Browse;
        let len = self.filtered_sessions().len();
        self.session_selected = self.session_selected.min(len.saturating_sub(1));
        if self.core.caches.sessions.is_empty() {
            self.popup = Popup::None;
        }
        Ok(())
    }

    pub fn confirm_session(&mut self) -> Result<()> {
        if let Some(s) = self.selected_session() {
            self.remember_pin(&s.id);
            self.core.switch_to_session_by_id(&s.id)?;
        }
        self.popup = Popup::None;
        Ok(())
    }

    /// Pin the current chat; on an occupied slot, re-pin.
    pub fn pin_session(&mut self, slot: usize) {
        let Some(session) = self.core.session.as_ref().map(|s| s.id.clone()) else {
            self.push_status("nothing to pin yet — open a chat first".to_string());
            return;
        };
        self.reload_pins();
        for pin in &mut self.session_pins {
            if pin.as_deref() == Some(session.as_str()) {
                *pin = None;
            }
        }
        self.session_pins[slot] = Some(session);
        self.save_pins();
        self.push_status(format!("pinned to Harpoon slot {}", slot + 1));
    }

    /// Pins live in the database so the browser and the terminal share them.
    pub(crate) fn reload_pins(&mut self) {
        self.session_pins = dugix_core::harpoon::load(&self.core.db);
    }

    pub(crate) fn save_pins(&mut self) {
        if let Err(error) = dugix_core::harpoon::save(&self.core.db, &self.session_pins) {
            self.push_status(format!("saving harpoon pins failed: {error}"));
        }
    }

    /// Open the chat pinned to this slot, or tell the user the slot is free.
    pub fn open_pin(&mut self, slot: usize) -> Result<()> {
        self.reload_pins();
        let Some(id) = self.session_pins[slot].clone() else {
            self.push_status(format!("Harpoon slot {} is empty", slot + 1));
            return Ok(());
        };
        if self.core.db.get_session(&id)?.is_none() {
            self.session_pins[slot] = None;
            self.save_pins();
            self.push_status("that pinned chat was deleted".to_string());
            return Ok(());
        }
        self.core.switch_to_session_by_id(&id)?;
        Ok(())
    }

    fn remember_pin(&mut self, id: &str) {
        if let Some(slot) = self
            .session_pins
            .iter()
            .position(|pin| pin.as_deref() == Some(id))
            && slot != 0
        {
            self.session_pins.swap(0, slot);
            self.save_pins();
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use dugix_core::app::App;
    use dugix_core::db::{Db, Message};
    use dugix_core::space::Space;

    fn test_space() -> Space {
        Space {
            root: std::env::temp_dir().join(format!("dugix-flow-test-{}", uuid::Uuid::new_v4())),
        }
    }

    fn test_app() -> AppView {
        AppView::new(App::new(
            Db::open_in_memory().unwrap(),
            Some("sk-or-test-key"),
            test_space(),
        ))
    }

    #[tokio::test]
    async fn deleting_the_streaming_session_discards_the_stream() {
        let mut a = test_app();
        let space = a.core.active_space.id.clone();
        let s = a
            .core
            .db
            .create_session("streaming", "a/one", &space, "chat")
            .unwrap();
        a.core.session = Some(s.clone());
        a.core.caches.sessions = a.core.db.list_sessions(&space).unwrap();
        a.session_selected = 0;
        // A live (streaming) chat task for that session, as if a response was
        // mid-flight when the user deleted it from the picker.
        let abort = tokio::task::spawn(async {}).abort_handle();
        a.core.chat_tasks.insert(
            1,
            dugix_core::app::ChatTask {
                id: 1,
                session_id: s.id.clone(),
                session_title: "streaming".into(),
                space_id: space.clone(),
                model: "a/one".into(),
                model_id: "one".into(),
                backend: dugix_core::provider::BackendTag::OpenRouter,
                incognito: false,
                buffer: "partial".into(),
                thinking: String::new(),
                tool_status: None,
                running_tools: Vec::new(),
                usage: None,
                usage_row_id: None,
                started: std::time::Instant::now(),
                thinking_idx: 0,
                spinner_color: dugix_core::app::SpinnerColor::Green,
                abort,
            },
        );

        a.open_session_picker().unwrap();
        a.confirm_delete().unwrap(); // deletes the only (streaming) session
        assert!(!a.is_streaming());
        assert!(a.core.chat_tasks.is_empty());
        assert!(!a.core.unread.contains(&s.id));
    }

    #[test]
    fn delete_removes_session_and_clears_if_active() {
        let db = Db::open_in_memory().unwrap();
        let mut a = AppView::new(App::new(db, Some("k"), test_space()));
        let space = a.active_space.id.clone();
        let s = a
            .core
            .db
            .create_session("doomed", "a/b", &space, "chat")
            .unwrap();
        a.core.caches.sessions = a.core.db.list_sessions(&space).unwrap();
        a.core.session = Some(s.clone());
        a.core.messages.push(Message {
            role: "user".into(),
            content: "hi".into(),
            model: None,
            reasoning: None,
            tokens: None,
            secs: None,
            cost: None,
            phrase: None,
            persona: None,
            created_at: None,
        });
        a.session_selected = 0;
        a.confirm_delete().unwrap();
        assert!(a.core.caches.sessions.is_empty());
        assert!(a.session.is_none());
        assert!(a.messages.is_empty());
        assert!(a.core.db.list_sessions(&space).unwrap().is_empty());
    }

    #[test]
    fn session_filter_matches_title_and_slug() {
        let db = Db::open_in_memory().unwrap();
        let mut a = AppView::new(App::new(db, Some("k"), test_space()));
        let space = a.active_space.id.clone();
        let s1 = a
            .core
            .db
            .create_session("Rust async runtimes", "a/b", &space, "chat")
            .unwrap();
        let s2 = a
            .core
            .db
            .create_session("Cooking pasta", "a/b", &space, "chat")
            .unwrap();
        a.core
            .db
            .set_session_title(&s1.id, "Rust async runtimes", Some("rust-async"))
            .unwrap();
        a.core.caches.sessions = a.core.db.list_sessions(&space).unwrap();

        a.session_filter = "rust".into();
        let hits = a.filtered_sessions();
        assert_eq!(hits.len(), 1);
        assert_eq!(hits[0].id, s1.id);

        a.session_filter = "pasta".into();
        assert_eq!(a.filtered_sessions()[0].id, s2.id);
    }

    #[test]
    fn pins_open_and_repin_sessions_for_this_run_only() {
        let db = Db::open_in_memory().unwrap();
        let mut a = AppView::new(App::new(db, Some("k"), test_space()));
        let space = a.active_space.id.clone();
        let first = a
            .core
            .db
            .create_session("first", "a/b", &space, "chat")
            .unwrap();
        let second = a
            .core
            .db
            .create_session("second", "a/b", &space, "chat")
            .unwrap();

        a.core.session = Some(first.clone());
        a.pin_session(2);
        assert_eq!(a.session_pins[2].as_deref(), Some(first.id.as_str()));

        a.core.session = Some(second.clone());
        a.pin_session(0);
        a.open_pin(2).unwrap();
        assert_eq!(
            a.session.as_ref().map(|s| s.id.as_str()),
            Some(first.id.as_str())
        );

        // Opening through the picker promotes the chat to slot 1.
        a.core.caches.sessions = a.core.db.list_sessions(&space).unwrap();
        a.session_selected = a
            .filtered_sessions()
            .iter()
            .position(|s| s.id == second.id)
            .unwrap();
        a.confirm_session().unwrap();
        assert_eq!(a.session_pins[0].as_deref(), Some(second.id.as_str()));

        // A deleted pin clears instead of switching to a missing chat.
        a.core.db.delete_session(&first.id).unwrap();
        a.open_pin(2).unwrap();
        assert_eq!(a.session_pins[2], None);
        assert_eq!(
            a.session.as_ref().map(|s| s.id.as_str()),
            Some(second.id.as_str())
        );
    }
}
