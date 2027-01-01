use std::collections::BTreeMap;
use std::io::{IsTerminal as _, Read as _, Write as _};
use std::path::{Path, PathBuf};
use std::time::Duration;

use falcon_core::capture::{self, CaptureOptions, Recorder};
use falcon_core::nous::{Judgment, NewTest, RunResult, RunStatus, SkillTest, TestOutcome, read_cases};
use falcon_core::skill::{SkillContent, render};
use falcon_core::{
    Destination, Entity, Error, ExportFormat, Falcon, KeySource, Look, Mode, NewSession, Person, Provider, Resolution,
    Session, SkillStatus, SkillSummary,
};
use serde_json::{Value, json};

use crate::args::{
    ArchiveAction, CaseArgs, Command, CustomerAction, FormatArg, InitArgs, PersonArgs, ProviderArg, RecordArgs,
    ReviewFormat, SessionsAction, SkillsAction, Target, TeachArgs, Verdict,
};
use crate::ui::{BOLD, DIM, GREEN, RED, Ui, YELLOW, paint, short};
use crate::{Context, Failure, Outcome, talk, view};

pub async fn run(cx: &Context, command: Command) -> Outcome {
    match command {
        Command::Init(args) => init(cx, args).await,
        Command::Doctor { online } => doctor(cx, online).await,
        Command::Models { set, provider } => models(cx, set, provider).await,
        Command::Teach(args) => teach(cx, args).await,
        Command::Resume { session, message } => resume(cx, session, message).await,
        Command::Record(args) => record(cx, args).await,
        Command::Import { files, target } => import(cx, &files, target).await,
        Command::Review { skill, format, edit } => review(cx, skill, format, edit),
        Command::Publish { skill, note, yes } => publish(cx, skill, note, yes),
        Command::Test { skill, case, expect, cases } => match cases {
            Some(file) => replay(cx, skill, &file).await,
            None => test(cx, skill, case, expect).await,
        },
        Command::Judge { test, verdict, correction } => judge(cx, &test, verdict, correction).await,
        Command::Run { skill, case } => apply(cx, skill, case).await,
        Command::Export { skill, version, format, out, include_excerpts } => {
            export(cx, skill, version, format, &out, include_excerpts)
        }
        Command::Skills { action } => skills(cx, action.unwrap_or(SkillsAction::List)),
        Command::History { skill } => history(cx, skill),
        Command::Sessions { action } => sessions(cx, action.unwrap_or(SessionsAction::List)),
        Command::Customer { action } => customer(cx, action.unwrap_or(CustomerAction::List)),
        Command::Archive { action } => archive_folder(cx, action.unwrap_or(ArchiveAction::Show)),
        Command::Cleanup => cleanup(cx),
    }
}

fn provider(arg: ProviderArg) -> Provider {
    match arg {
        ProviderArg::Openai => Provider::OpenAi,
        ProviderArg::Anthropic => Provider::Anthropic,
    }
}

/// The skill named, or the one touched last.
fn pick(cx: &Context, wanted: Option<String>) -> Outcome<SkillSummary> {
    let customer = cx.customer()?;
    Ok(match wanted {
        Some(wanted) => cx.falcon.find_skill(&customer.id, &wanted)?,
        None => cx
            .falcon
            .skills(&customer.id)?
            .into_iter()
            .find(|s| s.status != SkillStatus::Archived)
            .ok_or(Error::NotFound(Entity::Skill))?,
    })
}

fn stdin_text() -> Outcome<String> {
    let mut text = String::new();
    std::io::stdin().read_to_string(&mut text).map_err(Error::from)?;
    Ok(text.trim().to_owned())
}

pub fn next_step(ui: Ui, session: &Session) {
    ui.note(format!(
        "\n{}  falcon resume {}\n{}  falcon review {}",
        ui.t("Per continuare:   ", "To continue:   "),
        short(&session.id),
        ui.t("Per vedere la bozza:", "To see the draft:"),
        short(&session.skill_id)
    ));
}

async fn init(cx: &Context, args: InitArgs) -> Outcome {
    let (falcon, ui) = (&cx.falcon, cx.ui);
    if falcon.customers()?.is_empty() {
        let suggested = ui.t("Primo cliente", "First customer");
        let asked = if ui.interactive() { ui.ask(ui.t("Nome del cliente:", "Customer name:"))? } else { None };
        falcon.create_customer(asked.filter(|n| !n.is_empty()).as_deref().unwrap_or(suggested))?;
    }
    let chosen = match args.provider {
        Some(arg) => provider(arg),
        None if ui.interactive() && falcon.key_source(falcon.settings().provider).is_none() => {
            let answer =
                ui.ask(ui.t("Fornitore AI, openai o claude:", "AI provider, openai or claude:"))?.unwrap_or_default();
            Provider::parse(&answer).unwrap_or_default()
        }
        None => falcon.settings().provider,
    };
    let key = if args.key_stdin {
        Some(stdin_text()?)
    } else if ui.interactive() && falcon.key_source(chosen).is_none() {
        let question = format!("{} {}: ", ui.t("Chiave", "Key for"), chosen.label());
        Some(rpassword::prompt_password(question).map_err(Error::from)?)
    } else {
        None
    };
    if let Some(key) = key.filter(|k| !k.trim().is_empty()) {
        falcon.set_key(chosen, Some(&key))?;
    }
    falcon.update_settings(|s| {
        s.provider = chosen;
        s.locale = Some(ui.locale);
        if let Some(name) = args.name {
            s.author = name;
        }
        if let Some(model) = args.model {
            s.models.insert(chosen, model);
        }
        s.consent |= args.approve;
    })?;
    if ui.interactive() && falcon.key_source(chosen).is_some() {
        if falcon.settings().model().is_none() {
            choose_model(cx, chosen).await?;
        }
        if !falcon.settings().consent {
            let question = ui.t(
                "Falcon invia al fornitore AI risposte, documenti e schermate delle interviste. Va bene?",
                "Falcon sends interview answers, documents and screenshots to the AI provider. Is that all right?",
            );
            let agreed = ui.confirm(question)?;
            falcon.update_settings(|s| s.consent = agreed)?;
        }
    }
    let settings = falcon.settings();
    let problem = falcon.ai_problem().map(|e| e.message(ui.locale));
    let report = json!({
        "home": falcon.home().root(), "provider": settings.provider, "model": settings.model(),
        "consent": settings.consent, "ready": problem.is_none(), "problem": problem,
    });
    ui.result(&report, || match &problem {
        None => ui.done(ui.t("Falcon è pronto. Prova: falcon teach", "Falcon is ready. Try: falcon teach")),
        Some(problem) => ui.note(format!("{} {problem}", paint(YELLOW, "!"))),
    })
}

async fn choose_model(cx: &Context, chosen: Provider) -> Outcome {
    let (falcon, ui) = (&cx.falcon, cx.ui);
    let offered = talk::wait(
        ui,
        || ui.t("Chiedo i modelli", "Asking for the models").into(),
        falcon.available_models(chosen, None),
    )
    .await?;
    for (n, m) in offered.iter().enumerate().take(20) {
        ui.note(format!("{:>3}  {}", n + 1, m.name));
    }
    let answer = ui.ask(ui.t("Modello (numero o nome):", "Model (number or name):"))?.unwrap_or_default();
    let model =
        answer.parse::<usize>().ok().and_then(|n| offered.get(n.checked_sub(1)?)).map_or(answer, |m| m.id.clone());
    if !model.is_empty() {
        falcon.update_settings(|s| drop(s.models.insert(chosen, model)))?;
    }
    Ok(())
}

async fn models(cx: &Context, set: Option<String>, wanted: Option<ProviderArg>) -> Outcome {
    let (falcon, ui) = (&cx.falcon, cx.ui);
    let chosen = wanted.map_or(falcon.settings().provider, provider);
    let offered = falcon.available_models(chosen, None).await?;
    if let Some(model) = set {
        if !offered.iter().any(|m| m.id == model) {
            return Err(Failure::Usage(format!(
                "{} {model}",
                ui.t("La tua chiave non offre il modello", "Your key does not offer the model")
            )));
        }
        falcon.update_settings(|s| {
            s.provider = chosen;
            s.models.insert(chosen, model.clone());
        })?;
        return ui.result(&json!({ "provider": chosen, "model": model }), || ui.done(&model));
    }
    let current = falcon.settings().models.get(&chosen).cloned();
    ui.result(&json!({ "provider": chosen, "model": current, "available": offered }), || {
        for m in &offered {
            let mark = if Some(&m.id) == current.as_ref() { paint(GREEN, "●") } else { " ".into() };
            anstream::println!("{mark} {}", m.id);
        }
    })
}

async fn doctor(cx: &Context, online: bool) -> Outcome {
    #[derive(PartialEq)]
    enum Health {
        Good,
        Optional,
        Bad,
    }
    let (falcon, ui) = (&cx.falcon, cx.ui);
    let settings = falcon.settings();
    let mut checks = vec![(Health::Good, ui.t("Archivio", "Archive"), falcon.home().root().display().to_string())];
    checks.push(match falcon.ai_problem() {
        None => {
            (Health::Good, "AI", format!("{}, {}", settings.provider.label(), settings.model().unwrap_or_default()))
        }
        Some(e) => (Health::Bad, "AI", e.message(ui.locale)),
    });
    let speech = match falcon.key_source(Provider::OpenAi) {
        Some(_) => (Health::Good, settings.speech_model.clone()),
        None => (Health::Optional, Error::NoTranscription.message(ui.locale)),
    };
    checks.push((speech.0, ui.t("Voce", "Speech"), speech.1));
    checks.push(match capture::screens() {
        Ok(screens) if !screens.is_empty() => {
            let list: Vec<_> = screens.iter().map(|s| format!("{} {}×{}", s.name, s.width, s.height)).collect();
            (Health::Good, ui.t("Schermo", "Screen"), list.join(", "))
        }
        Ok(_) => (Health::Optional, ui.t("Schermo", "Screen"), ui.t("nessuno schermo", "no screen").into()),
        Err(e) => (Health::Optional, ui.t("Schermo", "Screen"), e.message(ui.locale)),
    });
    checks.push(if capture::has_microphone() {
        (Health::Good, ui.t("Microfono", "Microphone"), ui.t("trovato", "found").into())
    } else {
        (Health::Optional, ui.t("Microfono", "Microphone"), ui.t("non trovato", "not found").into())
    });
    checks.push(if falcon_core::can_read_videos().await {
        (Health::Good, "Video", "FFmpeg".into())
    } else {
        let text =
            ui.t("FFmpeg manca: serve solo per importare video", "FFmpeg is missing: only needed to import videos");
        (Health::Optional, "Video", text.into())
    });
    if online {
        checks.push(match falcon.available_models(settings.provider, None).await {
            Ok(models) => (
                Health::Good,
                ui.t("Connessione", "Connection"),
                format!("{} {}", models.len(), ui.t("modelli", "models")),
            ),
            Err(e) => (Health::Bad, ui.t("Connessione", "Connection"), e.message(ui.locale)),
        });
    }
    let healthy = checks.iter().all(|c| c.0 != Health::Bad);
    let list: Vec<_> = checks
        .iter()
        .map(|(health, name, detail)| {
            let status = match health {
                Health::Good => "ok",
                Health::Optional => "optional",
                Health::Bad => "missing",
            };
            json!({ "name": name, "status": status, "detail": detail })
        })
        .collect();
    ui.result(&json!({ "ok": healthy, "checks": list }), || {
        for (health, name, detail) in &checks {
            let mark = match health {
                Health::Good => paint(GREEN, "✔"),
                Health::Optional => paint(YELLOW, "!"),
                Health::Bad => paint(RED, "✖"),
            };
            anstream::println!("{mark} {name:<12} {detail}");
        }
        if falcon.key_source(settings.provider) == Some(KeySource::Environment) {
            ui.note(paint(
                DIM,
                ui.t("La chiave viene da una variabile d'ambiente.", "The key comes from an environment variable."),
            ));
        }
    })?;
    if healthy { Ok(()) } else { Err(Failure::Reported(3)) }
}

fn start(cx: &Context, goal: &str, mode: Mode, skill: Option<String>, person: PersonArgs) -> Outcome<Session> {
    let customer = cx.customer()?;
    let skill_id = skill.map(|s| cx.falcon.find_skill(&customer.id, &s)).transpose()?.map(|s| s.id);
    let person = Person { name: person.person, role: person.role };
    let new = NewSession { goal: goal.into(), mode, person, locale: cx.ui.locale, skill_id };
    Ok(cx.falcon.start_session(&customer.id, new)?)
}

/// Refuses early, before anything is created, when the AI cannot answer.
fn ready(cx: &Context) -> Outcome {
    cx.falcon.ai_problem().map_or(Ok(()), |e| Err(e.into()))
}

async fn teach(cx: &Context, args: TeachArgs) -> Outcome {
    ready(cx)?;
    let ui = cx.ui;
    let goal = match args.goal.as_deref() {
        Some("-") => stdin_text()?,
        Some(goal) => goal.to_owned(),
        None if ui.interactive() => {
            ui.ask(ui.t("Quale attività vuoi spiegare?", "Which activity do you want to explain?"))?.unwrap_or_default()
        }
        None => {
            return Err(Failure::Usage(ui.t("Indica l'attività.", "Say which activity.").into()));
        }
    };
    let session = start(cx, &goal, Mode::Explain, args.skill, args.person)?;
    let result = talk::converse(cx, &session, None).await?;
    ui.result(&result, || next_step(ui, &session))
}

async fn resume(cx: &Context, wanted: Option<String>, message: Option<String>) -> Outcome {
    ready(cx)?;
    let customer = cx.customer()?;
    let session = match wanted {
        Some(wanted) => cx.falcon.find_session(&customer.id, &wanted)?,
        None => cx.falcon.sessions(&customer.id)?.into_iter().next().ok_or(Error::NotFound(Entity::Session))?,
    };
    for source in cx.falcon.unread_sources(&session.id)? {
        talk::read_source(cx, &source).await?;
    }
    let result = talk::converse(cx, &session, message).await?;
    cx.ui.result(&result, || next_step(cx.ui, &session))
}

fn target(cx: &Context, target: Target, mode: Mode, fallback: &str) -> Outcome<Session> {
    if let Some(wanted) = target.session {
        return Ok(cx.falcon.find_session(&cx.customer()?.id, &wanted)?);
    }
    start(cx, target.goal.as_deref().unwrap_or(fallback), mode, target.skill, target.person)
}

async fn import(cx: &Context, files: &[PathBuf], wanted: Target) -> Outcome {
    ready(cx)?;
    for file in files {
        Falcon::check_file(file)?;
    }
    let names: Vec<_> = files.iter().filter_map(|f| f.file_name()).map(|n| n.to_string_lossy()).collect();
    let session = target(cx, wanted, Mode::Explain, &names.join(", "))?;
    talk::give_files(cx, &session, files).await
}

async fn record(cx: &Context, args: RecordArgs) -> Outcome {
    ready(cx)?;
    let (falcon, ui) = (&cx.falcon, cx.ui);
    let days = falcon.settings().retention_days;
    let consent = match ui.locale {
        falcon_core::Locale::It => format!(
            "Falcon registra tutto lo schermo e cancella le immagini dopo {days} giorni. Chi è presente è d'accordo?"
        ),
        falcon_core::Locale::En => format!(
            "Falcon records the whole screen and deletes the images after {days} days. Does everyone present agree?"
        ),
    };
    ui.approve(&consent, args.yes)?;
    let session = target(cx, args.target, Mode::Show, ui.t("Dimostrazione sullo schermo", "Screen demonstration"))?;
    let longest = u64::from(falcon.settings().max_recording_minutes) * 60;
    let max = Duration::from_secs(args.duration.unwrap_or(longest).min(longest));
    let options = CaptureOptions { screen: Some(None), microphone: args.mic, max };
    let recorder = Recorder::start(&falcon.home().recordings(), options)?;

    ui.note(ui.t("Registro. Premi Invio per finire.", "Recording. Press Enter to finish."));
    let finish = tokio::signal::ctrl_c();
    tokio::pin!(finish);
    let enter = std::io::stdin().is_terminal().then(|| {
        let (stop, stopped) = tokio::sync::oneshot::channel();
        // A plain thread: a blocked read must not keep the program alive.
        std::thread::spawn(move || {
            let _ = std::io::stdin().read_line(&mut String::new());
            let _ = stop.send(());
        });
        stopped
    });
    let enter = async {
        match enter {
            Some(stopped) => drop(stopped.await),
            None => std::future::pending().await,
        }
    };
    tokio::pin!(enter);
    let mut tick = tokio::time::interval(Duration::from_millis(250));
    while recorder.is_running() {
        tokio::select! {
            _ = &mut enter => break,
            _ = &mut finish => break,
            _ = tick.tick() => if !ui.json && std::io::stderr().is_terminal() {
                let s = recorder.elapsed().as_secs();
                anstream::eprint!("\r{} {:02}:{:02}  ", paint(RED, "●"), s / 60, s % 60);
            }
        }
    }
    let recording = recorder.stop()?;
    ui.note(format!("\n{} {}", recording.screens, ui.t("schermate diverse", "different screens")));
    let source = falcon.add_recording(&session.id, &recording)?;
    talk::read_and_talk(cx, &session, &[source]).await
}

fn review(cx: &Context, wanted: Option<String>, format: ReviewFormat, edit: bool) -> Outcome {
    let (falcon, ui) = (&cx.falcon, cx.ui);
    let id = pick(cx, wanted)?.id;
    if edit {
        edit_draft(cx, &id)?;
    }
    let skill = falcon.skill(&id)?;
    let markdown = || render::markdown(&skill.draft, &skill.id, skill.latest_version);
    let conflicts: Vec<_> = skill
        .conflicts
        .iter()
        .map(|c| json!({ "id": c.id, "section": c.section, "existing": c.existing.text(), "proposed": c.proposed.text() }))
        .collect();
    let value = json!({
        "id": skill.id, "status": skill.status, "draftRevision": skill.draft_revision, "latestVersion": skill.latest_version,
        "draft": skill.draft, "conflicts": conflicts, "evidence": skill.evidence,
    });
    match format {
        _ if ui.json => return ui.result(&value, || {}),
        ReviewFormat::Json => {
            anstream::println!("{}", serde_json::to_string_pretty(&skill.draft).map_err(Error::from)?)
        }
        ReviewFormat::Markdown => anstream::print!("{}", markdown()),
        ReviewFormat::Readable => view::skill(ui, &skill.draft),
    }
    if format == ReviewFormat::Readable && !skill.conflicts.is_empty() {
        settle(cx, &skill.conflicts)?;
    }
    Ok(())
}

fn settle(cx: &Context, conflicts: &[falcon_core::Conflict]) -> Outcome {
    let ui = cx.ui;
    for c in conflicts {
        anstream::println!(
            "\n{} {}\n  1  {}\n  2  {}",
            paint(YELLOW, "!"),
            paint(BOLD, ui.t("Due risposte diverse", "Two different answers")),
            c.existing.text(),
            c.proposed.text()
        );
        if !ui.interactive() {
            continue;
        }
        let question = ui
            .t("Quale è giusta? (1, 2, Invio per decidere dopo)", "Which one is right? (1, 2, Enter to decide later)");
        match ui.ask(question)?.as_deref() {
            Some("1") => cx.falcon.resolve_conflict(&c.id, Resolution::Keep)?,
            Some("2") => cx.falcon.resolve_conflict(&c.id, Resolution::Replace)?,
            _ => {}
        }
    }
    Ok(())
}

fn edit_draft(cx: &Context, id: &str) -> Outcome {
    let skill = cx.falcon.skill(id)?;
    let file = std::env::temp_dir().join(format!("falcon-{}.json", short(id)));
    std::fs::write(&file, serde_json::to_vec_pretty(&skill.draft).map_err(Error::from)?).map_err(Error::from)?;
    let editor = ["VISUAL", "EDITOR"].iter().find_map(|v| std::env::var(v).ok().filter(|e| !e.trim().is_empty()));
    let editor = editor.unwrap_or_else(|| if cfg!(windows) { "notepad" } else { "vi" }.into());
    let mut words = editor.split_whitespace();
    let status = std::process::Command::new(words.next().unwrap_or("vi")).args(words).arg(&file).status();
    let edited = std::fs::read(&file);
    let _ = std::fs::remove_file(&file);
    if !status.is_ok_and(|s| s.success()) {
        return Err(Failure::Usage(format!(
            "{editor}: {}",
            cx.ui.t("l'editor si è chiuso con un errore", "the editor failed")
        )));
    }
    let content: SkillContent = serde_json::from_slice(&edited.map_err(Error::from)?).map_err(Error::from)?;
    cx.falcon.save_draft(id, content, skill.draft_revision)?;
    cx.ui.done(cx.ui.t("Bozza salvata", "Draft saved"));
    Ok(())
}

fn publish(cx: &Context, wanted: Option<String>, note: Option<String>, yes: bool) -> Outcome {
    let ui = cx.ui;
    let id = pick(cx, wanted)?.id;
    let draft = cx.falcon.skill(&id)?.draft;
    if let Some(missing) = falcon_core::missing_to_publish(&draft) {
        return Err(Error::Incomplete(missing).into());
    }
    if !yes && !ui.json {
        view::skill(ui, &draft);
    }
    ui.approve(ui.t("Approvi questa versione?", "Do you approve this version?"), yes)?;
    let published = cx.falcon.publish(&id, note.as_deref())?;
    ui.result(&json!({ "skillId": id, "version": published.version, "created": published.created }), || {
        let text = if published.created {
            ui.t("Pubblicata la versione", "Published version")
        } else {
            ui.t("Nulla è cambiato dalla versione", "Nothing changed since version")
        };
        ui.done(format!("{text} {}", published.version));
    })
}

fn case(args: CaseArgs) -> Outcome<NewTest> {
    let case_text = match (args.case, args.case_file) {
        (Some(text), _) if text == "-" => stdin_text()?,
        (Some(text), _) => text,
        (None, Some(file)) => std::fs::read_to_string(file).map_err(Error::from)?,
        (None, None) => String::new(),
    };
    let inputs: BTreeMap<_, _> = args.input.into_iter().collect();
    Ok(NewTest { version: args.skill_version, inputs, case_text, as_of: args.as_of, ..NewTest::default() })
}

fn show_result(ui: Ui, r: &RunResult) {
    let status = match r.status {
        RunStatus::Completed => paint(GREEN, ui.t("deciso", "decided")),
        RunStatus::NeedsInformation => paint(YELLOW, ui.t("mancano informazioni", "information missing")),
        RunStatus::Blocked => paint(YELLOW, ui.t("bloccato: manca uno strumento", "blocked: a tool is missing")),
        RunStatus::HumanReview => paint(YELLOW, ui.t("decide una persona", "a person decides")),
    };
    anstream::println!("{} ({status})", paint(BOLD, &r.decision));
    if !r.summary.is_empty() {
        anstream::println!("{}", r.summary);
    }
    for missing in &r.missing_inputs {
        anstream::println!("  ? {missing}");
    }
    for rule in &r.rules_used {
        anstream::println!("  {}", paint(DIM, format!("{} → {}", rule.condition, rule.decision)));
    }
    if !r.output.is_empty() {
        anstream::println!("\n{}", r.output);
    }
}

fn outcome(ui: Ui, o: TestOutcome) -> String {
    match o {
        TestOutcome::Pass => paint(GREEN, ui.t("superata", "passed")),
        TestOutcome::Fail => paint(RED, ui.t("fallita", "failed")),
        TestOutcome::Pending => paint(YELLOW, ui.t("da giudicare", "to be judged")),
        TestOutcome::NeedsInformation => paint(YELLOW, ui.t("mancano informazioni", "information missing")),
    }
}

async fn test(cx: &Context, wanted: Option<String>, args: CaseArgs, expect: Option<String>) -> Outcome {
    let ui = cx.ui;
    let id = pick(cx, wanted)?.id;
    let new = NewTest { expected_decision: expect, ..case(args)? };
    let work = cx.falcon.test_skill(&id, new, ui.locale);
    let test = talk::wait(ui, || ui.t("Provo", "Testing").into(), work).await?;
    ui.result(&test, || {
        show_result(ui, &test.result);
        anstream::println!("\n{} {}", ui.t("Prova", "Test"), outcome(ui, test.outcome));
        if test.outcome == TestOutcome::Pending {
            ui.note(format!("falcon judge {} pass|fail", short(&test.id)));
        }
    })?;
    if test.outcome == TestOutcome::Fail { Err(Failure::Reported(1)) } else { Ok(()) }
}

async fn replay(cx: &Context, wanted: Option<String>, file: &Path) -> Outcome {
    let ui = cx.ui;
    let skill = pick(cx, wanted)?;
    if skill.latest_version == 0 {
        return Err(Error::NotPublished.into());
    }
    let content = cx.falcon.version(&skill.id, skill.latest_version)?.content;
    let cases = read_cases(std::fs::File::open(file).map_err(Error::from)?, &content)?;
    let total = cases.len();
    let progress = |n: usize, t: &SkillTest| {
        let name = t.expected_note.as_deref().unwrap_or_default();
        ui.note(format!("{n:>3}/{total}  {}  {name}: {}", outcome(ui, t.outcome), t.result.decision));
    };
    let tests = cx.falcon.replay_cases(&skill.id, cases, ui.locale, progress).await?;
    let count = |o| tests.iter().filter(|t| t.outcome == o).count();
    let (passed, failed) = (count(TestOutcome::Pass), count(TestOutcome::Fail));
    ui.result(&json!({ "total": total, "passed": passed, "failed": failed, "tests": tests }), || {
        anstream::println!("\n{passed}/{total} {}", ui.t("casi come nella realtà", "cases as in reality"));
    })?;
    if failed > 0 { Err(Failure::Reported(1)) } else { Ok(()) }
}

async fn judge(cx: &Context, wanted: &str, verdict: Verdict, correction: Option<String>) -> Outcome {
    let ui = cx.ui;
    if verdict == Verdict::Pass && correction.is_some() {
        return Err(Failure::Usage(ui.t("Una correzione va con `fail`.", "A correction goes with `fail`.").into()));
    }
    let customer = cx.customer()?;
    let mut found = Vec::new();
    for skill in cx.falcon.skills(&customer.id)? {
        found
            .extend(cx.falcon.skill_tests(&skill.id)?.into_iter().filter(|t| t.id == wanted || t.id.ends_with(wanted)));
    }
    let [test] = &found[..] else {
        return Err(Error::NotFound(Entity::Test).into());
    };
    let judgment = if verdict == Verdict::Pass { Judgment::Pass } else { Judgment::Fail { correction } };
    let session = cx.falcon.judge_test(&test.id, judgment, ui.locale)?;
    let Some(session) = session else {
        return ui.result(&json!({ "test": test.id, "outcome": verdict_name(verdict) }), || {
            ui.done(ui.t("Giudizio salvato", "Judgment saved"))
        });
    };
    let result = talk::converse(cx, &session, None).await?;
    ui.result(&json!({ "test": test.id, "outcome": "fail", "session": result }), || next_step(ui, &session))
}

fn verdict_name(verdict: Verdict) -> &'static str {
    if verdict == Verdict::Pass { "pass" } else { "fail" }
}

async fn apply(cx: &Context, wanted: Option<String>, args: CaseArgs) -> Outcome {
    let ui = cx.ui;
    let id = pick(cx, wanted)?.id;
    let new = case(args)?;
    let (version, result) =
        talk::wait(ui, || ui.t("Applico", "Applying").into(), cx.falcon.try_skill(&id, &new, ui.locale)).await?;
    ui.result(&json!({ "skillId": id, "version": version, "result": result }), || show_result(ui, &result))
}

fn export(
    cx: &Context,
    wanted: Option<String>,
    version: Option<i64>,
    format: FormatArg,
    out: &Path,
    excerpts: bool,
) -> Outcome {
    let ui = cx.ui;
    let id = pick(cx, wanted)?.id;
    let format = match format {
        FormatArg::Md => ExportFormat::Markdown,
        FormatArg::Json => ExportFormat::Json,
        FormatArg::Zip => ExportFormat::Zip,
    };
    let export = cx.falcon.export(&id, version, format, excerpts)?;
    if out == Path::new("-") {
        std::io::stdout().write_all(&export.bytes).map_err(Error::from)?;
        return Ok(());
    }
    let path = export.save(out)?;
    ui.result(&json!({ "skillId": id, "version": export.version, "path": path }), || ui.done(path.display()))
}

fn skills(cx: &Context, action: SkillsAction) -> Outcome {
    let (falcon, ui) = (&cx.falcon, cx.ui);
    match action {
        SkillsAction::List => {
            let list = falcon.skills(&cx.customer()?.id)?;
            ui.result(&list, || {
                if list.is_empty() {
                    ui.note(ui.t(
                        "Ancora nessuna competenza. Comincia con: falcon teach",
                        "No skills yet. Start with: falcon teach",
                    ));
                }
                for s in &list {
                    let version = if s.latest_version > 0 { format!("v{}", s.latest_version) } else { "–".into() };
                    anstream::println!(
                        "{}  {:<4} {:<12} {}",
                        paint(DIM, short(&s.id)),
                        version,
                        view::status(ui, s.status),
                        s.name
                    );
                }
            })
        }
        SkillsAction::Archive { skill } => archive(cx, skill, true),
        SkillsAction::Restore { skill } => archive(cx, skill, false),
        SkillsAction::Delete { skill, yes } => {
            let skill = pick(cx, Some(skill))?;
            let question = format!("{} «{}»?", ui.t("Elimino per sempre", "Delete forever"), skill.name);
            ui.approve(&question, yes)?;
            falcon.delete_skill(&skill.id)?;
            ui.result(&json!({ "deleted": skill.id }), || ui.done(ui.t("Eliminata", "Deleted")))
        }
        SkillsAction::Import { file } => {
            let mut value: Value =
                serde_json::from_slice(&std::fs::read(file).map_err(Error::from)?).map_err(Error::from)?;
            let content = if value["content"].is_object() { value["content"].take() } else { value };
            let id = falcon.import_skill(&cx.customer()?.id, serde_json::from_value(content).map_err(Error::from)?)?;
            ui.result(&json!({ "skillId": id }), || ui.done(short(&id)))
        }
    }
}

fn archive(cx: &Context, skill: String, archived: bool) -> Outcome {
    let id = pick(cx, Some(skill))?.id;
    cx.falcon.archive_skill(&id, archived)?;
    let text = if archived { cx.ui.t("Archiviata", "Archived") } else { cx.ui.t("Ripristinata", "Restored") };
    cx.ui.result(&json!({ "skillId": id, "archived": archived }), || cx.ui.done(text))
}

fn day(at: jiff::Timestamp) -> String {
    at.to_zoned(jiff::tz::TimeZone::system()).strftime("%Y-%m-%d %H:%M").to_string()
}

fn history(cx: &Context, wanted: Option<String>) -> Outcome {
    let ui = cx.ui;
    let id = pick(cx, wanted)?.id;
    let versions = cx.falcon.skill(&id)?.versions;
    let revisions = cx.falcon.revisions(&id)?;
    ui.result(&json!({ "skillId": id, "versions": versions, "revisions": revisions }), || {
        for v in &versions {
            let note = v.note.as_deref().unwrap_or_default();
            anstream::println!(
                "{}  {}  {}  {note}",
                paint(BOLD, format!("v{}", v.version)),
                day(v.approved_at),
                v.approved_by
            );
        }
        for r in &revisions {
            let author = r.author.as_deref().unwrap_or("Falcon");
            anstream::println!(
                "{}",
                paint(DIM, format!("  {:>3}  {}  {:<10} {author}", r.revision, day(r.created_at), r.origin.as_str()))
            );
        }
    })
}

fn sessions(cx: &Context, action: SessionsAction) -> Outcome {
    let (falcon, ui) = (&cx.falcon, cx.ui);
    let customer = cx.customer()?;
    match action {
        SessionsAction::List => {
            let list = falcon.sessions(&customer.id)?;
            ui.result(&list, || {
                for s in &list {
                    anstream::println!(
                        "{}  {}  {:<20} {}",
                        paint(DIM, short(&s.id)),
                        day(s.updated_at),
                        s.person.name,
                        s.title
                    );
                }
            })
        }
        SessionsAction::Show { session } => {
            let detail = falcon.session(&falcon.find_session(&customer.id, &session)?.id)?;
            ui.result(&detail, || {
                for m in &detail.messages {
                    let who = match m.role {
                        falcon_core::Role::Falcon => "Falcon",
                        falcon_core::Role::Person if detail.session.person.name.is_empty() => ui.t("Persona", "Person"),
                        falcon_core::Role::Person => &detail.session.person.name,
                    };
                    anstream::println!("{}\n{}\n", paint(BOLD, who), m.content);
                }
            })
        }
        SessionsAction::Delete { session, yes } => {
            let session = falcon.find_session(&customer.id, &session)?;
            ui.approve(&format!("{} «{}»?", ui.t("Elimino l'intervista", "Delete the interview"), session.title), yes)?;
            falcon.delete_session(&session.id)?;
            ui.result(&json!({ "deleted": session.id }), || ui.done(ui.t("Eliminata", "Deleted")))
        }
    }
}

fn customer(cx: &Context, action: CustomerAction) -> Outcome {
    let (falcon, ui) = (&cx.falcon, cx.ui);
    match action {
        CustomerAction::List => {
            let (list, current) = (falcon.customers()?, falcon.current_customer()?.map(|c| c.id));
            let categories = falcon.categories()?;
            ui.result(&json!({ "current": current, "customers": list, "categories": categories }), || {
                for c in &list {
                    let mark = if Some(&c.id) == current.as_ref() { paint(GREEN, "●") } else { " ".into() };
                    let category = categories.iter().find(|g| Some(&g.id) == c.category_id.as_ref());
                    anstream::println!(
                        "{mark} {}  {}  {}  {}",
                        paint(DIM, short(&c.id)),
                        c.name,
                        paint(DIM, c.skill_count),
                        paint(DIM, category.map_or("", |g| g.name.as_str()))
                    );
                }
            })
        }
        CustomerAction::Add { name } => {
            let customer = falcon.create_customer(&name)?;
            ui.result(&customer, || ui.done(&customer.name))
        }
        CustomerAction::Use { customer } => {
            let customer = falcon.select_customer(&cx.find_customer(&customer)?.id)?;
            ui.result(&customer, || ui.done(&customer.name))
        }
        CustomerAction::Rename { customer, name } => {
            let id = cx.find_customer(&customer)?.id;
            falcon.rename_customer(&id, &name)?;
            ui.result(&falcon.customer(&id)?, || ui.done(&name))
        }
        CustomerAction::Category { customer, category, .. } => {
            let customer = cx.find_customer(&customer)?;
            let category = category.map(|name| name.trim().to_owned());
            let id = match &category {
                None => None,
                Some(name) => Some(
                    match falcon.categories()?.into_iter().find(|g| g.name.to_lowercase() == name.to_lowercase()) {
                        Some(known) => known.id,
                        None => falcon.create_category(&Look { name: name.clone(), ..Look::default() })?.id,
                    },
                ),
            };
            let look = Look { name: customer.name.clone(), icon: customer.icon.clone(), hue: customer.hue.clone() };
            falcon.change_customer(&customer.id, &look, id.as_deref())?;
            ui.result(&falcon.customer(&customer.id)?, || {
                ui.done(format!("{}: {}", customer.name, category.as_deref().unwrap_or("–")));
            })
        }
        CustomerAction::Delete { customer, yes } => {
            let customer = cx.find_customer(&customer)?;
            let question = format!(
                "{} «{}» {}?",
                ui.t("Elimino per sempre", "Delete forever"),
                customer.name,
                ui.t("con tutte le sue competenze e interviste", "with all its skills and interviews")
            );
            ui.approve(&question, yes)?;
            falcon.delete_customer(&customer.id)?;
            ui.result(&json!({ "deleted": customer.id }), || ui.done(ui.t("Eliminato", "Deleted")))
        }
    }
}

fn archive_folder(cx: &Context, action: ArchiveAction) -> Outcome {
    let (falcon, ui) = (&cx.falcon, cx.ui);
    let show = |falcon: &Falcon| {
        let (folder, size) = (falcon.home().root().display().to_string(), falcon.archive_size());
        let value = json!({ "folder": folder, "files": size.files, "bytes": size.bytes });
        ui.result(&value, || anstream::println!("{folder}"))
    };
    match action {
        ArchiveAction::Show => show(falcon),
        ArchiveAction::Move { folder, yes } => {
            let to = match falcon.destination(&folder)? {
                Destination::Empty(to) => to,
                Destination::Archive(at) => {
                    return Err(Failure::Usage(format!(
                        "{} falcon archive use {:?}",
                        ui.t("Qui c'è già un archivio. Per usarlo:", "There already is an archive here. To use it:"),
                        at.display().to_string()
                    )));
                }
            };
            let question = format!(
                "{} {}? {}",
                ui.t("Sposto l'archivio in", "Move the archive to"),
                to.display(),
                ui.t("Falcon non deve essere aperto altrove.", "Falcon must not be open elsewhere.")
            );
            ui.approve(&question, yes)?;
            show(&falcon.move_archive(&to)?)
        }
        ArchiveAction::Use { folder } => match falcon.destination(&folder)? {
            Destination::Archive(at) => show(&falcon.open_archive(&at)?),
            Destination::Empty(_) => Err(Failure::Usage(
                ui.t("In questa cartella non c'è un archivio.", "There is no archive in this folder.").into(),
            )),
        },
    }
}

fn cleanup(cx: &Context) -> Outcome {
    let removed = cx.falcon.cleanup(jiff::Timestamp::now())?;
    cx.ui.result(&json!({ "removed": removed }), || {
        cx.ui.done(format!("{removed} {}", cx.ui.t("registrazioni cancellate", "recordings deleted")));
    })
}
