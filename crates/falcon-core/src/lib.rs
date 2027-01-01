//! The Falcon engine.
//!
//! Falcon learns how a job is really done: it interviews the people who do it, looks at their
//! screen, reads their files, and turns all of it into a skill a person approves.
//!
//! [`Falcon`] is the way in. It owns one archive on this computer and never sends anything out,
//! except to the AI provider the person chose and only after they agreed.

mod ai;
mod archive;
#[cfg(feature = "capture")]
pub mod capture;
mod customers;
mod documents;
mod engine;
mod error;
mod evidence;
mod export;
mod frames;
mod home;
mod locale;
mod media;
pub mod nous;
mod overview;
mod sessions;
mod settings;
pub mod skill;
mod skills;
mod sources;
mod store;

pub use ai::{Model, ModelInfo, Request, Speaker, Speech, Turn};
pub use archive::{Destination, Size as ArchiveSize, use_folder};
pub use customers::{Category, Customer, Look};
pub use engine::{Falcon, Need, system_locale};
pub use error::{Entity, Error, Kind, Missing, Result};
pub use evidence::{Evidence, EvidenceKind};
pub use export::{Export, ExportFormat};
pub use home::Home;
pub use locale::Locale;
pub use overview::{Event, EventKind, Overview};
pub use sessions::{Message, Mode, NewSession, Person, Reply, Role, Session, SessionDetail, SessionKind, Topic};
pub use settings::{KeySource, Provider, Settings};
pub use skills::{
    Conflict, Origin, Published, Resolution, Revision, SkillDetail, SkillStatus, SkillSummary, Version, VersionInfo,
    missing_to_publish,
};
pub use sources::{Recording, Source, SourceKind, SourceStatus, Stage, safe_file_name};

/// Whether videos made elsewhere can be imported.
pub async fn can_read_videos() -> bool {
    media::is_installed().await
}
