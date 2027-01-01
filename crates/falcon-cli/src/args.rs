use std::path::PathBuf;

use clap::{Args, Parser, Subcommand, ValueEnum};

/// Learn how a job is really done, and turn it into a skill people approve.
#[derive(Debug, Parser)]
#[command(name = "falcon", version, after_help = EXIT_CODES)]
pub struct Cli {
    /// Print one JSON value on stdout and never ask questions
    #[arg(long, global = true)]
    pub json: bool,
    /// Language of messages and of new interviews
    #[arg(long, global = true, value_name = "it|en")]
    pub lang: Option<Lang>,
    /// Archive directory
    #[arg(long, global = true, env = "FALCON_HOME", value_name = "DIR")]
    pub home: Option<PathBuf>,
    /// Customer to work on, by name or id
    #[arg(long, global = true, value_name = "CUSTOMER")]
    pub customer: Option<String>,
    #[command(subcommand)]
    pub command: Command,
}

const EXIT_CODES: &str =
    "Exit codes: 0 ok, 1 failure, 2 usage, 3 setup (key, model, consent, devices), 4 not found, 5 conflict";

#[derive(Debug, Clone, Copy, ValueEnum)]
pub enum Lang {
    It,
    En,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, ValueEnum)]
pub enum ProviderArg {
    Openai,
    #[value(alias = "claude")]
    Anthropic,
}

#[derive(Debug, Subcommand)]
pub enum Command {
    /// Set up key, model, consent and the first customer
    Init(InitArgs),
    /// Check that everything Falcon needs is there
    Doctor {
        /// Also ask the AI provider whether the key works
        #[arg(long)]
        online: bool,
    },
    /// List the models your key can use, or choose one
    Models {
        /// Model to use from now on
        #[arg(long, value_name = "MODEL")]
        set: Option<String>,
        #[arg(long)]
        provider: Option<ProviderArg>,
    },
    /// Start an interview about an activity
    Teach(TeachArgs),
    /// Continue an interview, finishing the files left halfway
    Resume {
        /// Interview id, the most recent one when missing
        session: Option<String>,
        /// Answer without opening a conversation
        #[arg(short, long)]
        message: Option<String>,
    },
    /// Record the screen while someone does the job
    Record(RecordArgs),
    /// Give files to an interview: documents, spreadsheets, audio, videos
    Import {
        #[arg(required = true)]
        files: Vec<PathBuf>,
        #[command(flatten)]
        target: Target,
    },
    /// Show what Falcon understood, and settle disagreements
    Review {
        skill: Option<String>,
        #[arg(long, value_enum, default_value_t = ReviewFormat::Readable)]
        format: ReviewFormat,
        /// Open the draft in $EDITOR
        #[arg(long)]
        edit: bool,
    },
    /// Approve the draft as a new version
    Publish {
        skill: Option<String>,
        #[arg(short, long)]
        note: Option<String>,
        #[arg(short, long)]
        yes: bool,
    },
    /// Test the published skill on a case, or on a CSV of past cases
    Test {
        skill: Option<String>,
        #[command(flatten)]
        case: CaseArgs,
        /// Decision you expect: the test passes or fails on its own
        #[arg(short, long, value_name = "DECISION")]
        expect: Option<String>,
        /// CSV with a column per input, plus `decision` and optionally `case` and `name`
        #[arg(long, value_name = "CSV", conflicts_with_all = ["case", "case_file", "input", "expect"])]
        cases: Option<PathBuf>,
    },
    /// Say whether a test result is right
    Judge {
        test: String,
        verdict: Verdict,
        /// What should have happened: opens an interview that corrects the draft
        #[arg(short, long)]
        correction: Option<String>,
    },
    /// Apply the published skill to a case without saving anything
    Run {
        skill: Option<String>,
        #[command(flatten)]
        case: CaseArgs,
    },
    /// Export an approved version
    Export {
        skill: Option<String>,
        #[arg(long)]
        version: Option<i64>,
        #[arg(long, value_enum, default_value_t = FormatArg::Zip)]
        format: FormatArg,
        /// File or directory; `-` writes to stdout
        #[arg(short, long, default_value = ".")]
        out: PathBuf,
        /// Include the text of the evidence, which may be confidential
        #[arg(long)]
        include_excerpts: bool,
    },
    /// List, archive, restore, delete or bring in skills
    Skills {
        #[command(subcommand)]
        action: Option<SkillsAction>,
    },
    /// Versions and changes of a skill
    History { skill: Option<String> },
    /// List, show or delete interviews
    Sessions {
        #[command(subcommand)]
        action: Option<SessionsAction>,
    },
    /// List, create, choose, rename or delete customers
    #[command(alias = "workspace")]
    Customer {
        #[command(subcommand)]
        action: Option<CustomerAction>,
    },
    /// Show where the archive is, move it, or use another one
    Archive {
        #[command(subcommand)]
        action: Option<ArchiveAction>,
    },
    /// Delete screenshots and audio past the retention period
    Cleanup,
}

#[derive(Debug, Args)]
pub struct InitArgs {
    #[arg(long)]
    pub provider: Option<ProviderArg>,
    /// Read the key from stdin instead of asking for it
    #[arg(long)]
    pub key_stdin: bool,
    #[arg(long)]
    pub model: Option<String>,
    /// Allow texts and screenshots to be sent to the AI provider
    #[arg(long)]
    pub approve: bool,
    /// Your name, written next to approvals
    #[arg(long)]
    pub name: Option<String>,
}

#[derive(Debug, Args)]
pub struct TeachArgs {
    /// The activity, for example "Handle an urgent call"; `-` reads it from stdin
    pub goal: Option<String>,
    /// Add to this skill instead of creating one
    #[arg(short, long)]
    pub skill: Option<String>,
    #[command(flatten)]
    pub person: PersonArgs,
}

#[derive(Debug, Args)]
pub struct PersonArgs {
    /// Name of who is interviewed
    #[arg(long, default_value = "")]
    pub person: String,
    /// What they do, for example "dispatcher"
    #[arg(long, default_value = "")]
    pub role: String,
}

#[derive(Debug, Args)]
pub struct Target {
    /// Interview to add to
    #[arg(long, conflicts_with_all = ["goal", "skill"])]
    pub session: Option<String>,
    /// What this is about, for a new interview
    #[arg(short, long)]
    pub goal: Option<String>,
    /// Skill to add to
    #[arg(short, long)]
    pub skill: Option<String>,
    #[command(flatten)]
    pub person: PersonArgs,
}

#[derive(Debug, Args)]
pub struct RecordArgs {
    #[command(flatten)]
    pub target: Target,
    /// Stop after this many seconds
    #[arg(short, long, value_name = "SECONDS", value_parser = clap::value_parser!(u64).range(1..))]
    pub duration: Option<u64>,
    /// Also record the microphone
    #[arg(long)]
    pub mic: bool,
    /// The people in the room agree to be recorded
    #[arg(short, long)]
    pub yes: bool,
}

#[derive(Debug, Args)]
pub struct CaseArgs {
    /// The case, in plain words
    #[arg(short, long)]
    pub case: Option<String>,
    #[arg(long, conflicts_with = "case")]
    pub case_file: Option<PathBuf>,
    /// A known value, repeatable
    #[arg(short, long, value_name = "NAME=VALUE", value_parser = pair)]
    pub input: Vec<(String, String)>,
    #[arg(long, value_name = "N")]
    pub skill_version: Option<i64>,
    /// Judge the case as if today were this day (YYYY-MM-DD)
    #[arg(long, value_name = "DAY")]
    pub as_of: Option<jiff::civil::Date>,
}

fn pair(text: &str) -> Result<(String, String), String> {
    let (name, value) = text.split_once('=').ok_or("expected NAME=VALUE")?;
    Ok((name.trim().to_owned(), value.trim().to_owned()))
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, ValueEnum)]
pub enum ReviewFormat {
    Readable,
    Markdown,
    Json,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, ValueEnum)]
pub enum FormatArg {
    Md,
    Json,
    Zip,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, ValueEnum)]
pub enum Verdict {
    Pass,
    Fail,
}

#[derive(Debug, Subcommand)]
pub enum SkillsAction {
    List,
    Archive {
        skill: String,
    },
    Restore {
        skill: String,
    },
    Delete {
        skill: String,
        #[arg(short, long)]
        yes: bool,
    },
    /// Create a skill from an exported skill.json
    Import {
        file: PathBuf,
    },
}

#[derive(Debug, Subcommand)]
pub enum SessionsAction {
    List,
    Show {
        session: String,
    },
    Delete {
        session: String,
        #[arg(short, long)]
        yes: bool,
    },
}

#[derive(Debug, Subcommand)]
pub enum CustomerAction {
    List,
    #[command(alias = "create")]
    Add {
        name: String,
    },
    Use {
        customer: String,
    },
    Rename {
        customer: String,
        name: String,
    },
    /// Put a customer in a category, created when it does not exist
    Category {
        customer: String,
        #[arg(required_unless_present = "none")]
        category: Option<String>,
        /// Take the customer out of its category
        #[arg(long, conflicts_with = "category")]
        none: bool,
    },
    Delete {
        customer: String,
        #[arg(short, long)]
        yes: bool,
    },
}

#[derive(Debug, Subcommand)]
pub enum ArchiveAction {
    Show,
    /// Copy the archive to another folder, check the copy and use it from now on
    Move {
        folder: PathBuf,
        #[arg(short, long)]
        yes: bool,
    },
    /// Use the archive that is already in a folder
    Use {
        folder: PathBuf,
    },
}
