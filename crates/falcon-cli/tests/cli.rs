#![allow(clippy::unwrap_used)]
//! The `falcon` program from the outside, with a stand-in for the AI provider.

use std::path::Path;

use assert_cmd::Command;
use serde_json::{Value, json};
use wiremock::matchers::{method, path};
use wiremock::{Mock, MockServer, Request, Respond, ResponseTemplate};

/// Answers like a model that understood everything at once.
struct Provider;

impl Respond for Provider {
    fn respond(&self, request: &Request) -> ResponseTemplate {
        let body: Value = request.body_json().unwrap();
        let reply = match body["response_format"]["json_schema"]["name"].as_str().unwrap() {
            "interview" => json!({
                "reply": "What if there is no contract?", "finished": false,
                "proposal": {
                    "name": "", "purpose": "Send the right technician", "trigger": "A call arrives",
                    "inputs": [{ "name": "contract", "description": "", "required": true }],
                    "steps": [{ "id": "s1", "instruction": "Open the record", "status": "confirmed", "evidence": ["E1"], "requires_tool": null }],
                    "rules": [{ "id": "r1", "condition": "Gold", "decision": "send now", "status": "confirmed", "evidence": ["E1"],
                                "check": { "input": "contract", "operator": "equals", "value": "gold" }, "outcome_code": "SEND" }],
                    "exceptions": [], "tools": [], "human_only_steps": [], "expected_output": "", "open_questions": []
                }
            }),
            "apply" => {
                json!({ "decision": "ASK", "summary": "", "output": "Draft", "rules_used": [], "needs_information": [] })
            }
            other => panic!("unexpected task {other}"),
        };
        ResponseTemplate::new(200)
            .set_body_json(json!({ "choices": [{ "message": { "content": reply.to_string() } }] }))
    }
}

async fn provider() -> MockServer {
    let server = MockServer::start().await;
    Mock::given(method("POST")).and(path("/chat/completions")).respond_with(Provider).mount(&server).await;
    let models = json!({ "data": [{ "id": "chat-1", "created": 1 }] });
    Mock::given(path("/models")).respond_with(ResponseTemplate::new(200).set_body_json(models)).mount(&server).await;
    server
}

fn falcon(home: &Path, url: &str, args: &[&str]) -> Command {
    let mut command = Command::cargo_bin("falcon").unwrap();
    command
        .env_clear()
        .env("FALCON_HOME", home)
        .env("FALCON_OPENAI_URL", url)
        .env("PATH", std::env::var_os("PATH").unwrap());
    command.args(args);
    command
}

fn json(command: &mut Command) -> Value {
    let output = command.arg("--json").assert().success().get_output().stdout.clone();
    serde_json::from_slice(&output).unwrap()
}

#[tokio::test(flavor = "multi_thread")]
async fn from_the_first_question_to_the_exported_skill() {
    let server = provider().await;
    let (home, url) = (tempfile::tempdir().unwrap(), server.uri());
    let run = |args: &[&str]| falcon(home.path(), &url, args);

    let ready = json(
        run(&["init", "--provider", "openai", "--key-stdin", "--model", "chat-1", "--approve"])
            .write_stdin("sk-test\n"),
    );
    assert_eq!(ready["ready"], true);
    assert!(!ready.to_string().contains("sk-test"));

    let talk = json(&mut run(&["teach", "Handle urgent calls", "--person", "Maria", "--role", "dispatcher"]));
    assert_eq!(talk["messages"][1]["content"], "What if there is no contract?");
    assert_eq!(talk["person"]["name"], "Maria");
    let session = talk["id"].as_str().unwrap();
    json(&mut run(&["resume", &session[session.len() - 8..], "-m", "Then I ask the manager"]));

    run(&["review"]).assert().success().stdout(predicates::str::contains("Gold → send now"));
    run(&["export"]).assert().code(5);
    run(&["publish"]).assert().code(2);
    assert_eq!(json(&mut run(&["publish", "--yes"]))["version"], 1);

    let passed = json(&mut run(&["test", "-i", "contract=Gold", "--expect", "send"]));
    assert_eq!((passed["outcome"].as_str(), passed["result"]["deterministic"].as_bool()), (Some("pass"), Some(true)));
    let csv = home.path().join("cases.csv");
    std::fs::write(&csv, "contract;decision\nGold;SEND\nSilver;SEND\n").unwrap();
    run(&["test", "--cases", csv.to_str().unwrap()]).assert().code(1).stdout(predicates::str::contains("1/2"));

    let test = json(&mut run(&["test", "-i", "contract=Silver"]));
    assert_eq!(test["outcome"], "pending");
    let judged = json(&mut run(&["judge", test["id"].as_str().unwrap(), "fail", "-c", "Send within a day"]));
    assert_eq!(judged["session"]["kind"], "correction");

    let out = home.path().join("out");
    let exported = json(&mut run(&["export", "--out", out.to_str().unwrap()]));
    assert!(Path::new(exported["path"].as_str().unwrap()).is_file());
    run(&["export", "--format", "md", "--out", "-"])
        .assert()
        .success()
        .stdout(predicates::str::starts_with("---\nname: handle-urgent-calls"));
}

#[tokio::test(flavor = "multi_thread")]
async fn nothing_is_created_when_the_ai_cannot_answer() {
    let home = tempfile::tempdir().unwrap();
    let run = |args: &[&str]| falcon(home.path(), "http://127.0.0.1:9", args);
    json(&mut run(&["init"]));
    let error = run(&["teach", "Something", "--json"]).assert().code(3).get_output().stderr.clone();
    assert_eq!(serde_json::from_slice::<Value>(&error).unwrap()["error"]["code"], 3);
    assert_eq!(json(&mut run(&["sessions"])), json!([]));
    run(&["doctor"]).assert().code(3);
}

#[test]
fn usage_language_and_missing_things() {
    let home = tempfile::tempdir().unwrap();
    let run = |args: &[&str]| falcon(home.path(), "http://127.0.0.1:9", args);
    run(&["--help"]).assert().success();
    run(&["publish", "--nope"]).assert().code(2);
    json(&mut run(&["init"]));
    run(&["--lang", "it", "review", "missing"])
        .assert()
        .code(4)
        .stderr(predicates::str::contains("Competenza non trovata"));
    run(&["--lang", "en", "review", "missing"]).assert().code(4).stderr(predicates::str::contains("Skill not found"));
}

#[test]
fn customers_are_separate_libraries() {
    let home = tempfile::tempdir().unwrap();
    let run = |args: &[&str]| falcon(home.path(), "http://127.0.0.1:9", args);
    json(&mut run(&["init"]));
    json(&mut run(&["customer", "add", "Rossi"]));
    let file = home.path().join("skill.json");
    std::fs::write(
        &file,
        r#"{"content":{"name":"Invoices","purpose":"Pay","steps":[{"id":"s1","instruction":"Check"}]}}"#,
    )
    .unwrap();
    json(&mut run(&["skills", "import", file.to_str().unwrap()]));
    assert_eq!(json(&mut run(&["skills"])).as_array().unwrap().len(), 1);
    json(&mut run(&["customer", "add", "Bianchi"]));
    assert_eq!(json(&mut run(&["skills"])), json!([]));
    assert_eq!(json(&mut run(&["skills", "--customer", "rossi"])).as_array().unwrap().len(), 1);
    run(&["customer", "delete", "rossi"]).assert().code(2);
    json(&mut run(&["customer", "delete", "rossi", "--yes"]));
    let left = json(&mut run(&["customer"]));
    let names: Vec<_> = left["customers"].as_array().unwrap().iter().map(|c| c["name"].as_str().unwrap()).collect();
    assert_eq!(names, ["Bianchi", "First customer"]);
}

#[test]
fn a_category_is_made_when_it_is_needed() {
    let home = tempfile::tempdir().unwrap();
    let run = |args: &[&str]| falcon(home.path(), "http://127.0.0.1:9", args);
    json(&mut run(&["customer", "add", "Rossi"]));
    json(&mut run(&["customer", "add", "Bianchi"]));
    let rossi = json(&mut run(&["customer", "category", "rossi", "Logistics"]));
    let bianchi = json(&mut run(&["customer", "category", "bianchi", "logistics"]));
    assert_eq!(rossi["categoryId"], bianchi["categoryId"]);
    assert_eq!(json(&mut run(&["customer"]))["categories"].as_array().unwrap().len(), 1);
    run(&["customer", "category", "rossi"]).assert().code(2);
    assert_eq!(json(&mut run(&["customer", "category", "rossi", "--none"]))["categoryId"], Value::Null);
}

#[test]
fn the_archive_changes_folder_and_is_found_again() {
    let dir = tempfile::tempdir().unwrap();
    let run = |args: &[&str]| {
        let mut command = falcon(dir.path(), "http://127.0.0.1:9", args);
        // Here the archive is the one of the system, which can move.
        for name in ["XDG_DATA_HOME", "LOCALAPPDATA", "HOME"] {
            command.env(name, dir.path().join("system"));
        }
        command.env_remove("FALCON_HOME");
        command
    };
    json(&mut run(&["customer", "add", "Rossi"]));
    let usual = json(&mut run(&["archive"]))["folder"].clone();
    let to = dir.path().join("elsewhere");
    run(&["archive", "move", to.to_str().unwrap()]).assert().code(2);
    json(&mut run(&["archive", "move", to.to_str().unwrap(), "--yes"]));
    assert_eq!(json(&mut run(&["customer"]))["customers"][0]["name"], "Rossi");
    assert!(!Path::new(usual.as_str().unwrap()).join("falcon.db").exists(), "the old folder is emptied");

    let found = dir.path().join("found");
    std::fs::rename(&to, &found).unwrap();
    run(&["customer"]).assert().code(3);
    run(&["archive", "use", dir.path().to_str().unwrap()]).assert().code(3);
    json(&mut run(&["archive", "use", found.to_str().unwrap()]));
    assert_eq!(json(&mut run(&["customer"]))["customers"][0]["name"], "Rossi");
}
