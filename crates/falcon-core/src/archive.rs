//! Keeping the archive in another folder.

use std::fs;
use std::path::{Path, PathBuf};

use crate::engine::Falcon;
use crate::error::{Error, Result};
use crate::home::{DATABASE, Home, PARTS};
use crate::settings::{Keys, Provider};

/// What choosing a folder would do.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Destination {
    /// The archive moves here. A folder with other things in it gets one of its own.
    Empty(PathBuf),
    /// There already is an archive of Falcon.
    Archive(PathBuf),
}

/// How much there is to move.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
pub struct Size {
    pub files: u64,
    pub bytes: u64,
}

impl Falcon {
    /// Reads what is in the folder a person chose, and changes nothing.
    pub fn destination(&self, chosen: &Path) -> Result<Destination> {
        if self.home().usual().is_none() {
            return Err(Error::FixedArchive);
        }
        let chosen = std::path::absolute(chosen)?;
        let here = self.home().root();
        if chosen == here || chosen.starts_with(here) && Some(chosen.as_path()) != self.home().usual() {
            return Err(Error::SameFolder);
        }
        if chosen.join(DATABASE).is_file() && self.home().leftover().as_deref() != Some(&chosen) {
            return Ok(Destination::Archive(chosen));
        }
        let other = |e: &fs::DirEntry| !e.file_name().to_string_lossy().starts_with('.');
        let taken = match fs::read_dir(&chosen) {
            Ok(entries) => entries.flatten().any(|e| other(&e)),
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => false,
            Err(e) => return Err(e.into()),
        };
        if !taken || Some(chosen.as_path()) == self.home().usual() || chosen.file_name().is_some_and(|n| n == "Falcon")
        {
            return Ok(Destination::Empty(chosen));
        }
        let own = chosen.join("Falcon");
        if own == here { Err(Error::SameFolder) } else { self.destination(&own) }
    }

    pub fn archive_size(&self) -> Size {
        PARTS
            .iter()
            .map(|part| measure(&self.home().root().join(part)))
            .fold(Size::default(), |a, b| Size { files: a.files + b.files, bytes: a.bytes + b.bytes })
    }

    /// Copies the archive into `to`, checks the copy and opens it there. The old one is only deleted
    /// by [`Falcon::forget_leftover`], once the new one has been opened again.
    pub fn move_archive(&self, to: &Path) -> Result<Self> {
        let here = self.home();
        if here.usual().is_none() {
            return Err(Error::FixedArchive);
        }
        if here.leftover().as_deref() == Some(to) {
            remove_parts(to).map_err(|_| Error::RestartFirst)?;
        }
        fs::create_dir_all(to)?;
        if to.join(DATABASE).exists() {
            return Err(Error::SameFolder);
        }
        let done = self.copy_to(to).and_then(|()| {
            let there = Home::at(to);
            let copy = Self::open(there)?;
            if copy.customers()?.len() == self.customers()?.len()
                && measure(&copy.home().files()) == measure(&here.files())
            {
                Ok(())
            } else {
                Err(Error::Invalid("the copy is not complete".into()))
            }
        });
        if let Err(e) = done {
            // What was copied so far is of no use, and the archive in use was never touched.
            let _ = remove_parts(to);
            return Err(e);
        }
        let home = here.point_to(to, Some(here.root()))?;
        self.follow(home)
    }

    fn copy_to(&self, to: &Path) -> Result<()> {
        let here = self.home();
        let database = to.join(DATABASE);
        // A consistent picture, even while another program writes.
        self.db().execute("VACUUM INTO ?1", [database.to_string_lossy().as_ref()])?;
        if here.settings().is_file() {
            fs::copy(here.settings(), to.join("settings.json"))?;
        }
        copy_all(&here.files(), &to.join("files"))?;
        copy_all(&here.recordings(), &to.join("recordings"))
    }

    /// Uses the archive that is already in `at`. The one in use stays where it is.
    pub fn open_archive(&self, at: &Path) -> Result<Self> {
        if self.home().usual().is_none() {
            return Err(Error::FixedArchive);
        }
        // Opened once before anything is written down: it may be broken.
        drop(Self::open(Home::at(at))?);
        let home = self.home().point_to(at, None)?;
        self.follow(home)
    }

    /// The keys belong to the person and not to the folder.
    fn follow(&self, home: Home) -> Result<Self> {
        let falcon = Self::open(home)?;
        for provider in Provider::ALL {
            if falcon.key_source(provider).is_none()
                && let Some(key) = self.stored_key(provider)
            {
                falcon.set_key(provider, Some(&key))?;
            }
        }
        Ok(falcon)
    }

    /// Deletes what a move left behind. Called when the program starts, when nobody has it open.
    pub fn forget_leftover(&self) -> Result<()> {
        let Some(old) = self.home().leftover() else { return Ok(()) };
        if old != self.home().root() {
            remove_parts(&old)?;
            let keys = Keys::new(Home::at(&old));
            for provider in Provider::ALL {
                keys.set(provider, None)?;
            }
            if Some(old.as_path()) != self.home().usual() {
                // Only if nothing else is in it.
                let _ = fs::remove_dir(&old);
            }
        }
        self.home().point_to(self.home().root(), None).map(drop)
    }
}

/// For when the archive cannot be opened at all, and there is no [`Falcon`] to ask.
pub fn use_folder(home: &Home, folder: &Path) -> Result<Home> {
    let folder = std::path::absolute(folder)?;
    if home.usual() != Some(&folder) && !folder.join(DATABASE).is_file() {
        // Opening it would make an empty archive in a folder chosen by mistake.
        return Err(Error::ArchiveMissing(folder));
    }
    home.point_to(&folder, None)
}

fn measure(path: &Path) -> Size {
    let Ok(found) = fs::symlink_metadata(path) else { return Size::default() };
    if !found.is_dir() {
        return Size { files: 1, bytes: found.len() };
    }
    fs::read_dir(path)
        .into_iter()
        .flatten()
        .flatten()
        .map(|e| measure(&e.path()))
        .fold(Size::default(), |a, b| Size { files: a.files + b.files, bytes: a.bytes + b.bytes })
}

fn copy_all(from: &Path, to: &Path) -> Result<()> {
    let entries = match fs::read_dir(from) {
        Ok(entries) => entries,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(()),
        Err(e) => return Err(e.into()),
    };
    fs::create_dir_all(to)?;
    for entry in entries {
        let entry = entry?;
        let target = to.join(entry.file_name());
        if entry.file_type()?.is_dir() {
            copy_all(&entry.path(), &target)?;
        } else {
            fs::copy(entry.path(), target)?;
        }
    }
    Ok(())
}

/// Only what Falcon wrote: a folder can hold other things.
fn remove_parts(folder: &Path) -> Result<()> {
    for part in PARTS {
        let path = folder.join(part);
        let gone = if path.is_dir() { fs::remove_dir_all(&path) } else { fs::remove_file(&path) };
        match gone {
            Err(e) if e.kind() != std::io::ErrorKind::NotFound => return Err(e.into()),
            _ => {}
        }
    }
    Ok(())
}
