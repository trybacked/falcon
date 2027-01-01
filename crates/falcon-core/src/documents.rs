//! Reading the text of the files a customer already has.

use std::fs::File;
use std::io::Read as _;
use std::path::Path;

use calamine::Reader as _;
use quick_xml::events::Event;

use crate::error::{Error, Result};

const PART_CHARS: usize = 1200;
const MAX_PARTS: usize = 80;
/// A compressed file cannot expand beyond this.
const MAX_TEXT_BYTES: u64 = 20 * 1024 * 1024;
const MAX_ROWS_PER_SHEET: usize = 500;

/// Returns the text of a document in parts small enough to cite.
pub(crate) fn read(path: &Path) -> Result<Vec<String>> {
    let extension = path.extension().map(|e| e.to_string_lossy().to_lowercase()).unwrap_or_default();
    let name = || path.file_name().unwrap_or_default().to_string_lossy().into_owned();
    let text = match extension.as_str() {
        "pdf" => {
            // The PDF reader can panic on malformed files.
            let path = path.to_path_buf();
            std::panic::catch_unwind(move || pdf_extract::extract_text(&path))
                .map_err(|_| Error::UnreadableFile(name()))?
                .map_err(|_| Error::UnreadableFile(name()))?
        }
        "docx" => word(path).ok_or_else(|| Error::UnreadableFile(name()))?,
        "xlsx" | "xlsm" | "xls" | "ods" => sheets(path).ok_or_else(|| Error::UnreadableFile(name()))?,
        "html" | "htm" => tags_removed(&decode(&std::fs::read(path)?)),
        _ => decode(&std::fs::read(path)?),
    };
    let parts = split(&text, PART_CHARS);
    if parts.is_empty() { Err(Error::NoText) } else { Ok(parts.into_iter().take(MAX_PARTS).collect()) }
}

/// UTF-8, UTF-16 with a mark, or the Windows Latin encoding Excel still writes.
fn decode(bytes: &[u8]) -> String {
    let wide = |rest: &[u8], unit: fn([u8; 2]) -> u16| {
        let units: Vec<_> = rest.as_chunks::<2>().0.iter().map(|p| unit([p[0], p[1]])).collect();
        String::from_utf16_lossy(&units)
    };
    match bytes {
        [0xff, 0xfe, rest @ ..] => wide(rest, u16::from_le_bytes),
        [0xfe, 0xff, rest @ ..] => wide(rest, u16::from_be_bytes),
        [0xef, 0xbb, 0xbf, rest @ ..] => String::from_utf8_lossy(rest).into_owned(),
        _ => std::str::from_utf8(bytes).map_or_else(|_| bytes.iter().map(|b| char::from(*b)).collect(), str::to_owned),
    }
}

/// Paragraphs of a Word file, with table cells separated by ` | `.
fn word(path: &Path) -> Option<String> {
    let mut archive = zip::ZipArchive::new(File::open(path).ok()?).ok()?;
    let mut xml = String::new();
    archive.by_name("word/document.xml").ok()?.take(MAX_TEXT_BYTES).read_to_string(&mut xml).ok()?;
    let mut reader = quick_xml::Reader::from_str(&xml);
    let (mut text, mut in_text, mut table_depth) = (String::new(), false, 0_u32);
    loop {
        match reader.read_event().ok()? {
            Event::Start(e) => match e.local_name().into_inner() {
                b"t" => in_text = true,
                b"tbl" => table_depth += 1,
                _ => {}
            },
            Event::Empty(e) if matches!(e.local_name().into_inner(), b"br" | b"cr") => text.push('\n'),
            Event::Empty(e) if e.local_name().into_inner() == b"tab" => text.push('\t'),
            Event::Text(t) if in_text => text.push_str(&t.decode().ok()?),
            Event::GeneralRef(r) if in_text => {
                if let Some(c) = r.resolve_char_ref().ok()? {
                    text.push(c);
                } else {
                    let name = r.decode().ok()?;
                    text.push_str(quick_xml::escape::resolve_predefined_entity(&name).unwrap_or_default());
                }
            }
            Event::End(e) => match e.local_name().into_inner() {
                b"t" => in_text = false,
                b"p" if table_depth == 0 => text.push_str("\n\n"),
                b"p" => text.push(' '),
                b"tc" => text.push_str("| "),
                b"tr" => text.push('\n'),
                b"tbl" => {
                    table_depth = table_depth.saturating_sub(1);
                    text.push('\n');
                }
                _ => {}
            },
            Event::Eof => return Some(text),
            _ => {}
        }
    }
}

/// Every sheet as rows of `cell | cell`, repeating the header so that each part stands alone.
fn sheets(path: &Path) -> Option<String> {
    let mut book = calamine::open_workbook_auto(path).ok()?;
    let mut text = String::new();
    for name in book.sheet_names().clone() {
        let Ok(range) = book.worksheet_range(&name) else {
            continue;
        };
        let line = |row: &[calamine::Data]| row.iter().map(ToString::to_string).collect::<Vec<_>>().join(" | ");
        let mut rows = range.rows().filter(|r| r.iter().any(|c| !c.to_string().trim().is_empty()));
        let Some(header) = rows.next().map(line) else {
            continue;
        };
        text += &format!("[{name}]\n{header}\n");
        for (n, row) in rows.take(MAX_ROWS_PER_SHEET).enumerate() {
            if n > 0 && n % 20 == 0 {
                text += &format!("\n\n[{name}]\n{header}\n");
            }
            text += &line(row);
            text.push('\n');
        }
        text += "\n\n";
    }
    Some(text)
}

fn tags_removed(html: &str) -> String {
    let mut text = String::with_capacity(html.len() / 2);
    let mut rest = html;
    while let Some(start) = rest.find('<') {
        text.push_str(&rest[..start]);
        let tag = &rest[start..];
        let lower: String = tag.chars().take(8).collect::<String>().to_lowercase();
        let hidden = ["script", "style"].into_iter().find(|t| lower[1..].starts_with(t));
        let end = match hidden {
            Some(name) => {
                tag.to_lowercase().find(&format!("</{name}")).and_then(|e| Some(e + tag.get(e..)?.find('>')? + 1))
            }
            None => tag.find('>').map(|e| e + 1),
        };
        if ["<p", "</p", "<br", "<div", "</div", "<li", "<tr", "<h"].iter().any(|t| lower.starts_with(t)) {
            text.push_str("\n\n");
        } else {
            text.push(' ');
        }
        match end.and_then(|e| tag.get(e..)) {
            Some(after) => rest = after,
            None => return text,
        }
    }
    text.push_str(rest);
    text.replace("&nbsp;", " ").replace("&lt;", "<").replace("&gt;", ">").replace("&quot;", "\"").replace("&amp;", "&")
}

/// Splits on paragraphs, joining short ones and cutting the ones longer than `size` characters.
fn split(text: &str, size: usize) -> Vec<String> {
    let text = text.replace("\r\n", "\n");
    let mut parts: Vec<String> = Vec::new();
    let mut current = String::new();
    let mut length = 0;
    for paragraph in text.split("\n\n").map(str::trim).filter(|p| !p.is_empty()) {
        let characters: Vec<char> = paragraph.chars().collect();
        for piece in characters.chunks(size) {
            if length > 0 && length + piece.len() + 1 > size {
                parts.push(std::mem::take(&mut current));
                length = 0;
            }
            if length > 0 {
                current.push('\n');
                length += 1;
            }
            current.extend(piece);
            length += piece.len();
        }
    }
    if length > 0 {
        parts.push(current);
    }
    parts
}

#[cfg(test)]
mod tests {
    #![allow(clippy::unwrap_used)]
    use std::io::Write as _;

    use super::*;

    #[test]
    fn text_is_split_on_paragraphs() {
        let (a, b) = ("a".repeat(700), "b".repeat(700));
        assert_eq!(split(&format!("{a}\n\n{b}\n\nc"), 1000), [a, format!("{b}\nc")]);
        assert!(split("\n\n  \n", 10).is_empty());
        assert_eq!(split("è".repeat(25).as_str(), 10).len(), 3, "counts characters, not bytes");
    }

    #[test]
    fn word_paragraphs_and_tables() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("policy.docx");
        let mut zip = zip::ZipWriter::new(File::create(&path).unwrap());
        zip.start_file("word/document.xml", zip::write::SimpleFileOptions::default()).unwrap();
        zip.write_all(
            br#"<w:document xmlns:w="w"><w:body><w:p><w:r><w:t>Urgent &amp; covered</w:t></w:r></w:p>
            <w:tbl><w:tr><w:tc><w:p><w:r><w:t>Gold</w:t></w:r></w:p></w:tc><w:tc><w:p><w:r><w:t>4 hours</w:t></w:r></w:p></w:tc></w:tr></w:tbl>
            </w:body></w:document>"#,
        )
        .unwrap();
        zip.finish().unwrap();
        let text = read(&path).unwrap().join("\n");
        assert!(text.contains("Urgent & covered"), "{text}");
        assert!(text.contains("Gold | 4 hours"), "{text}");
    }

    #[test]
    fn a_broken_file_is_an_error_and_not_a_crash() {
        let dir = tempfile::tempdir().unwrap();
        for name in ["a.pdf", "a.docx", "a.xlsx"] {
            let path = dir.path().join(name);
            std::fs::write(&path, b"%PDF-1.4 PK garbage").unwrap();
            assert!(matches!(read(&path), Err(Error::UnreadableFile(_) | Error::NoText)), "{name}");
        }
    }

    #[test]
    fn pages_lose_their_markup() {
        let text = tags_removed("<h1>Rules</h1><style>p{}</style><p>Fish &amp; chips<br>daily</p>");
        assert!(text.contains("Rules") && text.contains("Fish & chips") && !text.contains("p{}"), "{text}");
    }

    #[test]
    fn old_encodings_are_read() {
        assert_eq!(decode(b"perch\xe9"), "perché");
        assert_eq!(decode(&[0xff, 0xfe, b'o', 0, b'k', 0]), "ok");
    }
}
