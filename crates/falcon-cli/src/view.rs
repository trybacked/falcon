//! Showing skills in a terminal.

use falcon_core::skill::{Check, Claim, Counts, Operator, QuestionStatus, SkillContent, Status};
use falcon_core::{SkillStatus, Stage};

use crate::ui::{BOLD, DIM, GREEN, RED, Ui, YELLOW, paint};

pub fn mark(status: Status) -> String {
    match status {
        Status::Confirmed => paint(GREEN, "●"),
        Status::Inferred => paint(YELLOW, "◐"),
        Status::Unknown => paint(RED, "○"),
    }
}

pub fn status(ui: Ui, status: SkillStatus) -> &'static str {
    match status {
        SkillStatus::Draft => ui.t_static("bozza", "draft"),
        SkillStatus::Review => ui.t_static("da rivedere", "to review"),
        SkillStatus::Published => ui.t_static("pubblicata", "published"),
        SkillStatus::Archived => ui.t_static("archiviata", "archived"),
    }
}

pub fn stage(ui: Ui, stage: Option<Stage>) -> &'static str {
    match stage {
        Some(Stage::Reading) | None => ui.t_static("Leggo il file", "Reading the file"),
        Some(Stage::Listening) => ui.t_static("Ascolto", "Listening"),
        Some(Stage::Looking) => ui.t_static("Guardo le schermate", "Looking at the screens"),
        Some(Stage::Thinking) => ui.t_static("Penso alla prossima domanda", "Thinking of the next question"),
    }
}

impl Ui {
    fn t_static(self, it: &'static str, en: &'static str) -> &'static str {
        self.locale.pick(it, en)
    }
}

pub fn counts(ui: Ui, c: Counts) -> String {
    format!(
        "{} {} {}   {} {} {}   {} {} {}",
        mark(Status::Confirmed),
        c.confirmed,
        ui.t("confermati", "confirmed"),
        mark(Status::Inferred),
        c.inferred,
        ui.t("dedotti", "deduced"),
        mark(Status::Unknown),
        c.unknown,
        ui.t("sconosciuti", "unknown"),
    )
}

fn check(ui: Ui, c: &Check) -> String {
    let value = c.value.as_deref().unwrap_or_default();
    match c.operator {
        Operator::Present => format!("{} {}", c.input, ui.t("è presente", "is present")),
        Operator::Absent => format!("{} {}", c.input, ui.t("manca", "is missing")),
        Operator::FutureDate => format!("{} {}", c.input, ui.t("è nel futuro", "is in the future")),
        Operator::PastDate => format!("{} {}", c.input, ui.t("è nel passato", "is in the past")),
        Operator::TodayDate => format!("{} {}", c.input, ui.t("è oggi", "is today")),
        Operator::Equals => format!("{} = {value}", c.input),
        Operator::NotEquals => format!("{} ≠ {value}", c.input),
    }
}

pub fn skill(ui: Ui, c: &SkillContent) {
    let heading = |it, en| anstream::println!("\n{}", paint(BOLD, ui.t(it, en)));
    let field = |it, en, text: &str| {
        let text =
            if text.trim().is_empty() { paint(DIM, ui.t("da chiarire", "to be clarified")) } else { text.to_owned() };
        anstream::println!("{:<12} {text}", ui.t(it, en));
    };
    anstream::println!("{}", paint(BOLD, &c.name));
    field("Scopo", "Purpose", &c.purpose);
    field("Quando", "When", &c.trigger);
    field("Risultato", "Result", &c.expected_output);
    if !c.inputs.is_empty() {
        heading("Informazioni necessarie", "Information needed");
        for i in &c.inputs {
            let optional = if i.required { String::new() } else { paint(DIM, ui.t(" (facoltativa)", " (optional)")) };
            anstream::println!("  {}{optional}  {}", i.name, paint(DIM, &i.description));
        }
    }
    if !c.steps.is_empty() {
        heading("Passi", "Steps");
        for (n, s) in c.steps.iter().enumerate() {
            anstream::println!("  {} {}. {}", mark(s.status), n + 1, s.instruction);
        }
    }
    if !c.rules.is_empty() {
        heading("Regole", "Rules");
        for r in &c.rules {
            anstream::println!("  {} {}", mark(r.status), r.text());
            if let Some(c) = &r.check {
                anstream::println!("      {}", paint(DIM, format!("✓ {}", check(ui, c))));
            }
        }
    }
    for (it, en, notes) in
        [("Eccezioni", "Exceptions", &c.exceptions), ("Solo una persona", "Only a person", &c.human_only_steps)]
    {
        if !notes.is_empty() {
            heading(it, en);
            for n in notes {
                anstream::println!("  {} {}", mark(n.status), n.text);
            }
        }
    }
    let open: Vec<_> = c.open_questions.iter().filter(|q| q.status != QuestionStatus::Answered).collect();
    if !open.is_empty() {
        heading("Domande aperte", "Open questions");
        for q in open {
            anstream::println!("  ? {}", q.question);
        }
    }
    anstream::println!("\n{}", counts(ui, c.counts()));
}
