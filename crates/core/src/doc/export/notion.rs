//! Notion's ZIP importer accepts an HTML page with relative image assets.
use super::html::{self, Media, Target};
use crate::{
    deck,
    doc::{Doc, inline},
};
use anyhow::{Context as _, Result, ensure};
use std::{
    collections::HashMap,
    io::{Cursor, Read, Write},
    path::Path,
};
use zip::write::SimpleFileOptions;

pub(super) fn export(
    doc: &Doc,
    assets: Option<&Path>,
    warnings: &mut Vec<String>,
) -> Result<Vec<u8>> {
    let root = assets
        .filter(|path| !path.is_symlink())
        .and_then(|path| path.canonicalize().ok());
    let theme = inline::theme(doc);
    let mut archive = zip::ZipWriter::new(Cursor::new(Vec::new()));
    let options = SimpleFileOptions::default()
        .compression_method(zip::CompressionMethod::Deflated)
        .last_modified_time(zip::DateTime::default());
    let mut images = HashMap::<String, String>::new();
    let mut next = 1;
    let mut total = 0;
    let mut fonts = None;
    let folder = super::slug(&doc.title);
    let body = html::render_body(doc, &theme, warnings, Target::Notion, |media| {
        let (bytes, extension) = match media {
            Media::Image(src) => {
                if let Some(name) = images.get(src) {
                    return Ok(Some(name.clone()));
                }
                let Some(image) = root.as_deref().and_then(|root| read_image(src, root)) else {
                    return Ok(None);
                };
                image
            }
            Media::Chart(svg) => {
                let fonts =
                    fonts.get_or_insert_with(|| deck::text::deck_fonts(&theme, root.as_deref()));
                (chart_png(svg, fonts.clone())?, "png")
            }
        };
        total += bytes.len();
        ensure!(
            total <= 128 * 1024 * 1024,
            "Notion export images exceed 128 MiB in total"
        );
        let name = format!("assets/{next}.{extension}");
        next += 1;
        archive.start_file(format!("{folder}/{name}"), options)?;
        archive.write_all(&bytes)?;
        if let Media::Image(src) = media {
            images.insert(src.to_owned(), name.clone());
        }
        Ok(Some(name))
    })?;
    // Notion can use the HTML filename as its page title. Keep it readable.
    let name = crate::canvas::files::export_file_name(&doc.title, "html");
    archive.start_file(format!("{folder}/{name}"), options)?;
    write!(
        archive,
        "<!doctype html><html><head><meta charset=\"utf-8\"><title>{}</title></head><body>{body}</body></html>",
        inline::escape(&doc.title)
    )?;
    Ok(archive.finish()?.into_inner())
}

fn read_image(src: &str, root: &Path) -> Option<(Vec<u8>, &'static str)> {
    // Use local assets or an existing image cache, never fetch during export.
    let file = deck::layout::image_path(src, Some(root))?
        .canonicalize()
        .ok()?;
    if !file.starts_with(root) || !file.is_file() {
        return None;
    }
    let mut bytes = Vec::new();
    let limit = deck::assets::MAX_IMAGE_BYTES;
    std::fs::File::open(file)
        .ok()?
        .take(limit + 1)
        .read_to_end(&mut bytes)
        .ok()?;
    let extension = deck::assets::image_extension(&bytes, src).ok()?;
    Some((bytes, extension))
}

fn chart_png(svg: &str, fontdb: std::sync::Arc<resvg::usvg::fontdb::Database>) -> Result<Vec<u8>> {
    let options = resvg::usvg::Options {
        fontdb,
        image_href_resolver: resvg::usvg::ImageHrefResolver {
            resolve_data: Box::new(|_, _, _| None),
            resolve_string: Box::new(|_, _| None),
        },
        ..Default::default()
    };
    let tree = resvg::usvg::Tree::from_str(svg, &options)?;
    let size = tree.size().to_int_size();
    let mut pixmap =
        resvg::tiny_skia::Pixmap::new(size.width(), size.height()).context("chart size")?;
    resvg::render(
        &tree,
        resvg::tiny_skia::Transform::identity(),
        &mut pixmap.as_mut(),
    );
    Ok(pixmap.encode_png()?)
}
