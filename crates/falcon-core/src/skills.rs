//! Skills: an editable draft, the conflicts to settle, and approved versions that never change.

use std::collections::HashSet;

use jiff::Timestamp;
use rusqlite::{Connection, OptionalExtension as _, Row, Transaction, params};
use sha2::{Digest as _, Sha256};

use crate::engine::Falcon;
use crate::error::{Entity, Error, Missing, Result};
use crate::evidence::{self, Evidence};
use crate::skill::{AnyClaim, Counts, Disagreement, Edit, Section, SkillContent, merge, model::normalize};
use crate::store::{new_id, now, text_enum, time};

#[derive(Debug, Clone, Copy, PartialEq, Eq, serde::Serialize)]
#[serde(rename_all = "lowercase")]
pub enum SkillStatus {
    /// Never published.
    Draft,
    /// Published, then changed or in conflict.
    Review,
    Published,
    Archived,
}

text_enum! {
    /// Where a draft revision came from.
    pub enum Origin {
        Created = "created",
        Edit = "edit",
        Interview = "interview",
        Analysis = "analysis",
        Conflict = "conflict",
        Correction = "correction",
    }
}

text_enum! {
    pub enum Resolution {
        Keep = "keep",
        Replace = "replace",
    }
}

#[derive(Debug, Clone, PartialEq, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SkillSummary {
    pub id: String,
    pub name: String,
    pub purpose: String,
    pub status: SkillStatus,
    pub latest_version: i64,
    pub session_count: i64,
    pub open_conflicts: i64,
    pub counts: Counts,
    pub updated_at: Timestamp,
}

#[derive(Debug, Clone, PartialEq)]
pub struct Conflict {
    pub id: String,
    pub section: Section,
    pub item_id: String,
    pub existing: AnyClaim,
    pub proposed: AnyClaim,
}

#[derive(Debug, Clone, PartialEq, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct VersionInfo {
    pub version: i64,
    pub approved_by: String,
    pub approved_at: Timestamp,
    pub note: Option<String>,
}

#[derive(Debug, Clone, PartialEq, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Revision {
    pub revision: i64,
    pub origin: Origin,
    pub author: Option<String>,
    pub created_at: Timestamp,
}

/// Everything a screen needs to show one skill.
#[derive(Debug, Clone, PartialEq)]
pub struct SkillDetail {
    pub id: String,
    pub customer_id: String,
    pub status: SkillStatus,
    pub draft: SkillContent,
    pub draft_revision: i64,
    pub latest_version: i64,
    pub conflicts: Vec<Conflict>,
    pub versions: Vec<VersionInfo>,
    pub evidence: Vec<Evidence>,
    pub updated_at: Timestamp,
}

#[derive(Debug, Clone, PartialEq)]
pub struct Version {
    pub skill_id: String,
    pub info: VersionInfo,
    pub content: SkillContent,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, serde::Serialize)]
pub struct Published {
    pub version: i64,
    /// False when the draft was identical to the latest version.
    pub created: bool,
}

pub(crate) struct SkillRow {
    pub id: String,
    pub customer_id: String,
    pub draft: SkillContent,
    pub draft_revision: i64,
    pub latest_version: i64,
    published_revision: Option<i64>,
    archived_at: Option<i64>,
    updated_at: Timestamp,
}

fn json_column<T: serde::de::DeserializeOwned>(row: &Row<'_>, column: &str) -> rusqlite::Result<T> {
    let text: String = row.get(column)?;
    serde_json::from_str(&text)
        .map_err(|e| rusqlite::Error::FromSqlConversionFailure(0, rusqlite::types::Type::Text, e.into()))
}

fn skill_row(row: &Row<'_>) -> rusqlite::Result<SkillRow> {
    Ok(SkillRow {
        id: row.get("id")?,
        customer_id: row.get("customer_id")?,
        draft: json_column(row, "draft")?,
        draft_revision: row.get("draft_revision")?,
        latest_version: row.get("latest_version")?,
        published_revision: row.get("published_revision")?,
        archived_at: row.get("archived_at")?,
        updated_at: time(row, "updated_at")?,
    })
}

pub(crate) fn load(db: &Connection, id: &str) -> Result<SkillRow> {
    db.query_row("SELECT * FROM skills WHERE id = ?1", [id], skill_row)
        .optional()?
        .ok_or(Error::NotFound(Entity::Skill))
}

fn status(skill: &SkillRow, open_conflicts: i64) -> SkillStatus {
    if skill.archived_at.is_some() {
        SkillStatus::Archived
    } else if skill.latest_version == 0 {
        SkillStatus::Draft
    } else if skill.published_revision == Some(skill.draft_revision) && open_conflicts == 0 {
        SkillStatus::Published
    } else {
        SkillStatus::Review
    }
}

fn open_conflicts(db: &Connection, skill_id: &str) -> rusqlite::Result<i64> {
    db.query_row("SELECT count(*) FROM conflicts WHERE skill_id = ?1 AND resolved_at IS NULL", [skill_id], |r| r.get(0))
}

fn version_info(row: &Row<'_>) -> rusqlite::Result<VersionInfo> {
    Ok(VersionInfo {
        version: row.get("version")?,
        approved_by: row.get("approved_by")?,
        approved_at: time(row, "approved_at")?,
        note: row.get("note")?,
    })
}

pub(crate) fn insert(db: &Connection, customer_id: &str, content: &SkillContent, author: &str) -> Result<String> {
    let (id, at, json) = (new_id(), now().as_millisecond(), serde_json::to_string(content)?);
    let inserted = db.execute(
        "INSERT INTO skills (id, customer_id, name, draft, created_at, updated_at)
         SELECT ?1, id, ?3, ?4, ?5, ?5 FROM customers WHERE id = ?2",
        params![id, customer_id, content.name, json, at],
    )?;
    if inserted == 0 {
        return Err(Error::NotFound(Entity::Customer));
    }
    db.execute(
        "INSERT INTO draft_revisions (skill_id, revision, content, origin, author, created_at) VALUES (?1, 1, ?2, ?3, ?4, ?5)",
        params![id, json, Origin::Created, author, at],
    )?;
    Ok(id)
}

fn write_draft(
    tx: &Transaction<'_>,
    skill: &SkillRow,
    content: &SkillContent,
    origin: Origin,
    author: Option<&str>,
) -> Result<i64> {
    let (revision, at, json) = (skill.draft_revision + 1, now().as_millisecond(), serde_json::to_string(content)?);
    let name = if content.name.trim().is_empty() { &skill.draft.name } else { &content.name };
    tx.execute(
        "UPDATE skills SET draft = ?2, draft_revision = ?3, name = ?4, updated_at = ?5 WHERE id = ?1",
        params![skill.id, json, revision, name, at],
    )?;
    tx.execute(
        "INSERT INTO draft_revisions (skill_id, revision, content, origin, author, created_at) VALUES (?1, ?2, ?3, ?4, ?5, ?6)",
        params![skill.id, revision, json, origin, author, at],
    )?;
    Ok(revision)
}

/// Saves disagreements to settle. One already seen, open or settled, is not asked again.
fn record_conflicts(tx: &Transaction<'_>, skill_id: &str, session_id: &str, found: &[Disagreement]) -> Result<usize> {
    let mut created = 0;
    for d in found {
        let mut query =
            tx.prepare_cached("SELECT proposed FROM conflicts WHERE skill_id = ?1 AND section = ?2 AND item_id = ?3")?;
        let seen: Vec<String> = query
            .query_map(params![skill_id, d.section.as_str(), d.item_id], |r| r.get(0))?
            .collect::<rusqlite::Result<_>>()?;
        let signature = d.proposed.signature();
        if seen.iter().any(|json| AnyClaim::from_json(d.section, json).is_ok_and(|c| c.signature() == signature)) {
            continue;
        }
        tx.execute(
            "INSERT INTO conflicts (id, skill_id, session_id, section, item_id, existing, proposed, created_at)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8)",
            params![
                new_id(),
                skill_id,
                session_id,
                d.section.as_str(),
                d.item_id,
                d.existing.to_json()?,
                d.proposed.to_json()?,
                now().as_millisecond()
            ],
        )?;
        created += 1;
    }
    Ok(created)
}

fn content_hash(content: &SkillContent) -> Result<String> {
    Ok(Sha256::digest(serde_json::to_vec(content)?).iter().map(|b| format!("{b:02x}")).collect())
}

/// What stops a draft from being published, apart from open conflicts.
pub fn missing_to_publish(content: &SkillContent) -> Option<Missing> {
    if content.name.trim().is_empty() {
        Some(Missing::Name)
    } else if content.purpose.trim().is_empty() {
        Some(Missing::Purpose)
    } else if content.steps.is_empty() && content.rules.is_empty() {
        Some(Missing::StepsOrRules)
    } else {
        None
    }
}

impl Falcon {
    pub fn skills(&self, customer_id: &str) -> Result<Vec<SkillSummary>> {
        let db = self.db();
        let mut query = db.prepare_cached(
            "SELECT s.*,
               (SELECT count(*) FROM sessions e WHERE e.skill_id = s.id) AS session_count,
               (SELECT count(*) FROM conflicts c WHERE c.skill_id = s.id AND c.resolved_at IS NULL) AS open_conflicts
             FROM skills s WHERE s.customer_id = ?1 ORDER BY s.updated_at DESC, s.id DESC",
        )?;
        let rows = query.query_map([customer_id], |r| {
            let skill = skill_row(r)?;
            let conflicts = r.get("open_conflicts")?;
            Ok(SkillSummary {
                status: status(&skill, conflicts),
                name: r.get("name")?,
                purpose: skill.draft.purpose.clone(),
                latest_version: skill.latest_version,
                session_count: r.get("session_count")?,
                open_conflicts: conflicts,
                counts: skill.draft.counts(),
                updated_at: skill.updated_at,
                id: skill.id,
            })
        })?;
        Ok(rows.collect::<rusqlite::Result<_>>()?)
    }

    pub fn skill(&self, id: &str) -> Result<SkillDetail> {
        let db = self.db();
        let skill = load(&db, id)?;
        let mut query = db.prepare_cached(
            "SELECT * FROM conflicts WHERE skill_id = ?1 AND resolved_at IS NULL ORDER BY created_at, id",
        )?;
        let raw: Vec<(String, String, String, String, String)> = query
            .query_map([id], |r| {
                Ok((r.get("id")?, r.get("section")?, r.get("item_id")?, r.get("existing")?, r.get("proposed")?))
            })?
            .collect::<rusqlite::Result<_>>()?;
        let mut conflicts = Vec::with_capacity(raw.len());
        for (id, section, item_id, existing, proposed) in raw {
            let section = Section::parse(&section).ok_or_else(|| Error::Invalid(section))?;
            conflicts.push(Conflict {
                id,
                section,
                item_id,
                existing: AnyClaim::from_json(section, &existing)?,
                proposed: AnyClaim::from_json(section, &proposed)?,
            });
        }
        let mut query = db.prepare_cached("SELECT * FROM skill_versions WHERE skill_id = ?1 ORDER BY version DESC")?;
        let versions = query.query_map([id], version_info)?.collect::<rusqlite::Result<_>>()?;
        Ok(SkillDetail {
            status: status(&skill, conflicts.len() as i64),
            evidence: evidence::by_ids(&db, &skill.draft.evidence_ids())?,
            customer_id: skill.customer_id,
            draft: skill.draft,
            draft_revision: skill.draft_revision,
            latest_version: skill.latest_version,
            updated_at: skill.updated_at,
            id: skill.id,
            conflicts,
            versions,
        })
    }

    pub fn version(&self, skill_id: &str, version: i64) -> Result<Version> {
        let db = self.db();
        load(&db, skill_id)?;
        db.query_row(
            "SELECT * FROM skill_versions WHERE skill_id = ?1 AND version = ?2",
            params![skill_id, version],
            |r| {
                Ok(Version {
                    skill_id: skill_id.to_owned(),
                    info: version_info(r)?,
                    content: json_column(r, "content")?,
                })
            },
        )
        .optional()?
        .ok_or(Error::NotFound(Entity::Version))
    }

    pub fn revisions(&self, skill_id: &str) -> Result<Vec<Revision>> {
        let db = self.db();
        load(&db, skill_id)?;
        let mut query = db.prepare_cached(
            "SELECT revision, origin, author, created_at FROM draft_revisions WHERE skill_id = ?1 ORDER BY revision DESC",
        )?;
        let rows = query.query_map([skill_id], |r| {
            Ok(Revision {
                revision: r.get("revision")?,
                origin: r.get("origin")?,
                author: r.get("author")?,
                created_at: time(r, "created_at")?,
            })
        })?;
        Ok(rows.collect::<rusqlite::Result<_>>()?)
    }

    /// Creates a skill from existing content, for example an exported `skill.json`.
    pub fn import_skill(&self, customer_id: &str, content: SkillContent) -> Result<String> {
        let content = content.without_empty_rows().map_evidence(|_| None);
        if content.name.trim().is_empty() {
            return Err(Error::Incomplete(Missing::Name));
        }
        insert(&self.db(), customer_id, &content, &self.author())
    }

    /// Saves a person's edit. Fails when the draft moved on since `base_revision`.
    pub fn save_draft(&self, skill_id: &str, content: SkillContent, base_revision: i64) -> Result<i64> {
        let edit = Edit { by: self.author(), at: now() };
        let mut db = self.db();
        let tx = db.transaction()?;
        let skill = load(&tx, skill_id)?;
        if skill.draft_revision != base_revision {
            return Err(Error::DraftChanged { current: skill.draft_revision });
        }
        let content = content.without_empty_rows();
        let known: HashSet<_> = evidence::by_ids(&tx, &content.evidence_ids())?
            .into_iter()
            .filter(|e| e.skill_id == skill.id)
            .map(|e| e.id)
            .collect();
        let mut content = content.map_evidence(|id| known.contains(id).then(|| id.to_owned()));
        if content == skill.draft {
            return Ok(skill.draft_revision);
        }
        merge::attribute_changes(&skill.draft, &mut content, &edit);
        let revision = write_draft(&tx, &skill, &content, Origin::Edit, Some(&edit.by))?;
        tx.commit()?;
        Ok(revision)
    }

    /// Records that a person read one claim and said it is right.
    pub fn confirm_claim(&self, skill_id: &str, section: Section, item_id: &str, person: &str) -> Result<i64> {
        let by = if person.trim().is_empty() { self.author() } else { person.trim().to_owned() };
        let mut db = self.db();
        let tx = db.transaction()?;
        let skill = load(&tx, skill_id)?;
        let mut content = skill.draft.clone();
        if !merge::confirm(&mut content, section, item_id, &Edit { by: by.clone(), at: now() }) {
            return Err(Error::NotFound(Entity::Conflict));
        }
        let revision = write_draft(&tx, &skill, &content, Origin::Edit, Some(&by))?;
        tx.commit()?;
        Ok(revision)
    }

    /// Merges a model's proposal. Returns the draft revision and how many conflicts were opened.
    pub(crate) fn apply_proposal(
        &self,
        skill_id: &str,
        session_id: &str,
        proposal: SkillContent,
        origin: Origin,
        known_evidence: &HashSet<String>,
    ) -> Result<(i64, usize)> {
        let mut db = self.db();
        let tx = db.transaction()?;
        let skill = load(&tx, skill_id)?;
        let merged = merge::merge(&skill.draft, proposal, known_evidence);
        let conflicts = record_conflicts(&tx, skill_id, session_id, &merged.disagreements)?;
        let revision = if merged.changed {
            write_draft(&tx, &skill, &merged.content, origin, None)?
        } else {
            skill.draft_revision
        };
        tx.commit()?;
        Ok((revision, conflicts))
    }

    pub fn resolve_conflict(&self, conflict_id: &str, resolution: Resolution) -> Result<()> {
        let edit = Edit { by: self.author(), at: now() };
        let mut db = self.db();
        let tx = db.transaction()?;
        let (skill_id, section, item_id, proposed, resolved): (String, String, String, String, Option<i64>) = tx
            .query_row(
                "SELECT skill_id, section, item_id, proposed, resolved_at FROM conflicts WHERE id = ?1",
                [conflict_id],
                |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?, r.get(4)?)),
            )
            .optional()?
            .ok_or(Error::NotFound(Entity::Conflict))?;
        if resolved.is_some() {
            return Err(Error::AlreadyResolved);
        }
        if resolution == Resolution::Replace {
            let section = Section::parse(&section).ok_or_else(|| Error::Invalid(section))?;
            let skill = load(&tx, &skill_id)?;
            let proposed = AnyClaim::from_json(section, &proposed)?;
            let content = merge::accept(skill.draft.clone(), &item_id, &proposed, section, &edit);
            write_draft(&tx, &skill, &content, Origin::Conflict, Some(&edit.by))?;
        }
        tx.execute(
            "UPDATE conflicts SET resolution = ?2, resolved_by = ?3, resolved_at = ?4 WHERE id = ?1",
            params![conflict_id, resolution, edit.by, edit.at.as_millisecond()],
        )?;
        tx.commit()?;
        Ok(())
    }

    /// Approves the draft as a new version. An unchanged draft keeps the version it has.
    pub fn publish(&self, skill_id: &str, note: Option<&str>) -> Result<Published> {
        let author = self.author();
        let mut db = self.db();
        let tx = db.transaction()?;
        let skill = load(&tx, skill_id)?;
        if open_conflicts(&tx, skill_id)? > 0 {
            return Err(Error::OpenConflicts);
        }
        if let Some(missing) = missing_to_publish(&skill.draft) {
            return Err(Error::Incomplete(missing));
        }
        let hash = content_hash(&skill.draft)?;
        let latest: Option<String> = tx
            .query_row(
                "SELECT content_hash FROM skill_versions WHERE skill_id = ?1 AND version = ?2",
                params![skill_id, skill.latest_version],
                |r| r.get(0),
            )
            .optional()?;
        let created = latest.as_deref() != Some(hash.as_str());
        let version = if created { skill.latest_version + 1 } else { skill.latest_version };
        let at = now().as_millisecond();
        if created {
            tx.execute(
                "INSERT INTO skill_versions (skill_id, version, content, content_hash, approved_by, approved_at, note)
                 VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)",
                params![
                    skill_id,
                    version,
                    serde_json::to_string(&skill.draft)?,
                    hash,
                    author,
                    at,
                    note.map(str::trim).filter(|n| !n.is_empty())
                ],
            )?;
        }
        tx.execute(
            "UPDATE skills SET latest_version = ?2, published_revision = ?3, updated_at = ?4 WHERE id = ?1",
            params![skill_id, version, skill.draft_revision, at],
        )?;
        tx.commit()?;
        Ok(Published { version, created })
    }

    /// Hides a skill without deleting anything, or brings it back.
    pub fn archive_skill(&self, skill_id: &str, archived: bool) -> Result<()> {
        let at = archived.then(|| now().as_millisecond());
        let changed = self.db().execute("UPDATE skills SET archived_at = ?2 WHERE id = ?1", params![skill_id, at])?;
        if changed == 0 { Err(Error::NotFound(Entity::Skill)) } else { Ok(()) }
    }

    pub fn delete_skill(&self, skill_id: &str) -> Result<()> {
        let customer_id = load(&self.db(), skill_id)?.customer_id;
        self.db().execute("DELETE FROM skills WHERE id = ?1", [skill_id])?;
        self.remove_files(&format!("{customer_id}/{skill_id}"))
    }

    /// Finds a skill by id, by the start of its id, or by name.
    pub fn find_skill(&self, customer_id: &str, reference: &str) -> Result<SkillSummary> {
        let wanted = normalize(reference);
        let skills = self.skills(customer_id)?;
        let mut matches = skills.iter().filter(|s| s.id == wanted || normalize(&s.name) == wanted);
        if let Some(found) = matches.next() {
            return Ok(found.clone());
        }
        // Ids start with the time, so the end is the part that tells them apart.
        let mut partial =
            skills.iter().filter(|s| wanted.len() >= 4 && (s.id.starts_with(&wanted) || s.id.ends_with(&wanted)));
        match (partial.next(), partial.next()) {
            (Some(found), None) => Ok(found.clone()),
            _ => Err(Error::NotFound(Entity::Skill)),
        }
    }
}
