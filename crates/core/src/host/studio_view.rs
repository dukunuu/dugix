//! The studio for the browser: read a deck, doc or sheet of the active space,
//! render slides with the same renderer the canvas uses, and export, rename,
//! duplicate or delete through the shared library file operations.

use anyhow::{Result, anyhow, bail};
use base64::Engine as _;
use serde_json::{Value, json};

use crate::app::App;
use crate::canvas::files;
use crate::deck::link::Kind;

/// Largest slide render the browser may ask for.
const MAX_WIDTH: u32 = 1920;

pub(super) fn dispatch(
    app: &mut App,
    method: &str,
    path: &str,
    query: &str,
    body: &[u8],
) -> Result<Value> {
    let root = app.space.files_dir(&app.active_space.name);
    let param = |name: &str| super::api::query_param(query, name).unwrap_or_default();
    let payload: Value = if body.is_empty() {
        Value::Null
    } else {
        serde_json::from_slice(body)?
    };
    let relative = if method == "GET" {
        param("path")
    } else {
        payload["path"].as_str().unwrap_or_default().to_string()
    };
    match (method, path) {
        ("GET", "/v1/console/studio") => open(&root, &relative),
        // Where a browser studio session runs: the space's files and the file to open.
        ("POST", "/v1/console/studio/session") => session(app.incognito, &root, &relative),
        ("GET", "/v1/console/studio/slide") => {
            let (_, file) = files::resolve(&root, &relative)?;
            let deck = files::read_deck(&file)?;
            let width = param("width")
                .parse::<u32>()
                .unwrap_or(960)
                .clamp(320, MAX_WIDTH);
            let png = crate::deck::render::render_slide(&deck, &param("id"), width)?;
            Ok(
                json!({ "data_url": format!("data:image/png;base64,{}", base64::engine::general_purpose::STANDARD.encode(png)) }),
            )
        }
        ("POST", "/v1/console/studio/export") => {
            let format = payload["format"].as_str().unwrap_or("pdf");
            let images = root.join("exports/assets");
            let output = files::export_file(&root, &relative, format, None, &images)?;
            Ok(json!({
                "file_name": output.file_name,
                "warnings": output.warnings,
                "data": base64::engine::general_purpose::STANDARD.encode(&output.bytes),
            }))
        }
        ("POST", "/v1/console/studio/rename") => {
            let title = payload["title"].as_str().unwrap_or_default();
            files::rename(&root, &relative, title)?;
            Ok(json!({ "ok": true }))
        }
        ("POST", "/v1/console/studio/duplicate") => {
            Ok(json!({ "path": files::duplicate(&root, &relative)? }))
        }
        ("POST", "/v1/console/studio/delete") => {
            files::delete(&root, &relative)?;
            Ok(json!({ "ok": true }))
        }
        _ => bail!("unknown studio route"),
    }
}

/// The files folder and, if one was named, the file a browser studio opens. A file
/// that does not exist yet may be named in the usual place (studio creates it on the
/// first edit); a bare name means a deck.
fn session(incognito: bool, root: &std::path::Path, relative: &str) -> Result<Value> {
    if incognito {
        bail!("studio isn't available in incognito mode");
    }
    for folder in ["decks", "docs", "sheets"] {
        std::fs::create_dir_all(root.join(folder))?;
    }
    let files = root.canonicalize()?;
    let relative = relative.trim();
    if relative.is_empty() {
        return Ok(json!({ "files": files, "path": Value::Null }));
    }
    let relative = if relative.contains('/')
        || std::path::Path::new(relative)
            .extension()
            .is_some_and(|extension| extension.eq_ignore_ascii_case("json"))
    {
        relative.to_string()
    } else {
        format!("decks/{relative}.deck.json")
    };
    let path = match files::resolve(&files, &relative) {
        Ok((_, path)) => path,
        Err(_) if new_file(&relative) && !files.join(&relative).exists() => files.join(&relative),
        Err(error) => return Err(error),
    };
    Ok(json!({ "files": files, "path": path }))
}

/// `decks/name.deck.json` (or a doc or sheet) with a plain, safe file name.
fn new_file(relative: &str) -> bool {
    let Some((folder, name)) = relative.split_once('/') else {
        return false;
    };
    let suffix = match folder {
        "decks" => ".deck.json",
        "docs" => ".doc.json",
        "sheets" => ".sheet.json",
        _ => return false,
    };
    name.strip_suffix(suffix).is_some_and(|stem| {
        !stem.is_empty()
            && stem.len() <= 120
            && !stem.starts_with('.')
            && stem
                .chars()
                .all(|c| c.is_alphanumeric() || matches!(c, ' ' | '-' | '_' | '.'))
    })
}

fn open(root: &std::path::Path, relative: &str) -> Result<Value> {
    let (kind, file) = files::resolve(root, relative)?;
    Ok(match kind {
        Kind::Deck => {
            let deck = files::read_deck(&file)?;
            json!({
                "kind": "deck", "path": relative, "title": deck.title,
                "slides": deck.slides.iter().enumerate().map(|(index, slide)| json!({
                    "id": slide.id,
                    "name": slide.name.clone().unwrap_or_else(|| format!("Slide {}", index + 1)),
                })).collect::<Vec<_>>(),
                "formats": ["pdf", "pptx", "png", "html"],
            })
        }
        Kind::Doc => {
            let doc = files::read_doc(&file)?;
            json!({
                "kind": "doc", "path": relative, "title": doc.title,
                "markdown": crate::doc::markdown::export(&doc),
                "formats": ["pdf", "docx", "md", "html", "notion"],
            })
        }
        Kind::Sheet => {
            let sheet = files::read_sheet(&file)?;
            let first = sheet
                .tabs
                .first()
                .ok_or_else(|| anyhow!("the sheet has no tabs"))?;
            let csv = files::sheet_output(&sheet, "csv", Some(&first.name))?;
            json!({
                "kind": "sheet", "path": relative, "title": sheet.title,
                "tabs": sheet.tabs.iter().map(|tab| tab.name.clone()).collect::<Vec<_>>(),
                "csv": String::from_utf8_lossy(&csv.bytes),
                "formats": ["xlsx", "csv"],
            })
        }
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_browser_session_opens_existing_files_names_new_ones_and_refuses_the_rest() {
        let root =
            std::env::temp_dir().join(format!("dugix-studio-session-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&root).unwrap();
        let library = session(false, &root, "").unwrap();
        assert!(library["path"].is_null());
        let files = std::path::PathBuf::from(library["files"].as_str().unwrap());
        assert!(
            files.join("decks").is_dir()
                && files.join("docs").is_dir()
                && files.join("sheets").is_dir()
        );

        let bare = session(false, &root, "launch").unwrap();
        assert_eq!(
            bare["path"].as_str().unwrap(),
            files.join("decks/launch.deck.json").to_str().unwrap()
        );
        assert!(session(false, &root, "docs/plan.doc.json").is_ok());

        assert!(session(false, &root, "../escape.deck.json").is_err());
        assert!(session(false, &root, "decks/../../x.deck.json").is_err());
        assert!(session(false, &root, "notes/a.txt").is_err());
        assert!(
            session(true, &root, "")
                .unwrap_err()
                .to_string()
                .contains("incognito")
        );
        std::fs::remove_dir_all(&root).unwrap();
    }
}
