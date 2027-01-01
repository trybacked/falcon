//! What reaches the terminal. Results go to stdout, everything said to a person to stderr.

use std::io::{BufRead as _, IsTerminal as _, Write as _};

use anstyle::{AnsiColor, Style};
use falcon_core::Locale;
use serde::Serialize;

use crate::Failure;

pub const BOLD: Style = Style::new().bold();
pub const DIM: Style = Style::new().dimmed();
pub const GREEN: Style = AnsiColor::Green.on_default();
pub const YELLOW: Style = AnsiColor::Yellow.on_default();
pub const RED: Style = AnsiColor::Red.on_default();

pub fn paint(style: Style, text: impl std::fmt::Display) -> String {
    format!("{style}{text}{style:#}")
}

#[derive(Debug, Clone, Copy)]
pub struct Ui {
    pub json: bool,
    pub locale: Locale,
}

impl Ui {
    pub fn t<'a>(&self, it: &'a str, en: &'a str) -> &'a str {
        self.locale.pick(it, en)
    }

    pub fn interactive(&self) -> bool {
        !self.json && std::io::stdin().is_terminal()
    }

    /// The result of a command: JSON for programs, or the lines `readable` prints.
    pub fn result(&self, value: &impl Serialize, readable: impl FnOnce()) -> Result<(), Failure> {
        if self.json {
            anstream::println!("{}", serde_json::to_string_pretty(value).map_err(falcon_core::Error::from)?);
        } else {
            readable();
        }
        Ok(())
    }

    pub fn note(&self, text: impl std::fmt::Display) {
        if !self.json {
            anstream::eprintln!("{text}");
        }
    }

    pub fn done(&self, text: impl std::fmt::Display) {
        self.note(format!("{} {text}", paint(GREEN, "✔")));
    }

    /// One line typed by a person. `None` at the end of the input.
    pub fn ask(&self, question: &str) -> Result<Option<String>, Failure> {
        anstream::eprint!("{question} ");
        std::io::stderr().flush().map_err(falcon_core::Error::from)?;
        let mut line = String::new();
        let read = std::io::stdin().lock().read_line(&mut line).map_err(falcon_core::Error::from)?;
        Ok((read > 0).then(|| line.trim().to_owned()))
    }

    pub fn confirm(&self, question: &str) -> Result<bool, Failure> {
        let answer = self.ask(&format!("{question} {}", self.t("[s/N]", "[y/N]")))?.unwrap_or_default().to_lowercase();
        Ok(matches!(answer.as_str(), "y" | "yes" | "s" | "si" | "sì"))
    }

    /// Asks before something that cannot be undone. Without a terminal it needs `--yes`.
    pub fn approve(&self, question: &str, yes: bool) -> Result<(), Failure> {
        if yes || (self.interactive() && self.confirm(question)?) {
            return Ok(());
        }
        Err(Failure::Usage(if self.interactive() {
            self.t("Annullato.", "Cancelled.").into()
        } else {
            self.t("Serve --yes.", "This needs --yes.").into()
        }))
    }
}

/// The last characters of an id: the part that tells recent ones apart.
pub fn short(id: &str) -> &str {
    id.get(id.len().saturating_sub(8)..).unwrap_or(id)
}
