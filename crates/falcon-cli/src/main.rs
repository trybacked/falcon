//! Falcon from the terminal.

mod args;
mod commands;
mod talk;
mod ui;
mod view;

use std::process::ExitCode;

use clap::Parser as _;
use falcon_core::{Customer, Error, Falcon, Home, Kind, Locale};

use args::{Cli, Lang};
use ui::{RED, Ui, paint};

/// Why a command stopped.
#[derive(Debug)]
pub enum Failure {
    Falcon(Error),
    Usage(String),
    /// The command already said what went wrong.
    Reported(u8),
}

impl From<Error> for Failure {
    fn from(error: Error) -> Self {
        Self::Falcon(error)
    }
}

type Outcome<T = ()> = Result<T, Failure>;

/// What every command works with.
pub struct Context {
    pub falcon: Falcon,
    pub ui: Ui,
    customer: Option<String>,
}

impl Context {
    /// The customer named on the command line, or the one in use.
    pub fn customer(&self) -> Outcome<Customer> {
        let missing = || Failure::Falcon(Error::NotFound(falcon_core::Entity::Customer));
        match &self.customer {
            Some(wanted) => self.find_customer(wanted),
            None => self.falcon.current_customer()?.ok_or_else(missing),
        }
    }

    pub fn find_customer(&self, wanted: &str) -> Outcome<Customer> {
        let wanted = wanted.trim().to_lowercase();
        let found = self.falcon.customers()?.into_iter().find(|c| {
            c.id == wanted || c.name.to_lowercase() == wanted || (wanted.len() >= 4 && c.id.ends_with(&wanted))
        });
        found.ok_or(Failure::Falcon(Error::NotFound(falcon_core::Entity::Customer)))
    }
}

#[tokio::main]
async fn main() -> ExitCode {
    let mut cli = Cli::parse();
    let mut ui = Ui { json: cli.json, locale: falcon_core::system_locale() };
    let home = cli.home.as_ref().map_or_else(Home::locate, |h| Home::at(h.clone()));
    let mut opened = Falcon::open(home.clone());
    // The one command that helps when the archive is not where it should be.
    if let (
        Err(Error::ArchiveMissing(_)),
        args::Command::Archive { action: Some(args::ArchiveAction::Use { folder }) },
    ) = (&opened, &cli.command)
    {
        opened = falcon_core::use_folder(&home, folder).and_then(Falcon::open);
        cli.command = args::Command::Archive { action: None };
    }
    let outcome = match opened {
        Ok(falcon) => {
            // What a move left behind. If somebody still has it open, the next time.
            let _ = falcon.forget_leftover();
            ui.locale = match cli.lang {
                Some(Lang::It) => Locale::It,
                Some(Lang::En) => Locale::En,
                None => falcon.locale(),
            };
            commands::run(&Context { falcon, ui, customer: cli.customer }, cli.command).await
        }
        Err(e) => Err(e.into()),
    };
    match outcome {
        Ok(()) => ExitCode::SUCCESS,
        Err(failure) => report(ui, &failure),
    }
}

fn report(ui: Ui, failure: &Failure) -> ExitCode {
    let (code, message) = match failure {
        Failure::Reported(code) => return ExitCode::from(*code),
        Failure::Usage(message) => (2, message.clone()),
        Failure::Falcon(error) => {
            let code = match error.kind() {
                Kind::Setup => 3,
                Kind::NotFound => 4,
                Kind::Conflict => 5,
                Kind::Invalid | Kind::Provider | Kind::Internal => 1,
            };
            (code, error.message(ui.locale))
        }
    };
    if ui.json {
        anstream::eprintln!("{}", serde_json::json!({ "error": { "code": code, "message": message } }));
    } else {
        anstream::eprintln!("{} {message}", paint(RED, "✖"));
    }
    ExitCode::from(code)
}
