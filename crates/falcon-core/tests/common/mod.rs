#![allow(dead_code, clippy::unwrap_used)]
//! A model that says exactly what a test tells it to.

use std::collections::VecDeque;
use std::sync::{Arc, Mutex};

use async_trait::async_trait;
use falcon_core::{Error, Falcon, Home, Locale, Mode, Model, NewSession, Person, Request, Result, Speech};
use serde_json::{Value, json};
use tempfile::TempDir;

#[derive(Default)]
pub struct Script {
    replies: Mutex<VecDeque<Result<Value, u16>>>,
    pub requests: Mutex<Vec<Request>>,
    pub heard: Mutex<Option<Vec<Speech>>>,
}

impl Script {
    pub fn next(&self, reply: Value) -> &Self {
        self.replies.lock().unwrap().push_back(Ok(reply));
        self
    }
    pub fn fail(&self, status: u16) -> &Self {
        self.replies.lock().unwrap().push_back(Err(status));
        self
    }
    pub fn last_request(&self) -> Request {
        self.requests.lock().unwrap().last().unwrap().clone()
    }
    pub fn calls(&self) -> usize {
        self.requests.lock().unwrap().len()
    }
}

#[async_trait]
impl Model for Script {
    async fn complete(&self, request: &Request) -> Result<String> {
        self.requests.lock().unwrap().push(request.clone());
        match self.replies.lock().unwrap().pop_front() {
            Some(Ok(value)) => Ok(value.to_string()),
            Some(Err(status)) => Err(Error::Provider { status, detail: "scripted".into() }),
            None => panic!("no reply left for `{}`", request.task),
        }
    }
    fn can_transcribe(&self) -> bool {
        self.heard.lock().unwrap().is_some()
    }
    async fn transcribe(&self, _audio: Vec<u8>, _name: &str, _locale: Locale) -> Result<Vec<Speech>> {
        self.heard.lock().unwrap().clone().ok_or(Error::NoTranscription)
    }
}

pub struct World {
    pub falcon: Falcon,
    pub script: Arc<Script>,
    pub customer: String,
    pub dir: TempDir,
}

pub fn world() -> World {
    let dir = tempfile::tempdir().unwrap();
    let script = Arc::new(Script::default());
    let falcon = Falcon::with_model(Home::at(dir.path().join("archive")), script.clone()).unwrap();
    falcon.update_settings(|s| s.author = "Luca".into()).unwrap();
    let customer = falcon.create_customer("Rossi Impianti").unwrap().id;
    World { falcon, script, customer, dir }
}

pub fn goal(text: &str) -> NewSession {
    NewSession {
        goal: text.into(),
        mode: Mode::Explain,
        person: Person { name: "Maria".into(), role: "Dispatcher".into() },
        locale: Locale::En,
        skill_id: None,
    }
}

/// An interview reply. `change` edits an otherwise empty proposal.
pub fn turn(reply: &str, finished: bool, change: impl FnOnce(&mut Value)) -> Value {
    let mut proposal = json!({
        "name": "", "purpose": "", "trigger": "", "inputs": [], "steps": [], "rules": [], "exceptions": [],
        "tools": [], "human_only_steps": [], "expected_output": "", "open_questions": []
    });
    change(&mut proposal);
    json!({ "proposal": proposal, "reply": reply, "finished": finished })
}

pub fn rule(id: &str, condition: &str, decision: &str, status: &str, evidence: &[&str]) -> Value {
    json!({ "id": id, "condition": condition, "decision": decision, "status": status, "evidence": evidence,
            "check": null, "outcome_code": null })
}

pub fn step(id: &str, instruction: &str, status: &str, evidence: &[&str]) -> Value {
    json!({ "id": id, "instruction": instruction, "status": status, "evidence": evidence, "requires_tool": null })
}

/// A published skill with one checkable rule and one that is not.
pub async fn published(w: &World) -> String {
    let session = w.falcon.start_session(&w.customer, goal("Handle urgent calls")).unwrap();
    w.script.next(turn("Is that right?", true, |p| {
        p["purpose"] = json!("Send the right technician");
        p["trigger"] = json!("A customer calls");
        p["inputs"] = json!([{ "name": "contract", "description": "Level", "required": true }]);
        p["steps"] = json!([step("s1", "Open the customer record", "confirmed", &["E1"])]);
        p["rules"] = json!([
            { "id": "r1", "condition": "the contract is Gold", "decision": "send now", "status": "confirmed", "evidence": ["E1"],
              "check": { "input": "contract", "operator": "equals", "value": "gold" }, "outcome_code": "SEND_NOW" },
            rule("r2", "there is no contract", "ask the manager", "confirmed", &["E1"])
        ]);
        p["human_only_steps"] = json!([{ "id": "h1", "text": "Call the customer back", "status": "confirmed", "evidence": ["E1"] }]);
    }));
    w.falcon.reply(&session.id).await.unwrap();
    w.falcon.publish(&session.skill_id, None).unwrap();
    session.skill_id
}
