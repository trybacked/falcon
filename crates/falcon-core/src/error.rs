//! Every failure Falcon can report, with a message for people in both languages.

use std::path::PathBuf;

use crate::locale::Locale;

pub type Result<T, E = Error> = std::result::Result<T, E>;

/// What was looked up when nothing was found.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Entity {
    Customer,
    Category,
    Skill,
    Version,
    Session,
    Source,
    Conflict,
    Test,
}

/// Coarse category, used for exit codes and to decide what a screen offers next.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Kind {
    Invalid,
    NotFound,
    Conflict,
    Setup,
    Provider,
    Internal,
}

/// What a draft still lacks before it can be published.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Missing {
    Name,
    Purpose,
    StepsOrRules,
}

#[derive(Debug, thiserror::Error)]
#[non_exhaustive]
pub enum Error {
    #[error("{0:?} not found")]
    NotFound(Entity),
    #[error("the draft changed elsewhere (now at revision {current})")]
    DraftChanged { current: i64 },
    #[error("open conflicts")]
    OpenConflicts,
    #[error("the conflict is already resolved")]
    AlreadyResolved,
    #[error("the draft lacks {0:?}")]
    Incomplete(Missing),
    #[error("no published version")]
    NotPublished,
    #[error("no API key")]
    MissingKey,
    #[error("no model chosen")]
    MissingModel,
    #[error("sending content to the AI provider was not approved")]
    ConsentRequired,
    #[error("the AI provider answered with status {status}: {detail}")]
    Provider { status: u16, detail: String },
    #[error("the AI provider is unreachable: {0}")]
    Unreachable(String),
    #[error("the model declined to answer")]
    Refused,
    #[error("the model reply was not valid: {0}")]
    InvalidReply(String),
    #[error("no message is waiting for a reply")]
    NothingToAnswer,
    #[error("unsupported file: {0}")]
    UnsupportedFile(String),
    #[error("the file is larger than {limit_mb} MB")]
    FileTooLarge { limit_mb: u64 },
    #[error("unreadable file: {0}")]
    UnreadableFile(String),
    #[error("no text could be extracted")]
    NoText,
    #[error("the recording is longer than {minutes} minutes")]
    TooLong { minutes: u64 },
    #[error("speech recognition needs an OpenAI key")]
    NoTranscription,
    #[error("no speech recognised")]
    NoSpeech,
    #[error("the file is already being processed")]
    Busy,
    #[error("{0} is not installed")]
    MissingTool(&'static str),
    #[error("recording failed: {0}")]
    Capture(String),
    #[error("the archive is not in {0}")]
    ArchiveMissing(PathBuf),
    #[error("the archive is already there")]
    SameFolder,
    #[error("FALCON_HOME decides where the archive is")]
    FixedArchive,
    #[error("the old archive is still open")]
    RestartFirst,
    #[error("invalid input: {0}")]
    Invalid(String),
    #[error("archive: {0}")]
    Database(#[from] rusqlite::Error),
    #[error("file system: {0}")]
    Io(#[from] std::io::Error),
    #[error("data format: {0}")]
    Json(#[from] serde_json::Error),
}

impl Error {
    pub fn kind(&self) -> Kind {
        match self {
            Self::NotFound(_) => Kind::NotFound,
            Self::DraftChanged { .. }
            | Self::OpenConflicts
            | Self::AlreadyResolved
            | Self::NotPublished
            | Self::Busy => Kind::Conflict,
            Self::MissingKey
            | Self::MissingModel
            | Self::ConsentRequired
            | Self::NoTranscription
            | Self::MissingTool(_)
            | Self::ArchiveMissing(_)
            | Self::FixedArchive
            | Self::RestartFirst
            | Self::Capture(_) => Kind::Setup,
            Self::Provider { .. } | Self::Unreachable(_) | Self::Refused | Self::InvalidReply(_) => Kind::Provider,
            Self::Incomplete(_)
            | Self::NothingToAnswer
            | Self::UnsupportedFile(_)
            | Self::FileTooLarge { .. }
            | Self::UnreadableFile(_)
            | Self::NoText
            | Self::TooLong { .. }
            | Self::NoSpeech
            | Self::SameFolder
            | Self::Invalid(_) => Kind::Invalid,
            Self::Database(_) | Self::Io(_) | Self::Json(_) => Kind::Internal,
        }
    }

    /// The sentence shown to a person.
    pub fn message(&self, locale: Locale) -> String {
        let t = |it: &str, en: &str| locale.pick(it, en).to_owned();
        match self {
            Self::NotFound(entity) => match entity {
                Entity::Customer => t("Cliente non trovato", "Customer not found"),
                Entity::Category => t("Categoria non trovata", "Category not found"),
                Entity::Skill => t("Competenza non trovata", "Skill not found"),
                Entity::Version => t("Versione non trovata", "Version not found"),
                Entity::Session => t("Intervista non trovata", "Interview not found"),
                Entity::Source => t("File non trovato", "File not found"),
                Entity::Conflict => t("Conflitto non trovato", "Conflict not found"),
                Entity::Test => t("Prova non trovata", "Test not found"),
            },
            Self::DraftChanged { .. } => t(
                "La bozza è cambiata nel frattempo. Ricaricala prima di salvare.",
                "The draft changed in the meantime. Reload it before saving.",
            ),
            Self::OpenConflicts => t(
                "Prima di pubblicare scegli quale versione tenere nei punti in conflitto.",
                "Before publishing, choose which version to keep where answers disagree.",
            ),
            Self::AlreadyResolved => t("Questo conflitto è già risolto.", "This conflict is already resolved."),
            Self::Incomplete(Missing::Name) => t("Dai un nome alla competenza.", "Give the skill a name."),
            Self::Incomplete(Missing::Purpose) => {
                t("Scrivi a cosa serve prima di pubblicare.", "Write what it is for before publishing.")
            }
            Self::Incomplete(Missing::StepsOrRules) => t(
                "Serve almeno un passo o una regola per pubblicare.",
                "Publishing needs at least one step or one rule.",
            ),
            Self::NotPublished => t("Pubblica prima una versione.", "Publish a version first."),
            Self::MissingKey => t(
                "Manca la chiave AI. Aggiungi una chiave OpenAI o Claude nelle impostazioni.",
                "The AI key is missing. Add an OpenAI or Claude key in the settings.",
            ),
            Self::MissingModel => t("Scegli un modello nelle impostazioni.", "Choose a model in the settings."),
            Self::ConsentRequired => t(
                "Falcon può inviare testi e schermate al fornitore AI solo dopo il tuo consenso, nelle impostazioni.",
                "Falcon sends text and screenshots to the AI provider only after your consent, in the settings.",
            ),
            Self::Provider { status: 401 | 403, .. } => t(
                "Il fornitore AI ha rifiutato la chiave. Controllala nelle impostazioni.",
                "The AI provider refused the key. Check it in the settings.",
            ),
            Self::Provider { status: 429, .. } => t(
                "Il fornitore AI ha raggiunto il limite della tua chiave. Riprova tra poco.",
                "Your key reached the AI provider's limit. Try again shortly.",
            ),
            Self::Provider { status, detail } => {
                format!(
                    "{} {status}: {detail}",
                    t("Il fornitore AI ha risposto con errore", "The AI provider answered with error")
                )
            }
            Self::Unreachable(_) => t(
                "Il fornitore AI non risponde. Controlla la connessione e riprova.",
                "The AI provider is not answering. Check the connection and try again.",
            ),
            Self::Refused => t("Il modello ha rifiutato di rispondere.", "The model declined to answer."),
            Self::InvalidReply(_) => t(
                "Il modello ha dato una risposta che Falcon non sa leggere. Riprova o cambia modello.",
                "The model gave a reply Falcon cannot read. Try again or change model.",
            ),
            Self::NothingToAnswer => {
                t("Non ci sono messaggi in attesa di risposta.", "No message is waiting for a reply.")
            }
            Self::UnsupportedFile(name) => {
                format!("{}: {name}", t("Tipo di file non supportato", "Unsupported file type"))
            }
            Self::FileTooLarge { limit_mb } => {
                format!("{} {limit_mb} MB.", t("Il file supera il limite di", "The file is over the limit of"))
            }
            Self::UnreadableFile(name) => {
                format!("{}: {name}", t("File danneggiato o protetto", "Damaged or protected file"))
            }
            Self::NoText => t(
                "Nel file non c'è testo leggibile. Le scansioni senza testo non sono supportate.",
                "The file has no readable text. Scans without text are not supported.",
            ),
            Self::TooLong { minutes } => {
                format!(
                    "{} {minutes} min.",
                    t("La registrazione supera il limite di", "The recording is over the limit of")
                )
            }
            Self::NoTranscription => t(
                "Per trascrivere la voce serve una chiave OpenAI. Puoi scrivere la risposta.",
                "Transcribing speech needs an OpenAI key. You can type the answer.",
            ),
            Self::NoSpeech => {
                t("Non ho sentito nessuna voce nella registrazione.", "No speech was heard in the recording.")
            }
            Self::Busy => t("Il file è già in lavorazione.", "The file is already being processed."),
            Self::MissingTool(tool) => {
                format!("{} {tool}.", t("Per leggere i video serve", "Reading videos needs"))
            }
            Self::Capture(detail) => {
                format!("{}: {detail}", t("La registrazione non è partita", "Recording could not start"))
            }
            Self::ArchiveMissing(folder) => {
                format!("{} {}", t("L'archivio non si trova in", "The archive is not in"), folder.display())
            }
            Self::SameFolder => t("L'archivio è già in questa cartella.", "The archive already is in this folder."),
            Self::FixedArchive => t(
                "La cartella è decisa dalla variabile FALCON_HOME di questo computer.",
                "The folder is decided by the FALCON_HOME variable of this computer.",
            ),
            Self::RestartFirst => t(
                "Chiudi e riapri Falcon, poi riprova: la vecchia copia è ancora in uso.",
                "Close and open Falcon, then try again: the old copy is still in use.",
            ),
            Self::Invalid(detail) => detail.clone(),
            Self::Database(_) | Self::Io(_) | Self::Json(_) => {
                format!(
                    "{}: {self}",
                    t("Qualcosa non ha funzionato nell'archivio", "Something went wrong in the archive")
                )
            }
        }
    }
}
