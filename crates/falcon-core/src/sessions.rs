//! Interviews: who is talking, what was said, what was shown.

use jiff::Timestamp;
use rusqlite::{Connection, OptionalExtension as _, Row, params};

use crate::ai::Speaker;
use crate::ai::prompts::{self, InterviewTurn};
use crate::engine::Falcon;
use crate::error::{Entity, Error, Result};
use crate::evidence::{self, Aliases, EvidenceKind, NewEvidence};
use crate::locale::Locale;
use crate::skill::SkillContent;
use crate::skills::{self, Origin};
use crate::sources::Source;
use crate::store::{new_id, now, text_enum, time};

text_enum! {
    pub enum Mode {
        /// The person talks.
        Explain = "explain",
        /// The person does the job on screen.
        Show = "show",
    }
}

text_enum! {
    pub enum SessionKind {
        Teaching = "teaching",
        /// Opened by a test that went wrong.
        Correction = "correction",
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Default, serde::Serialize)]
pub struct Person {
    pub name: String,
    pub role: String,
}

#[derive(Debug, Clone, PartialEq, Eq, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Session {
    pub id: String,
    pub skill_id: String,
    pub skill_name: String,
    pub customer_id: String,
    pub title: String,
    pub mode: Mode,
    pub kind: SessionKind,
    pub locale: Locale,
    pub person: Person,
    /// The interviewer has no more questions that matter.
    pub finished: bool,
    pub created_at: Timestamp,
    pub updated_at: Timestamp,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, serde::Serialize)]
#[serde(rename_all = "lowercase")]
pub enum Role {
    Person,
    Falcon,
}

#[derive(Debug, Clone, PartialEq, Eq, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Message {
    pub id: String,
    pub role: Role,
    pub content: String,
    pub created_at: Timestamp,
}

#[derive(Debug, Clone, PartialEq, Eq, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SessionDetail {
    #[serde(flatten)]
    pub session: Session,
    pub messages: Vec<Message>,
    pub sources: Vec<Source>,
}

impl SessionDetail {
    /// The person spoke last: Falcon still owes an answer.
    pub fn awaits_reply(&self) -> bool {
        self.messages.last().is_some_and(|m| m.role == Role::Person)
    }

    pub fn last_question(&self) -> Option<&Message> {
        self.messages.iter().rev().find(|m| m.role == Role::Falcon)
    }
}

/// What starts an interview.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct NewSession {
    /// The activity, in the person's words.
    pub goal: String,
    pub mode: Mode,
    pub person: Person,
    pub locale: Locale,
    /// Adds to this skill instead of creating one.
    pub skill_id: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Reply {
    pub text: String,
    pub draft_revision: i64,
    pub new_conflicts: usize,
    pub finished: bool,
}

/// What an interview has to cover. Drives the progress shown to the person.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Topic {
    Trigger,
    Inputs,
    Steps,
    Rules,
    Exceptions,
    Output,
    Human,
}

impl Topic {
    pub const ALL: [Self; 7] =
        [Self::Trigger, Self::Inputs, Self::Steps, Self::Rules, Self::Exceptions, Self::Output, Self::Human];

    pub fn covered(self, c: &SkillContent) -> bool {
        match self {
            Self::Trigger => !c.trigger.trim().is_empty(),
            Self::Inputs => !c.inputs.is_empty(),
            Self::Steps => !c.steps.is_empty(),
            Self::Rules => !c.rules.is_empty(),
            Self::Exceptions => !c.exceptions.is_empty(),
            Self::Output => !c.expected_output.trim().is_empty(),
            Self::Human => !c.human_only_steps.is_empty(),
        }
    }
}

const SELECT: &str =
    "SELECT e.*, s.name AS skill_name, s.customer_id FROM sessions e JOIN skills s ON s.id = e.skill_id";

fn read(row: &Row<'_>) -> rusqlite::Result<Session> {
    Ok(Session {
        id: row.get("id")?,
        skill_id: row.get("skill_id")?,
        skill_name: row.get("skill_name")?,
        customer_id: row.get("customer_id")?,
        title: row.get("title")?,
        mode: row.get("mode")?,
        kind: row.get("kind")?,
        locale: Locale::from_tag(&row.get::<_, String>("locale")?),
        person: Person { name: row.get("person_name")?, role: row.get("person_role")? },
        finished: row.get("finished")?,
        created_at: time(row, "created_at")?,
        updated_at: time(row, "updated_at")?,
    })
}

pub(crate) fn load(db: &Connection, id: &str) -> Result<Session> {
    db.query_row(&format!("{SELECT} WHERE e.id = ?1"), [id], read).optional()?.ok_or(Error::NotFound(Entity::Session))
}

fn title(goal: &str) -> String {
    goal.lines().next().unwrap_or_default().trim().chars().take(80).collect()
}

/// Saves something a person said, with the evidence that lets a claim cite it.
pub(crate) fn add_message(
    db: &Connection,
    session: &Session,
    text: &str,
    kind: EvidenceKind,
    source_id: Option<&str>,
) -> Result<()> {
    let (id, at) = (new_id(), now().as_millisecond());
    db.execute(
        "INSERT INTO messages (id, session_id, role, content, created_at) VALUES (?1, ?2, 'person', ?3, ?4)",
        params![id, session.id, text, at],
    )?;
    let count: i64 =
        db.query_row("SELECT count(*) FROM messages WHERE session_id = ?1 AND role = 'person'", [&session.id], |r| {
            r.get(0)
        })?;
    evidence::add(
        db,
        &NewEvidence {
            skill_id: &session.skill_id,
            session_id: &session.id,
            source_id,
            message_id: Some(&id),
            kind,
            label: format!("message:{count}"),
            person: &session.person.name,
            excerpt: text,
            frame: None,
            timestamp_ms: None,
        },
    )?;
    db.execute("UPDATE sessions SET updated_at = ?2 WHERE id = ?1", params![session.id, at])?;
    Ok(())
}

impl Falcon {
    pub fn sessions(&self, customer_id: &str) -> Result<Vec<Session>> {
        let db = self.db();
        let mut query =
            db.prepare_cached(&format!("{SELECT} WHERE s.customer_id = ?1 ORDER BY e.updated_at DESC, e.id DESC"))?;
        Ok(query.query_map([customer_id], read)?.collect::<rusqlite::Result<_>>()?)
    }

    pub fn skill_sessions(&self, skill_id: &str) -> Result<Vec<Session>> {
        let db = self.db();
        let mut query =
            db.prepare_cached(&format!("{SELECT} WHERE s.id = ?1 ORDER BY e.updated_at DESC, e.id DESC"))?;
        Ok(query.query_map([skill_id], read)?.collect::<rusqlite::Result<_>>()?)
    }

    pub fn session(&self, id: &str) -> Result<SessionDetail> {
        let db = self.db();
        let session = load(&db, id)?;
        let mut query = db.prepare_cached("SELECT * FROM messages WHERE session_id = ?1 ORDER BY seq")?;
        let messages = query
            .query_map([id], |r| {
                let role = if r.get::<_, String>("role")? == "person" { Role::Person } else { Role::Falcon };
                Ok(Message { id: r.get("id")?, role, content: r.get("content")?, created_at: time(r, "created_at")? })
            })?
            .collect::<rusqlite::Result<_>>()?;
        Ok(SessionDetail { session, messages, sources: crate::sources::of_session(&db, id)? })
    }

    /// Finds an interview by id or by the start or end of its id.
    pub fn find_session(&self, customer_id: &str, reference: &str) -> Result<Session> {
        let wanted = reference.trim().to_lowercase();
        let mut found = self.sessions(customer_id)?.into_iter().filter(|s| {
            s.id == wanted || (wanted.len() >= 4 && (s.id.starts_with(&wanted) || s.id.ends_with(&wanted)))
        });
        match (found.next(), found.next()) {
            (Some(session), None) => Ok(session),
            _ => Err(Error::NotFound(Entity::Session)),
        }
    }

    /// Opens an interview. Nothing is sent anywhere until [`Falcon::reply`].
    pub fn start_session(&self, customer_id: &str, new: NewSession) -> Result<Session> {
        self.open_session(customer_id, new, SessionKind::Teaching)
    }

    pub(crate) fn open_session(&self, customer_id: &str, new: NewSession, kind: SessionKind) -> Result<Session> {
        let goal = new.goal.trim();
        if goal.chars().count() < 3 {
            return Err(Error::Invalid(new.locale.pick("Descrivi l'attività.", "Describe the activity.").into()));
        }
        let author = self.author();
        let mut db = self.db();
        let tx = db.transaction()?;
        let skill_id = match new.skill_id {
            Some(id) => skills::load(&tx, &id)?.id,
            None => skills::insert(&tx, customer_id, &SkillContent::named(title(goal)), &author)?,
        };
        let (id, at) = (new_id(), now().as_millisecond());
        tx.execute(
            "INSERT INTO sessions (id, skill_id, title, mode, kind, locale, person_name, person_role, created_at, updated_at)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?9)",
            params![
                id,
                skill_id,
                title(goal),
                new.mode,
                kind,
                new.locale.code(),
                new.person.name.trim(),
                new.person.role.trim(),
                at
            ],
        )?;
        let session = load(&tx, &id)?;
        let evidence = if kind == SessionKind::Correction { EvidenceKind::Correction } else { EvidenceKind::Message };
        add_message(&tx, &session, goal, evidence, None)?;
        tx.commit()?;
        Ok(session)
    }

    /// Saves what a person said. Kept even when the model cannot answer.
    pub fn add_answer(&self, session_id: &str, text: &str) -> Result<()> {
        let text = text.trim();
        let mut db = self.db();
        let tx = db.transaction()?;
        let session = load(&tx, session_id)?;
        if text.is_empty() || text.chars().count() > 20_000 {
            return Err(Error::Invalid(session.locale.pick("Scrivi una risposta.", "Write an answer.").into()));
        }
        let kind =
            if session.kind == SessionKind::Correction { EvidenceKind::Correction } else { EvidenceKind::Message };
        add_message(&tx, &session, text, kind, None)?;
        tx.commit()?;
        Ok(())
    }

    /// Falcon's answer to the last message: updates the draft and asks the next question.
    pub async fn reply(&self, session_id: &str) -> Result<Reply> {
        if !self.session(session_id)?.awaits_reply() {
            return Err(Error::NothingToAnswer);
        }
        self.turn(session_id, false).await
    }

    /// Saves an answer and replies to it.
    pub async fn say(&self, session_id: &str, text: &str) -> Result<Reply> {
        self.add_answer(session_id, text)?;
        self.turn(session_id, false).await
    }

    pub(crate) async fn turn(&self, session_id: &str, new_evidence: bool) -> Result<Reply> {
        let model = self.model()?;
        let detail = self.session(session_id)?;
        let (aliases, draft) = {
            let db = self.db();
            (Aliases::of_skill(&db, &detail.session.skill_id)?, skills::load(&db, &detail.session.skill_id)?.draft)
        };
        let history = detail
            .messages
            .iter()
            .map(|m| match m.role {
                Role::Person => (Speaker::Person, m.content.clone(), aliases.by_message.get(&m.id).cloned()),
                Role::Falcon => (Speaker::Falcon, m.content.clone(), None),
            })
            .collect();
        let outcome = prompts::interview(
            model.as_ref(),
            InterviewTurn {
                draft: draft.map_evidence(|id| aliases.to_alias.get(id).cloned()),
                history,
                evidence: aliases.views.clone(),
                new_evidence,
                mode: detail.session.mode,
                person: detail.session.person.clone(),
                locale: detail.session.locale,
            },
        )
        .await?;

        let proposal =
            outcome.proposal.map_evidence(|alias| aliases.to_id.get(alias.trim_matches(['[', ']'])).cloned());
        let origin = match (new_evidence, detail.session.kind) {
            (true, _) => Origin::Analysis,
            (false, SessionKind::Correction) => Origin::Correction,
            (false, SessionKind::Teaching) => Origin::Interview,
        };
        let (draft_revision, new_conflicts) =
            self.apply_proposal(&detail.session.skill_id, session_id, proposal, origin, &aliases.known_ids())?;
        let at = now().as_millisecond();
        let mut db = self.db();
        let tx = db.transaction()?;
        tx.execute(
            "INSERT INTO messages (id, session_id, role, content, created_at) VALUES (?1, ?2, 'falcon', ?3, ?4)",
            params![new_id(), session_id, outcome.reply, at],
        )?;
        tx.execute(
            "UPDATE sessions SET finished = ?2, updated_at = ?3 WHERE id = ?1",
            params![session_id, outcome.finished, at],
        )?;
        tx.commit()?;
        Ok(Reply { text: outcome.reply, draft_revision, new_conflicts, finished: outcome.finished })
    }

    /// Deletes an interview with its files. Claims keep a pointer that says the source is gone.
    pub fn delete_session(&self, id: &str) -> Result<()> {
        let session = {
            let mut db = self.db();
            let tx = db.transaction()?;
            let session = load(&tx, id)?;
            tx.execute("UPDATE evidence SET available = 0, excerpt = NULL, frame = NULL WHERE session_id = ?1", [id])?;
            tx.execute("DELETE FROM sessions WHERE id = ?1", [id])?;
            tx.commit()?;
            session
        };
        self.remove_files(&format!("{}/{}/{id}", session.customer_id, session.skill_id))
    }
}
