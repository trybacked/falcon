//! Taking an approved version out of Falcon.

use std::io::{Cursor, Write as _};
use std::path::{Path, PathBuf};

use serde_json::json;

use crate::engine::Falcon;
use crate::error::{Error, Result};
use crate::evidence;
use crate::skill::render;
use crate::skills;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ExportFormat {
    /// `SKILL.md`, for agents and people.
    Markdown,
    /// `skill.json`, for programs.
    Json,
    /// Both, in one file.
    Zip,
}

impl ExportFormat {
    pub fn extension(self) -> &'static str {
        match self {
            Self::Markdown => "md",
            Self::Json => "json",
            Self::Zip => "zip",
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Export {
    /// Suggested file name, such as `urgent-calls-v2.zip`.
    pub file_name: String,
    pub bytes: Vec<u8>,
    pub version: i64,
}

impl Export {
    /// Writes to a file, or into `target` when it is a directory. Returns where it went.
    pub fn save(&self, target: &Path) -> Result<PathBuf> {
        let path =
            if target.is_dir() || target.extension().is_none() { target.join(&self.file_name) } else { target.into() };
        if let Some(parent) = path.parent() {
            std::fs::create_dir_all(parent)?;
        }
        std::fs::write(&path, &self.bytes)?;
        Ok(path)
    }
}

impl Falcon {
    /// Exports a version, the latest when `version` is missing. Recordings never leave the archive;
    /// the text of the evidence only does when `with_excerpts` is set.
    pub fn export(
        &self,
        skill_id: &str,
        version: Option<i64>,
        format: ExportFormat,
        with_excerpts: bool,
    ) -> Result<Export> {
        let latest = skills::load(&self.db(), skill_id)?.latest_version;
        let version = version.unwrap_or(latest);
        if version < 1 {
            return Err(Error::NotPublished);
        }
        let found = self.version(skill_id, version)?;
        let sources = evidence::by_ids(&self.db(), &found.content.evidence_ids())?;
        let markdown = render::markdown(&found.content, skill_id, version);
        let json = render::redact_json(json!({
            "schemaVersion": 1,
            "skillId": skill_id,
            "version": version,
            "approvedAt": found.info.approved_at,
            "content": found.content,
            "sources": sources.iter().map(|s| {
                let mut source = json!({
                    "id": s.id, "kind": s.kind, "label": s.label, "timestampMs": s.timestamp_ms, "available": s.available,
                });
                if with_excerpts && s.available {
                    source["excerpt"] = json!(s.excerpt);
                }
                source
            }).collect::<Vec<_>>(),
            "excludedByDefault": ["recordings", "screenshots", "source excerpts", "names of people", "credentials"],
        }));
        let json = serde_json::to_vec_pretty(&json)?;
        let bytes = match format {
            ExportFormat::Markdown => markdown.into_bytes(),
            ExportFormat::Json => json,
            ExportFormat::Zip => zip_files(&[("SKILL.md", markdown.as_bytes()), ("skill.json", &json)])?,
        };
        let file_name = format!("{}-v{version}.{}", render::slug(&found.content.name), format.extension());
        Ok(Export { file_name, bytes, version })
    }
}

fn zip_files(files: &[(&str, &[u8])]) -> Result<Vec<u8>> {
    let mut zip = zip::ZipWriter::new(Cursor::new(Vec::new()));
    for (name, bytes) in files {
        zip.start_file(*name, zip::write::SimpleFileOptions::default()).map_err(std::io::Error::other)?;
        zip.write_all(bytes)?;
    }
    Ok(zip.finish().map_err(std::io::Error::other)?.into_inner())
}
