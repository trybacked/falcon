//! The proof behind each claim: a sentence, a screen, a paragraph.

use std::collections::{HashMap, HashSet};

use rusqlite::{Connection, OptionalExtension as _, Row, params};

use crate::error::Result;
use crate::store::{new_id, now, text_enum};

text_enum! {
    pub enum EvidenceKind {
        Message = "message",
        Transcript = "transcript",
        Observation = "observation",
        Document = "document",
        Correction = "correction",
    }
}

#[derive(Debug, Clone, PartialEq, Eq, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Evidence {
    pub id: String,
    #[serde(skip)]
    pub skill_id: String,
    pub session_id: Option<String>,
    pub kind: EvidenceKind,
    /// Pointer that survives the source, such as `message:3` or `policy.pdf#2`.
    pub label: String,
    /// Who said it, when a person did.
    pub person: String,
    /// `None` once the source was deleted.
    pub excerpt: Option<String>,
    /// Screenshot, relative to the archive's files.
    #[serde(skip)]
    pub frame: Option<String>,
    pub timestamp_ms: Option<i64>,
    pub available: bool,
}

#[derive(Debug, Clone)]
pub(crate) struct NewEvidence<'a> {
    pub skill_id: &'a str,
    pub session_id: &'a str,
    pub source_id: Option<&'a str>,
    pub message_id: Option<&'a str>,
    pub kind: EvidenceKind,
    pub label: String,
    pub person: &'a str,
    pub excerpt: &'a str,
    pub frame: Option<&'a str>,
    pub timestamp_ms: Option<i64>,
}

fn read(row: &Row<'_>) -> rusqlite::Result<Evidence> {
    let available: bool = row.get("available")?;
    Ok(Evidence {
        id: row.get("id")?,
        skill_id: row.get("skill_id")?,
        session_id: row.get("session_id")?,
        kind: row.get("kind")?,
        label: row.get("label")?,
        person: row.get("person")?,
        excerpt: if available { row.get("excerpt")? } else { None },
        frame: if available { row.get("frame")? } else { None },
        timestamp_ms: row.get("timestamp_ms")?,
        available,
    })
}

pub(crate) fn add(db: &Connection, new: &NewEvidence<'_>) -> Result<String> {
    let id = new_id();
    db.prepare_cached(
        "INSERT INTO evidence (id, skill_id, session_id, source_id, message_id, kind, label, person, excerpt, frame, timestamp_ms, created_at)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12)",
    )?
    .execute(params![
        id,
        new.skill_id,
        new.session_id,
        new.source_id,
        new.message_id,
        new.kind,
        new.label,
        new.person,
        new.excerpt,
        new.frame,
        new.timestamp_ms,
        now().as_millisecond()
    ])?;
    Ok(id)
}

pub(crate) fn by_ids(db: &Connection, ids: &[String]) -> Result<Vec<Evidence>> {
    let mut query = db.prepare_cached("SELECT * FROM evidence WHERE id = ?1")?;
    let mut found = Vec::with_capacity(ids.len());
    for id in ids {
        found.extend(query.query_row([id], read).optional()?);
    }
    Ok(found)
}

/// Evidence as a model sees it: a short alias instead of the real id, so ids cannot be invented.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct EvidenceView {
    pub alias: String,
    pub kind: EvidenceKind,
    pub label: String,
    pub excerpt: String,
    pub timestamp_ms: Option<i64>,
}

#[derive(Debug, Default)]
pub(crate) struct Aliases {
    pub to_alias: HashMap<String, String>,
    pub to_id: HashMap<String, String>,
    /// Alias of the evidence each message created.
    pub by_message: HashMap<String, String>,
    /// Files, narration and screens. Messages are already in the conversation.
    pub views: Vec<EvidenceView>,
}

const MAX_VIEWS: usize = 150;
const MAX_EXCERPT_CHARS: usize = 1500;

impl Aliases {
    pub fn of_skill(db: &Connection, skill_id: &str) -> Result<Self> {
        let mut aliases = Self::default();
        let mut query = db.prepare_cached("SELECT * FROM evidence WHERE skill_id = ?1 ORDER BY seq")?;
        let rows = query.query_map([skill_id], |r| Ok((read(r)?, r.get::<_, Option<String>>("message_id")?)))?;
        for (n, row) in rows.enumerate() {
            let (evidence, message_id) = row?;
            let alias = format!("E{}", n + 1);
            aliases.to_alias.insert(evidence.id.clone(), alias.clone());
            aliases.to_id.insert(alias.clone(), evidence.id);
            if let Some(message_id) = message_id {
                aliases.by_message.insert(message_id, alias);
                continue;
            }
            let Some(excerpt) = evidence.excerpt.filter(|e| !e.trim().is_empty()) else {
                continue;
            };
            aliases.views.push(EvidenceView {
                alias,
                kind: evidence.kind,
                label: evidence.label,
                excerpt: excerpt.chars().take(MAX_EXCERPT_CHARS).collect(),
                timestamp_ms: evidence.timestamp_ms,
            });
        }
        let excess = aliases.views.len().saturating_sub(MAX_VIEWS);
        aliases.views.drain(..excess);
        Ok(aliases)
    }

    pub fn known_ids(&self) -> HashSet<String> {
        self.to_id.values().cloned().collect()
    }
}

/// Forgets what a deleted source said, keeping only the fact that it existed.
pub(crate) fn forget_source(db: &Connection, source_id: &str) -> Result<()> {
    db.execute("UPDATE evidence SET available = 0, excerpt = NULL, frame = NULL WHERE source_id = ?1", [source_id])?;
    Ok(())
}
