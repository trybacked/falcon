//! The conversation in a terminal, and the files that feed it.

use std::future::Future;
use std::path::PathBuf;
use std::time::Duration;

use falcon_core::{Error, Session, Source, SourceStatus};
use serde_json::{Value, json};

use crate::ui::{BOLD, DIM, Ui, YELLOW, paint};
use crate::{Context, Failure, Outcome, view};

/// Shows what is happening while something slow runs.
pub async fn wait<T>(ui: Ui, text: impl Fn() -> String, work: impl Future<Output = T>) -> T {
    const FRAMES: [&str; 4] = ["◐", "◓", "◑", "◒"];
    if !ui.interactive() {
        return work.await;
    }
    tokio::pin!(work);
    let mut tick = tokio::time::interval(Duration::from_millis(150));
    let mut n = 0;
    loop {
        tokio::select! {
            done = &mut work => {
                anstream::eprint!("\r\x1b[2K");
                return done;
            }
            _ = tick.tick() => {
                anstream::eprint!("\r\x1b[2K{}", paint(DIM, format!("{} {}…", FRAMES[n % FRAMES.len()], text())));
                n += 1;
            }
        }
    }
}

fn says(ui: Ui, text: &str) {
    ui.note(format!("\n{}\n{text}\n", paint(BOLD, "Falcon")));
}

/// Answers what is waiting, then talks until the person leaves. Returns the interview as JSON.
pub async fn converse(cx: &Context, session: &Session, mut message: Option<String>) -> Outcome<Value> {
    let (falcon, ui) = (&cx.falcon, cx.ui);
    let thinking = || ui.t("Penso", "Thinking").to_owned();
    if message.is_none() && falcon.session(&session.id)?.awaits_reply() {
        let reply = wait(ui, thinking, falcon.reply(&session.id)).await?;
        says(ui, &reply.text);
    } else if message.is_none()
        && let Some(last) = falcon.session(&session.id)?.last_question()
    {
        says(ui, &last.content);
    }
    loop {
        if let Some(text) = message.take() {
            let reply = wait(ui, thinking, falcon.say(&session.id, &text)).await?;
            says(ui, &reply.text);
            if reply.new_conflicts > 0 {
                let text = ui.t(
                    "Questa risposta contraddice qualcosa di già confermato: decidi con `falcon review`.",
                    "This answer contradicts something already confirmed: settle it with `falcon review`.",
                );
                ui.note(format!("{} {text}", paint(YELLOW, "!")));
            }
        }
        if !ui.interactive() {
            break;
        }
        let hint = ui.t("Tu (/mostra, /fine):", "You (/show, /done):");
        match ui.ask(&paint(DIM, hint))?.as_deref() {
            None | Some("/fine" | "/done" | "/q") => break,
            Some("/mostra" | "/show") => view::skill(ui, &falcon.skill(&session.skill_id)?.draft),
            Some("") => {}
            Some(text) => message = Some(text.to_owned()),
        }
    }
    let detail = falcon.session(&session.id)?;
    Ok(serde_json::to_value(detail).map_err(Error::from)?)
}

/// Reads one file and says how it went. A failure does not stop the others.
pub async fn read_source(cx: &Context, source: &Source) -> Outcome<bool> {
    let (falcon, ui) = (&cx.falcon, cx.ui);
    let stage = || {
        let sources = falcon.session(&source.session_id).map(|s| s.sources).unwrap_or_default();
        let current = sources.iter().find(|s| s.id == source.id).and_then(|s| s.stage);
        format!("{}: {}", source.name, view::stage(ui, current))
    };
    match wait(ui, stage, falcon.process_source(&source.id)).await {
        Ok(reply) => {
            ui.done(&source.name);
            if let Some(reply) = reply {
                says(ui, &reply.text);
            }
            Ok(true)
        }
        // Nothing would work without a key: no point in trying the next file.
        Err(e @ (Error::MissingKey | Error::MissingModel | Error::ConsentRequired)) => Err(e.into()),
        Err(e) => {
            ui.note(format!("{} {}: {}", paint(YELLOW, "!"), source.name, e.message(ui.locale)));
            Ok(false)
        }
    }
}

/// Adds files to an interview, reads them, and continues the conversation.
pub async fn give_files(cx: &Context, session: &Session, files: &[PathBuf]) -> Outcome {
    let sources = files.iter().map(|f| cx.falcon.add_file(&session.id, f)).collect::<Result<Vec<_>, _>>()?;
    read_and_talk(cx, session, &sources).await
}

pub async fn read_and_talk(cx: &Context, session: &Session, sources: &[Source]) -> Outcome {
    let mut all = true;
    for source in sources {
        all &= read_source(cx, source).await?;
    }
    let mut talk = json!(null);
    if all {
        talk = converse(cx, session, None).await?;
    } else if cx.ui.json {
        talk = serde_json::to_value(cx.falcon.session(&session.id)?).map_err(Error::from)?;
    }
    cx.ui.result(&talk, || crate::commands::next_step(cx.ui, session))?;
    let failed = cx.falcon.session(&session.id)?.sources.iter().any(|s| s.status == SourceStatus::Failed);
    if failed && !all { Err(Failure::Reported(1)) } else { Ok(()) }
}
