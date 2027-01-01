#![allow(clippy::unwrap_used)]
mod common;

use common::{goal, rule, step, turn, world};
use falcon_core::skill::{Section, Status};
use falcon_core::{Error, Missing, Resolution, Role, SkillStatus, Topic};
use serde_json::json;

#[tokio::test]
async fn an_answer_becomes_a_claim_with_its_evidence() {
    let w = world();
    let session =
        w.falcon.start_session(&w.customer, goal("Handle urgent calls\nI look at the contract first")).unwrap();
    w.script.next(turn("When is a call urgent?", false, |p| {
        p["steps"] = json!([step("s1", "Look at the contract", "confirmed", &["E1", "E99"])]);
    }));
    let reply = w.falcon.reply(&session.id).await.unwrap();
    assert_eq!(reply.text, "When is a call urgent?");

    let skill = w.falcon.skill(&session.skill_id).unwrap();
    assert_eq!(skill.draft.name, "Handle urgent calls");
    assert_eq!(skill.status, SkillStatus::Draft);
    let claim = &skill.draft.steps[0];
    assert_eq!(claim.status, Status::Confirmed);
    assert_eq!(claim.evidence_ids.len(), 1, "invented evidence is dropped");
    assert_eq!(skill.evidence[0].person, "Maria");
    assert!(skill.evidence[0].excerpt.as_deref().unwrap().contains("contract first"));

    assert!(Topic::Steps.covered(&skill.draft));
    assert!(!Topic::Rules.covered(&skill.draft));
}

#[tokio::test]
async fn the_model_sees_aliases_and_never_real_ids() {
    let w = world();
    let session = w.falcon.start_session(&w.customer, goal("Handle calls")).unwrap();
    w.script.next(turn("Next?", false, |p| p["steps"] = json!([step("s1", "Answer", "confirmed", &["E1"])])));
    w.falcon.reply(&session.id).await.unwrap();
    w.script.next(turn("And then?", false, |_| {}));
    w.falcon.say(&session.id, "Then I write it down").await.unwrap();

    let request = w.script.last_request();
    let evidence = w.falcon.skill(&session.skill_id).unwrap().draft.steps[0].evidence_ids[0].clone();
    assert!(!request.system.contains(&evidence));
    assert!(request.system.contains(r#""evidence":["E1"]"#), "the draft cites the alias");
    assert_eq!(request.turns.last().unwrap().text, "[E2] Then I write it down");
    assert!(request.system.contains("Maria, whose role is: Dispatcher"));
}

#[tokio::test]
async fn a_failed_reply_keeps_what_the_person_said() {
    let w = world();
    let session = w.falcon.start_session(&w.customer, goal("Handle calls")).unwrap();
    w.script.fail(500);
    assert!(matches!(w.falcon.reply(&session.id).await, Err(Error::Provider { status: 500, .. })));
    let detail = w.falcon.session(&session.id).unwrap();
    assert_eq!(detail.messages.len(), 1);
    assert!(detail.awaits_reply());

    w.script.next(turn("Tell me more", false, |_| {}));
    w.falcon.reply(&session.id).await.unwrap();
    assert!(!w.falcon.session(&session.id).unwrap().awaits_reply());
    assert!(matches!(w.falcon.reply(&session.id).await, Err(Error::NothingToAnswer)));
}

#[tokio::test]
async fn a_reply_with_the_wrong_shape_is_sent_back_once_with_the_reason() {
    let w = world();
    let session = w.falcon.start_session(&w.customer, goal("Handle calls")).unwrap();
    w.script.next(json!({ "reply": "hello" })).next(turn("Better?", false, |_| {}));
    assert_eq!(w.falcon.reply(&session.id).await.unwrap().text, "Better?");
    assert_eq!(w.script.calls(), 2);
    assert!(w.script.last_request().turns.last().unwrap().text.contains("proposal"));
}

#[tokio::test]
async fn a_confirmed_rule_is_never_overwritten() {
    let w = world();
    let session = w.falcon.start_session(&w.customer, goal("Handle urgent calls")).unwrap();
    w.script.next(turn("Ok?", false, |p| {
        p["purpose"] = json!("Answer in time");
        p["rules"] = json!([rule("r1", "contract is Gold", "within 4 hours", "confirmed", &["E1"])]);
    }));
    w.falcon.reply(&session.id).await.unwrap();
    assert_eq!(w.falcon.publish(&session.skill_id, None).unwrap().version, 1);

    let different = || {
        turn("Which one?", false, |p| {
            p["rules"] = json!([rule("r1", "contract is Gold", "within 8 hours", "inferred", &["E2"])]);
        })
    };
    w.script.next(different());
    assert_eq!(w.falcon.say(&session.id, "The PDF says 8").await.unwrap().new_conflicts, 1);
    let skill = w.falcon.skill(&session.skill_id).unwrap();
    assert_eq!(skill.draft.rules[0].decision, "within 4 hours");
    assert_eq!(skill.status, SkillStatus::Review);
    assert!(matches!(w.falcon.publish(&skill.id, None), Err(Error::OpenConflicts)));

    let conflict = &skill.conflicts[0];
    assert_eq!(conflict.proposed.text(), "contract is Gold → within 8 hours");
    w.falcon.resolve_conflict(&conflict.id, Resolution::Replace).unwrap();
    assert!(matches!(w.falcon.resolve_conflict(&conflict.id, Resolution::Keep), Err(Error::AlreadyResolved)));
    let skill = w.falcon.skill(&skill.id).unwrap();
    assert_eq!(skill.draft.rules[0].decision, "within 8 hours");
    assert_eq!(skill.draft.rules[0].status, Status::Confirmed);
    assert_eq!(skill.draft.rules[0].edited_by.as_ref().unwrap().by, "Luca");
    assert_eq!(
        w.falcon.version(&skill.id, 1).unwrap().content.rules[0].decision,
        "within 4 hours",
        "versions never change"
    );
    assert_eq!(w.falcon.publish(&skill.id, Some("Checked")).unwrap().version, 2);
}

#[tokio::test]
async fn a_settled_disagreement_is_not_asked_again() {
    let w = world();
    let session = w.falcon.start_session(&w.customer, goal("Handle calls")).unwrap();
    w.script.next(turn("a", false, |p| p["rules"] = json!([rule("r1", "a", "b", "confirmed", &["E1"])])));
    w.falcon.reply(&session.id).await.unwrap();
    for expected in [1, 0] {
        w.script.next(turn("c", false, |p| p["rules"] = json!([rule("r1", "a", "different", "inferred", &[])])));
        assert_eq!(w.falcon.say(&session.id, "hm").await.unwrap().new_conflicts, expected);
        if let Some(c) = w.falcon.skill(&session.skill_id).unwrap().conflicts.first() {
            w.falcon.resolve_conflict(&c.id, Resolution::Keep).unwrap();
        }
    }
    assert_eq!(w.falcon.skill(&session.skill_id).unwrap().draft.rules[0].decision, "b");
}

#[tokio::test]
async fn publishing_needs_a_complete_draft_and_repeating_it_changes_nothing() {
    let w = world();
    let session = w.falcon.start_session(&w.customer, goal("Handle calls")).unwrap();
    assert!(matches!(w.falcon.publish(&session.skill_id, None), Err(Error::Incomplete(Missing::Purpose))));
    let skill = w.falcon.skill(&session.skill_id).unwrap();
    let mut draft = skill.draft.clone();
    draft.purpose = "Help".into();
    let revision = w.falcon.save_draft(&skill.id, draft.clone(), skill.draft_revision).unwrap();
    assert!(matches!(w.falcon.publish(&skill.id, None), Err(Error::Incomplete(Missing::StepsOrRules))));
    assert!(matches!(w.falcon.save_draft(&skill.id, draft.clone(), revision - 1), Err(Error::DraftChanged { .. })));

    w.script.next(turn("ok", false, |p| p["steps"] = json!([step("s1", "Answer", "inferred", &["E1"])])));
    w.falcon.reply(&session.id).await.unwrap();
    assert!(w.falcon.publish(&skill.id, None).unwrap().created);
    let again = w.falcon.publish(&skill.id, None).unwrap();
    assert_eq!((again.version, again.created), (1, false));

    w.falcon.confirm_claim(&skill.id, Section::Steps, "s1", "Maria").unwrap();
    let after = w.falcon.skill(&skill.id).unwrap();
    assert_eq!(after.draft.steps[0].status, Status::Confirmed);
    assert_eq!(after.draft.steps[0].edited_by.as_ref().unwrap().by, "Maria");
    assert_eq!(after.status, SkillStatus::Review);
}

#[tokio::test]
async fn only_what_a_person_changed_carries_their_name() {
    let w = world();
    let session = w.falcon.start_session(&w.customer, goal("Handle calls")).unwrap();
    w.script.next(turn("ok", false, |p| {
        p["steps"] = json!([step("s1", "Answer", "confirmed", &["E1"]), step("s2", "Write", "confirmed", &["E1"])]);
    }));
    w.falcon.reply(&session.id).await.unwrap();
    let skill = w.falcon.skill(&session.skill_id).unwrap();
    let mut draft = skill.draft.clone();
    draft.steps[1].instruction = "Write it in the register".into();
    draft.steps.push(falcon_core::skill::Step { id: "s3".into(), ..Default::default() });
    w.falcon.save_draft(&skill.id, draft, skill.draft_revision).unwrap();
    let steps = w.falcon.skill(&skill.id).unwrap().draft.steps;
    assert_eq!(steps.len(), 2, "the empty row is gone");
    assert!(steps[0].edited_by.is_none());
    assert_eq!(steps[1].edited_by.as_ref().unwrap().by, "Luca");
}

#[tokio::test]
async fn deleting_an_interview_leaves_a_trace_without_the_words() {
    let w = world();
    let session = w.falcon.start_session(&w.customer, goal("Secret procedure")).unwrap();
    w.script.next(turn("ok", false, |p| p["steps"] = json!([step("s1", "Do it", "confirmed", &["E1"])])));
    w.falcon.reply(&session.id).await.unwrap();
    w.falcon.delete_session(&session.id).unwrap();
    let skill = w.falcon.skill(&session.skill_id).unwrap();
    assert_eq!(skill.evidence.len(), 1);
    assert!(!skill.evidence[0].available && skill.evidence[0].excerpt.is_none());
    assert!(matches!(w.falcon.session(&session.id), Err(Error::NotFound(_))));
}

#[tokio::test]
async fn customers_do_not_share_anything() {
    let w = world();
    let session = w.falcon.start_session(&w.customer, goal("Handle calls")).unwrap();
    let other = w.falcon.create_customer("Bianchi").unwrap();
    assert!(w.falcon.skills(&other.id).unwrap().is_empty());
    assert!(w.falcon.sessions(&other.id).unwrap().is_empty());
    assert!(w.falcon.find_skill(&other.id, &session.skill_id).is_err());
    assert_eq!(w.falcon.find_skill(&w.customer, "handle CALLS").unwrap().id, session.skill_id);
    let tail = &session.skill_id[session.skill_id.len() - 6..];
    assert_eq!(w.falcon.find_skill(&w.customer, tail).unwrap().id, session.skill_id);

    w.falcon.delete_customer(&w.customer).unwrap();
    assert!(w.falcon.skill(&session.skill_id).is_err());
    assert_eq!(w.falcon.current_customer().unwrap().unwrap().id, other.id);
}

#[tokio::test]
async fn the_conversation_is_kept_in_order() {
    let w = world();
    let session = w.falcon.start_session(&w.customer, goal("Handle calls")).unwrap();
    for n in 0..3 {
        w.script.next(turn(&format!("q{n}"), n == 2, |_| {}));
        if n == 0 { w.falcon.reply(&session.id).await } else { w.falcon.say(&session.id, &format!("a{n}")).await }
            .unwrap();
    }
    let detail = w.falcon.session(&session.id).unwrap();
    let said: Vec<_> = detail.messages.iter().map(|m| (m.role, m.content.as_str())).collect();
    assert_eq!(
        said[1..],
        [(Role::Falcon, "q0"), (Role::Person, "a1"), (Role::Falcon, "q1"), (Role::Person, "a2"), (Role::Falcon, "q2")]
    );
    assert!(detail.session.finished);
}
