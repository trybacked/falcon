//! Where the work with a customer stands, on one page.

use jiff::tz::TimeZone;
use jiff::{Timestamp, ToSpan as _};
use rusqlite::params;

use crate::engine::Falcon;
use crate::error::Result;
use crate::skills::SkillStatus;
use crate::store::{now, text_enum, time};

const DAYS: i32 = 14;

#[derive(Debug, Clone, PartialEq, Eq, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Overview {
    pub published: i64,
    /// Drafts and changed skills that nobody approved yet.
    pub to_approve: i64,
    pub conflicts: i64,
    pub tests_right: i64,
    pub tests_judged: i64,
    pub answers: i64,
    /// Answers given on each of the last days, oldest first, today included.
    pub answers_by_day: Vec<i64>,
    /// What happened, newest first.
    pub events: Vec<Event>,
}

text_enum! {
    pub enum EventKind {
        Interviewed = "interviewed",
        Published = "published",
        Tested = "tested",
        Resolved = "resolved",
    }
}

#[derive(Debug, Clone, PartialEq, Eq, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Event {
    pub kind: EventKind,
    pub at: Timestamp,
    /// Who did it. Empty when nobody said.
    pub person: String,
    pub skill_id: String,
    pub skill_name: String,
    /// Answers given, version published or tests done.
    pub number: i64,
}

impl Falcon {
    pub fn overview(&self, customer_id: &str) -> Result<Overview> {
        let skills = self.skills(customer_id)?;
        let live = || skills.iter().filter(|s| s.status != SkillStatus::Archived);
        let db = self.db();
        let (tests_right, tests_judged) = db.query_row(
            "SELECT coalesce(sum(t.outcome = 'pass'), 0), coalesce(sum(t.outcome IN ('pass', 'fail')), 0)
             FROM tests t JOIN skills s ON s.id = t.skill_id WHERE s.customer_id = ?1",
            [customer_id],
            |r| Ok((r.get(0)?, r.get(1)?)),
        )?;

        let day = |at: Timestamp| at.to_zoned(TimeZone::system()).date();
        let first = day(now()).saturating_sub((DAYS - 1).days());
        let mut answers_by_day = vec![0; DAYS as usize];
        let mut answers = 0;
        let mut query = db.prepare_cached(
            "SELECT m.created_at FROM messages m JOIN sessions n ON n.id = m.session_id JOIN skills s ON s.id = n.skill_id
             WHERE s.customer_id = ?1 AND m.role = 'person'",
        )?;
        for at in query.query_map([customer_id], |r| time(r, "created_at"))? {
            answers += 1;
            let ago = day(at?).duration_since(first).as_hours() / 24;
            if let Some(count) = usize::try_from(ago).ok().and_then(|n| answers_by_day.get_mut(n)) {
                *count += 1;
            }
        }

        // Tests made together count as one event, and so do the answers of one interview.
        let mut query = db.prepare_cached(
            "SELECT * FROM (
               SELECT 'interviewed' AS kind, max(m.created_at) AS created_at, n.person_name AS person, s.id AS skill_id, s.name, count(*) AS number
                 FROM messages m JOIN sessions n ON n.id = m.session_id JOIN skills s ON s.id = n.skill_id
                WHERE s.customer_id = ?1 AND m.role = 'person' GROUP BY n.id
               UNION ALL
               SELECT 'published', v.approved_at, v.approved_by, s.id, s.name, v.version
                 FROM skill_versions v JOIN skills s ON s.id = v.skill_id WHERE s.customer_id = ?1
               UNION ALL
               SELECT 'tested', max(t.created_at), '', s.id, s.name, count(*)
                 FROM tests t JOIN skills s ON s.id = t.skill_id WHERE s.customer_id = ?1 GROUP BY s.id, t.version, coalesce(t.batch_id, t.id)
               UNION ALL
               SELECT 'resolved', max(c.resolved_at), coalesce(c.resolved_by, ''), s.id, s.name, count(*)
                 FROM conflicts c JOIN skills s ON s.id = c.skill_id
                WHERE s.customer_id = ?1 AND c.resolved_at IS NOT NULL GROUP BY s.id, c.resolved_by
             ) ORDER BY created_at DESC LIMIT ?2",
        )?;
        let events = query
            .query_map(params![customer_id, 8], |r| {
                Ok(Event {
                    kind: r.get("kind")?,
                    at: time(r, "created_at")?,
                    person: r.get("person")?,
                    skill_id: r.get("skill_id")?,
                    skill_name: r.get("name")?,
                    number: r.get("number")?,
                })
            })?
            .collect::<rusqlite::Result<_>>()?;

        Ok(Overview {
            published: live().filter(|s| s.status == SkillStatus::Published).count() as i64,
            to_approve: live().filter(|s| s.status != SkillStatus::Published).count() as i64,
            conflicts: live().map(|s| s.open_conflicts).sum(),
            tests_right,
            tests_judged,
            answers,
            answers_by_day,
            events,
        })
    }
}
