//! Harpoon: nine numbered conversation pins, kept in the database so every
//! frontend (the terminal, the browser) jumps to the same chats.

use crate::db::Db;

/// Setting key holding a JSON array of nine session ids or nulls.
pub const SETTING_KEY: &str = "harpoon_pins";

/// Pins as slots 1–9 (index 0–8); unreadable or missing data is all empty.
#[must_use]
pub fn load(db: &Db) -> [Option<String>; 9] {
    let mut pins: [Option<String>; 9] = Default::default();
    if let Some(saved) = db
        .setting(SETTING_KEY)
        .and_then(|text| serde_json::from_str::<Vec<Option<String>>>(&text).ok())
    {
        for (slot, pin) in pins.iter_mut().zip(saved) {
            *slot = pin.filter(|id| !id.is_empty() && id.len() <= 128);
        }
    }
    pins
}

/// Store all nine slots.
///
/// # Errors
/// Returns database failures.
pub fn save(db: &Db, pins: &[Option<String>; 9]) -> anyhow::Result<()> {
    db.set_setting(SETTING_KEY, &serde_json::to_string(pins)?)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn pins_round_trip_and_ignore_garbage() {
        let db = Db::open_in_memory().unwrap();
        assert_eq!(load(&db), <[Option<String>; 9]>::default());
        let mut pins: [Option<String>; 9] = Default::default();
        pins[2] = Some("chat-3".into());
        save(&db, &pins).unwrap();
        assert_eq!(load(&db)[2].as_deref(), Some("chat-3"));
        db.set_setting(SETTING_KEY, "not json").unwrap();
        assert_eq!(load(&db), <[Option<String>; 9]>::default());
    }
}
