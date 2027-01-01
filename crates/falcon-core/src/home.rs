use std::path::{Path, PathBuf};

use serde::{Deserialize, Serialize};

use crate::error::Result;
use crate::settings::write_private;

/// Where Falcon keeps everything. One directory, on this computer only.
#[derive(Debug, Clone)]
pub struct Home {
    root: PathBuf,
    /// The directory of the system, when the archive may be moved. It says where the archive went.
    usual: Option<PathBuf>,
}

/// Written in the usual directory once the archive lives somewhere else.
#[derive(Debug, Default, Serialize, Deserialize)]
#[serde(default)]
struct Location {
    folder: Option<PathBuf>,
    /// The directory it came from, emptied the next time Falcon starts.
    leftover: Option<PathBuf>,
}

/// What belongs to an archive and moves with it.
pub(crate) const DATABASE: &str = "falcon.db";
pub(crate) const PARTS: [&str; 7] =
    [DATABASE, "falcon.db-wal", "falcon.db-shm", "settings.json", "keys.json", "files", "recordings"];

impl Home {
    /// An archive in this directory and nowhere else.
    pub fn at(root: impl Into<PathBuf>) -> Self {
        Self { root: root.into(), usual: None }
    }

    /// The archive of a computer whose usual directory is `usual`: there, or where it was moved.
    pub fn from_usual(usual: impl Into<PathBuf>) -> Self {
        let usual = usual.into();
        let root = Self::location(&usual).folder.unwrap_or_else(|| usual.clone());
        Self { root, usual: Some(usual) }
    }

    /// `FALCON_HOME`, or the usual directory of the operating system, or the one chosen by the person.
    pub fn locate() -> Self {
        match variable("FALCON_HOME") {
            Some(root) => Self::at(root),
            None => Self::from_usual(Self::usual_directory()),
        }
    }

    /// The directory of the system for data of programs. What is not the archive stays here.
    pub fn usual_directory() -> PathBuf {
        let user = std::env::home_dir().unwrap_or_else(|| PathBuf::from("."));
        if cfg!(windows) {
            variable("LOCALAPPDATA").unwrap_or_else(|| user.join("AppData").join("Local")).join("Falcon")
        } else if cfg!(target_os = "macos") {
            user.join("Library").join("Application Support").join("Falcon")
        } else {
            variable("XDG_DATA_HOME").unwrap_or_else(|| user.join(".local").join("share")).join("falcon")
        }
    }

    pub fn root(&self) -> &Path {
        &self.root
    }
    /// Where the archive goes back to, if it can be moved at all.
    pub fn usual(&self) -> Option<&Path> {
        self.usual.as_deref()
    }
    /// The person moved the archive here.
    pub fn is_moved(&self) -> bool {
        self.usual.as_ref().is_some_and(|usual| *usual != self.root)
    }

    pub(crate) fn database(&self) -> PathBuf {
        self.root.join(DATABASE)
    }
    pub(crate) fn settings(&self) -> PathBuf {
        self.root.join("settings.json")
    }
    pub(crate) fn keys(&self) -> PathBuf {
        self.root.join("keys.json")
    }
    pub(crate) fn files(&self) -> PathBuf {
        self.root.join("files")
    }
    /// Recordings being made. They move into the archive once attached to an interview.
    pub fn recordings(&self) -> PathBuf {
        self.root.join("recordings")
    }

    fn location(usual: &Path) -> Location {
        let written = std::fs::read(usual.join("location.json")).ok();
        written.and_then(|bytes| serde_json::from_slice(&bytes).ok()).unwrap_or_default()
    }
    pub(crate) fn leftover(&self) -> Option<PathBuf> {
        Self::location(self.usual.as_deref()?).leftover
    }
    /// From now on the archive is in `folder`. `leftover` is what can be deleted at the next start.
    pub(crate) fn point_to(&self, folder: &Path, leftover: Option<&Path>) -> Result<Self> {
        let Some(usual) = self.usual.clone() else { return Ok(Self::at(folder)) };
        std::fs::create_dir_all(&usual)?;
        let location =
            Location { folder: (folder != usual).then(|| folder.to_owned()), leftover: leftover.map(Path::to_owned) };
        write_private(&usual.join("location.json"), &serde_json::to_vec_pretty(&location)?)?;
        Ok(Self { root: folder.to_owned(), usual: Some(usual) })
    }
}

fn variable(name: &str) -> Option<PathBuf> {
    std::env::var_os(name).filter(|v| !v.is_empty()).map(PathBuf::from)
}
