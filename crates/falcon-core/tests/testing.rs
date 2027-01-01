#![allow(clippy::unwrap_used)]
mod common;

use std::collections::BTreeMap;
use std::io::Read as _;

use common::{goal, published, turn, world};
use falcon_core::nous::{Judgment, NewTest, RunStatus, TestOutcome, read_cases};
use falcon_core::{Error, ExportFormat, Locale, SessionKind};
use serde_json::{Value, json};

fn applied(decision: &str, rules: &[&str]) -> Value {
    json!({ "decision": decision, "summary": "s", "output": "o", "rules_used": rules, "needs_information": [] })
}

fn with(contract: &str) -> NewTest {
    NewTest { inputs: BTreeMap::from([("contract".into(), contract.into())]), ..NewTest::default() }
}

#[tokio::test]
async fn a_checkable_rule_decides_and_the_model_cannot_change_it() {
    let w = world();
    let skill = published(&w).await;
    w.script.next(applied("WAIT", &["r2"]));
    let test = w
        .falcon
        .test_skill(&skill, NewTest { expected_decision: Some("send now".into()), ..with(" GOLD ") }, Locale::En)
        .await
        .unwrap();
    assert_eq!(test.result.decision, "SEND_NOW");
    assert!(test.result.deterministic);
    assert_eq!(test.result.rules_used[0].id, "r1");
    assert_eq!(test.result.human_actions, ["Call the customer back"]);
    assert_eq!(test.outcome, TestOutcome::Pass);
    assert!(w.script.last_request().system.contains("MUST be \"SEND_NOW\""));
}

#[tokio::test]
async fn missing_information_stops_before_the_model() {
    let w = world();
    let skill = published(&w).await;
    let calls = w.script.calls();
    let test = w.falcon.test_skill(&skill, NewTest::default(), Locale::En).await.unwrap();
    assert_eq!(test.result.status, RunStatus::NeedsInformation);
    assert_eq!(test.result.missing_inputs, ["contract"]);
    assert_eq!(test.outcome, TestOutcome::NeedsInformation);
    assert_eq!(w.script.calls(), calls);
}

#[tokio::test]
async fn inputs_are_read_from_the_case() {
    let w = world();
    let skill = published(&w).await;
    w.script.next(json!({ "inputs": [{ "name": "contract", "value": "Gold" }, { "name": "invented", "value": "x" }] }));
    w.script.next(applied("SEND_NOW", &["r1"]));
    let case = NewTest { case_text: "A Gold customer called at 3".into(), ..NewTest::default() };
    let test = w.falcon.test_skill(&skill, case, Locale::En).await.unwrap();
    assert_eq!(test.inputs, BTreeMap::from([("contract".into(), "Gold".into())]));
    assert_eq!(test.outcome, TestOutcome::Pending, "a person judges when nothing was expected");
}

#[tokio::test]
async fn past_cases_are_replayed_together() {
    let w = world();
    let skill = published(&w).await;
    let content = w.falcon.version(&skill, 1).unwrap().content;
    let cases =
        read_cases("name;contract;decision\nA;Gold;SEND NOW\nB;Silver;SEND NOW\n".as_bytes(), &content).unwrap();
    w.script.next(applied("SEND_NOW", &["r1"])).next(applied("NEEDS_INFORMATION", &[]));
    let mut seen = Vec::new();
    let tests = w.falcon.replay_cases(&skill, cases, Locale::En, |n, t| seen.push((n, t.outcome))).await.unwrap();
    assert_eq!(seen, [(1, TestOutcome::Pass), (2, TestOutcome::Fail)]);
    assert!(tests[0].batch_id.is_some() && tests[0].batch_id == tests[1].batch_id);
    assert_eq!(tests[1].expected_note.as_deref(), Some("B"));
}

#[tokio::test]
async fn a_wrong_result_opens_an_interview_that_corrects_it() {
    let w = world();
    let skill = published(&w).await;
    w.script.next(applied("SEND_NOW", &["r1"]));
    let test = w.falcon.test_skill(&skill, with("Gold"), Locale::En).await.unwrap();
    let judgment = Judgment::Fail { correction: Some("Not on Sundays".into()) };
    let session = w.falcon.judge_test(&test.id, judgment, Locale::En).unwrap().unwrap();
    assert_eq!((session.kind, session.skill_id.as_str()), (SessionKind::Correction, skill.as_str()));
    w.script.next(turn("What happens on Sundays?", false, |_| {}));
    w.falcon.reply(&session.id).await.unwrap();
    assert!(w.script.last_request().turns[0].text.contains("Not on Sundays"));
    assert_eq!(w.falcon.skill_test(&test.id).unwrap().outcome, TestOutcome::Fail);
    assert!(w.falcon.judge_test(&test.id, Judgment::Pass, Locale::En).unwrap().is_none());
}

#[tokio::test]
async fn unpublished_skills_cannot_be_tested_or_exported() {
    let w = world();
    let session = w.falcon.start_session(&w.customer, goal("Handle calls")).unwrap();
    assert!(matches!(
        w.falcon.test_skill(&session.skill_id, NewTest::default(), Locale::En).await,
        Err(Error::NotPublished)
    ));
    assert!(matches!(w.falcon.export(&session.skill_id, None, ExportFormat::Zip, false), Err(Error::NotPublished)));
}

#[tokio::test]
async fn an_export_holds_the_skill_and_nothing_private() {
    let w = world();
    let skill = published(&w).await;
    let export = w.falcon.export(&skill, None, ExportFormat::Zip, false).unwrap();
    assert_eq!(export.file_name, "handle-urgent-calls-v1.zip");
    let mut zip = zip::ZipArchive::new(std::io::Cursor::new(export.bytes)).unwrap();
    let mut read = |name: &str| {
        let mut text = String::new();
        zip.by_name(name).unwrap().read_to_string(&mut text).unwrap();
        text
    };
    let (md, json) = (read("SKILL.md"), read("skill.json"));
    assert!(
        md.starts_with("---\nname: handle-urgent-calls\ndescription: \"Send the right technician\"\n---\n"),
        "{md}"
    );
    assert!(md.contains("**If** the contract is Gold **then** send now (`SEND_NOW`) _[confirmed]_"));
    let json: Value = serde_json::from_str(&json).unwrap();
    assert_eq!(json["content"]["humanOnlySteps"][0]["text"], "Call the customer back");
    assert!(json["sources"][0].get("excerpt").is_none());
    assert!(!json.to_string().contains("Maria"));

    let with_text = w.falcon.export(&skill, Some(1), ExportFormat::Json, true).unwrap();
    assert!(String::from_utf8(with_text.bytes).unwrap().contains("\"excerpt\""));
}

#[tokio::test]
async fn an_exported_skill_can_be_brought_back() {
    let w = world();
    let skill = published(&w).await;
    let json = w.falcon.export(&skill, None, ExportFormat::Json, false).unwrap().bytes;
    let mut json: Value = serde_json::from_slice(&json).unwrap();
    let content = serde_json::from_value(json["content"].take()).unwrap();
    let other = w.falcon.create_customer("Bianchi").unwrap();
    let copy = w.falcon.import_skill(&other.id, content).unwrap();
    let copy = w.falcon.skill(&copy).unwrap();
    assert_eq!(copy.draft.rules.len(), 2);
    assert!(copy.draft.evidence_ids().is_empty(), "the proof stays with the first customer");
}

#[tokio::test]
async fn the_overview_counts_what_really_happened() {
    let w = world();
    let skill = published(&w).await;
    w.script.next(applied("SEND_NOW", &["r1"]));
    let right = NewTest { expected_decision: Some("send now".into()), ..with("gold") };
    w.falcon.test_skill(&skill, right, Locale::En).await.unwrap();

    let o = w.falcon.overview(&w.customer).unwrap();
    assert_eq!((o.published, o.to_approve, o.conflicts), (1, 0, 0));
    assert_eq!((o.tests_right, o.tests_judged), (1, 1));
    assert_eq!((o.answers, o.answers_by_day.len()), (1, 14));
    assert_eq!(o.answers_by_day.last(), Some(&1));
    let kinds: Vec<_> = o.events.iter().map(|e| e.kind.as_str()).collect();
    assert!(["tested", "published", "interviewed"].iter().all(|k| kinds.contains(k)), "{kinds:?}");

    let other = w.falcon.create_customer("Bianchi").unwrap();
    assert!(w.falcon.overview(&other.id).unwrap().events.is_empty());
}
