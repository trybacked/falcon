use std::collections::BTreeMap;

use jiff::Timestamp;
use jiff::civil::Date;
use jiff::tz::TimeZone;
use rusqlite::{OptionalExtension as _, Row, params};

use super::cases::PastCase;
use super::runner::{RunRequest, RunResult, RunStatus, run_skill};
use crate::engine::Falcon;
use crate::error::{Entity, Error, Result};
use crate::locale::Locale;
use crate::sessions::{Mode, NewSession, Person, Session, SessionKind};
use crate::skills;
use crate::store::{new_id, now, text_enum, time};

text_enum! {
    pub enum TestOutcome {
        /// Waiting for a person to judge it.
        Pending = "pending",
        Pass = "pass",
        Fail = "fail",
        NeedsInformation = "needs_information",
    }
}

#[derive(Debug, Clone, PartialEq, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SkillTest {
    pub id: String,
    pub skill_id: String,
    pub version: i64,
    /// Tests run together from one file of past cases.
    pub batch_id: Option<String>,
    pub inputs: BTreeMap<String, String>,
    pub case_text: String,
    pub expected_decision: Option<String>,
    pub expected_note: Option<String>,
    pub result: RunResult,
    pub outcome: TestOutcome,
    pub correction: Option<String>,
    pub judged_by: Option<String>,
    pub created_at: Timestamp,
}

#[derive(Debug, Clone, PartialEq, Eq, Default)]
pub struct NewTest {
    /// The latest version when missing.
    pub version: Option<i64>,
    pub inputs: BTreeMap<String, String>,
    pub case_text: String,
    /// Decides pass or fail on its own.
    pub expected_decision: Option<String>,
    pub expected_note: Option<String>,
    /// The day the case is judged from. Today when missing.
    pub as_of: Option<Date>,
}

/// What a person thinks of a result.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Judgment {
    Pass,
    Fail {
        /// What should have happened. Opens an interview that corrects the draft.
        correction: Option<String>,
    },
}

fn read(row: &Row<'_>) -> rusqlite::Result<SkillTest> {
    let json = |column: &str| row.get::<_, String>(column);
    let bad =
        |e: serde_json::Error| rusqlite::Error::FromSqlConversionFailure(0, rusqlite::types::Type::Text, e.into());
    Ok(SkillTest {
        id: row.get("id")?,
        skill_id: row.get("skill_id")?,
        version: row.get("version")?,
        batch_id: row.get("batch_id")?,
        inputs: serde_json::from_str(&json("inputs")?).map_err(bad)?,
        case_text: row.get("case_text")?,
        expected_decision: row.get("expected_decision")?,
        expected_note: row.get("expected_note")?,
        result: serde_json::from_str(&json("result")?).map_err(bad)?,
        outcome: row.get("outcome")?,
        correction: row.get("correction")?,
        judged_by: row.get("judged_by")?,
        created_at: time(row, "created_at")?,
    })
}

/// `send reminder` and `SEND_REMINDER` are the same decision.
fn code(decision: &str) -> String {
    decision.split_whitespace().collect::<Vec<_>>().join("_").to_uppercase()
}

fn outcome(result: &RunResult, expected: Option<&str>) -> TestOutcome {
    match expected {
        Some(expected) if code(expected) == code(&result.decision) => TestOutcome::Pass,
        Some(_) => TestOutcome::Fail,
        None if result.status == RunStatus::NeedsInformation => TestOutcome::NeedsInformation,
        None => TestOutcome::Pending,
    }
}

impl Falcon {
    /// Applies the published skill to a case without saving anything.
    pub async fn try_skill(&self, skill_id: &str, test: &NewTest, locale: Locale) -> Result<(i64, RunResult)> {
        let version = match test.version {
            Some(version) => version,
            None => skills::load(&self.db(), skill_id)?.latest_version,
        };
        if version < 1 {
            return Err(Error::NotPublished);
        }
        let content = self.version(skill_id, version)?.content;
        let request = RunRequest {
            inputs: test.inputs.clone(),
            case_text: test.case_text.clone(),
            as_of: test.as_of.unwrap_or_else(|| now().to_zoned(TimeZone::system()).date()),
            locale,
        };
        Ok((version, run_skill(self.model()?.as_ref(), &content, request).await?))
    }

    /// Tests the published skill on a case and keeps the result.
    pub async fn test_skill(&self, skill_id: &str, test: NewTest, locale: Locale) -> Result<SkillTest> {
        self.save_test(skill_id, test, None, locale).await
    }

    async fn save_test(&self, skill_id: &str, test: NewTest, batch: Option<&str>, locale: Locale) -> Result<SkillTest> {
        let (version, result) = self.try_skill(skill_id, &test, locale).await?;
        let expected = test.expected_decision.as_deref().map(str::trim).filter(|e| !e.is_empty()).map(code);
        let id = new_id();
        self.db().execute(
            "INSERT INTO tests (id, skill_id, version, batch_id, inputs, case_text, expected_decision, expected_note, result, outcome, created_at)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11)",
            params![
                id,
                skill_id,
                version,
                batch,
                serde_json::to_string(&result.inputs)?,
                test.case_text.trim(),
                expected,
                test.expected_note,
                serde_json::to_string(&result)?,
                outcome(&result, expected.as_deref()),
                now().as_millisecond()
            ],
        )?;
        self.skill_test(&id)
    }

    /// Replays past cases one after the other. `progress` is told after each one.
    pub async fn replay_cases(
        &self,
        skill_id: &str,
        cases: Vec<PastCase>,
        locale: Locale,
        mut progress: impl FnMut(usize, &SkillTest),
    ) -> Result<Vec<SkillTest>> {
        let batch = new_id();
        let mut tests = Vec::with_capacity(cases.len());
        for case in cases {
            let test = NewTest {
                inputs: case.inputs,
                case_text: case.text,
                expected_decision: case.expected_decision,
                expected_note: Some(case.name),
                ..NewTest::default()
            };
            let done = self.save_test(skill_id, test, Some(&batch), locale).await?;
            progress(tests.len() + 1, &done);
            tests.push(done);
        }
        Ok(tests)
    }

    pub fn skill_test(&self, id: &str) -> Result<SkillTest> {
        self.db()
            .query_row("SELECT * FROM tests WHERE id = ?1", [id], read)
            .optional()?
            .ok_or(Error::NotFound(Entity::Test))
    }

    pub fn skill_tests(&self, skill_id: &str) -> Result<Vec<SkillTest>> {
        let db = self.db();
        let mut query =
            db.prepare_cached("SELECT * FROM tests WHERE skill_id = ?1 ORDER BY created_at DESC, id DESC")?;
        Ok(query.query_map([skill_id], read)?.collect::<rusqlite::Result<_>>()?)
    }

    /// Records a judgment. A correction opens an interview on the same skill, ready for a reply.
    pub fn judge_test(&self, id: &str, judgment: Judgment, locale: Locale) -> Result<Option<Session>> {
        let test = self.skill_test(id)?;
        let (outcome, correction) = match judgment {
            Judgment::Pass => (TestOutcome::Pass, None),
            Judgment::Fail { correction } => {
                (TestOutcome::Fail, correction.map(|c| c.trim().to_owned()).filter(|c| !c.is_empty()))
            }
        };
        self.db().execute(
            "UPDATE tests SET outcome = ?2, correction = ?3, judged_by = ?4, judged_at = ?5 WHERE id = ?1",
            params![id, outcome, correction, self.author(), now().as_millisecond()],
        )?;
        let Some(correction) = correction else {
            return Ok(None);
        };
        let inputs = test.inputs.iter().map(|(k, v)| format!("{k}: {v}")).collect::<Vec<_>>().join(", ");
        let goal = [
            format!("{}: {correction}", locale.pick("Correzione", "Correction")),
            format!("{}: {inputs} {}", locale.pick("Caso", "Case"), test.case_text),
            format!("{}: {}", locale.pick("Falcon ha deciso", "Falcon decided"), test.result.decision),
        ]
        .join("\n");
        let customer = self.skill(&test.skill_id)?.customer_id;
        let new = NewSession {
            goal,
            mode: Mode::Explain,
            person: Person { name: self.author(), role: String::new() },
            locale,
            skill_id: Some(test.skill_id),
        };
        self.open_session(&customer, new, SessionKind::Correction).map(Some)
    }
}
