//! Files and recordings given as evidence, from the moment they arrive to the question they raise.

use std::path::{Path, PathBuf};
use std::time::Duration;

use jiff::Timestamp;
use rusqlite::{Connection, OptionalExtension as _, Row, params};

use crate::ai::{Picture, Speech, prompts};
use crate::documents;
use crate::engine::Falcon;
use crate::error::{Entity, Error, Result};
use crate::evidence::{self, EvidenceKind, NewEvidence};
use crate::frames;
use crate::media;
use crate::sessions::{self, Reply, Session};
use crate::store::{new_id, now, text_enum, time};

text_enum! {
    pub enum SourceKind {
        Document = "document",
        /// A spoken answer.
        Voice = "voice",
        /// Screenshots and narration recorded by Falcon.
        Screen = "screen",
        /// A video made elsewhere.
        Video = "video",
    }
}

text_enum! {
    pub enum SourceStatus {
        Pending = "pending",
        Processing = "processing",
        Ready = "ready",
        Failed = "failed",
    }
}

text_enum! {
    /// What is happening to a file right now.
    pub enum Stage {
        Reading = "reading",
        Listening = "listening",
        Looking = "looking",
        Thinking = "thinking",
    }
}

#[derive(Debug, Clone, PartialEq, Eq, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Source {
    pub id: String,
    pub session_id: String,
    pub kind: SourceKind,
    pub name: String,
    pub size_bytes: i64,
    pub duration_ms: Option<i64>,
    pub status: SourceStatus,
    pub stage: Option<Stage>,
    /// Why it failed, in the language of the interview.
    pub error: Option<String>,
    pub created_at: Timestamp,
    #[serde(skip)]
    path: String,
    /// Set once everything was extracted, even if the question that follows failed.
    #[serde(skip)]
    extracted: bool,
}

/// What Falcon recorded, still outside the archive.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Recording {
    /// Directory with `frame-*.jpg` and, when there was a microphone, `narration.wav`.
    pub directory: PathBuf,
    pub duration_ms: i64,
    pub screens: usize,
}

pub(crate) const NARRATION: &str = "narration.wav";
const HEARTBEAT: Duration = Duration::from_secs(20);
/// Without a heartbeat for this long, the process that was working is gone.
const ABANDONED_MS: i64 = 90_000;
const MB: u64 = 1024 * 1024;
const SCREENS_PER_REQUEST: usize = 12;

fn read(row: &Row<'_>) -> rusqlite::Result<Source> {
    Ok(Source {
        id: row.get("id")?,
        session_id: row.get("session_id")?,
        kind: row.get("kind")?,
        name: row.get("name")?,
        size_bytes: row.get("size_bytes")?,
        duration_ms: row.get("duration_ms")?,
        status: row.get("status")?,
        stage: row.get("stage")?,
        error: row.get("error")?,
        created_at: time(row, "created_at")?,
        path: row.get("path")?,
        extracted: row.get::<_, Option<i64>>("processed_at")?.is_some(),
    })
}

pub(crate) fn of_session(db: &Connection, session_id: &str) -> Result<Vec<Source>> {
    let mut query = db.prepare_cached("SELECT * FROM sources WHERE session_id = ?1 ORDER BY created_at, id")?;
    Ok(query.query_map([session_id], read)?.collect::<rusqlite::Result<_>>()?)
}

fn load(db: &Connection, id: &str) -> Result<Source> {
    db.query_row("SELECT * FROM sources WHERE id = ?1", [id], read).optional()?.ok_or(Error::NotFound(Entity::Source))
}

/// Keeps letters, digits and a few signs. Never returns a path.
pub fn safe_file_name(name: &str) -> String {
    let base = name.rsplit(['/', '\\']).next().unwrap_or_default();
    let clean: String =
        base.chars().map(|c| if c.is_alphanumeric() || matches!(c, '.' | '_' | '-' | ' ') { c } else { '_' }).collect();
    let clean: String = clean.trim_start_matches('.').trim().chars().take(100).collect();
    if clean.is_empty() { "file".into() } else { clean }
}

/// Decides what a file is from its first bytes; the extension only settles ties.
fn identify(name: &str, head: &[u8]) -> Option<SourceKind> {
    let extension = Path::new(name).extension().map(|e| e.to_string_lossy().to_lowercase()).unwrap_or_default();
    let matroska = head.starts_with(&[0x1a, 0x45, 0xdf, 0xa3]);
    let mp4 = head.get(4..8) == Some(b"ftyp");
    match extension.as_str() {
        "pdf" => head.starts_with(b"%PDF-").then_some(SourceKind::Document),
        "docx" | "xlsx" | "xlsm" | "ods" => head.starts_with(b"PK").then_some(SourceKind::Document),
        "xls" => head.starts_with(&[0xd0, 0xcf, 0x11, 0xe0]).then_some(SourceKind::Document),
        "txt" | "md" | "markdown" | "csv" | "tsv" | "json" | "html" | "htm" | "log" | "eml" => {
            (!head.contains(&0)).then_some(SourceKind::Document)
        }
        "wav" => head.starts_with(b"RIFF").then_some(SourceKind::Voice),
        "mp3" => (head.starts_with(b"ID3") || head.first() == Some(&0xff)).then_some(SourceKind::Voice),
        "ogg" | "oga" | "opus" => head.starts_with(b"OggS").then_some(SourceKind::Voice),
        "m4a" => mp4.then_some(SourceKind::Voice),
        "mp4" | "mov" | "m4v" => mp4.then_some(SourceKind::Video),
        "mkv" => matroska.then_some(SourceKind::Video),
        "webm" => matroska.then_some(SourceKind::Video),
        _ => None,
    }
}

impl SourceKind {
    fn limit_mb(self) -> u64 {
        match self {
            Self::Document => 20,
            Self::Voice => 25,
            Self::Screen | Self::Video => 500,
        }
    }
}

struct Paths {
    /// Relative to the archive's files, built only from ids.
    relative: String,
    absolute: PathBuf,
}

impl Falcon {
    fn source_paths(&self, session: &Session, source_id: &str) -> Paths {
        let relative = format!("{}/{}/{}/{source_id}", session.customer_id, session.skill_id, session.id);
        Paths { absolute: self.home().files().join(&relative), relative }
    }

    /// Where a screenshot of the archive is on disk.
    pub fn frame_path(&self, frame: &str) -> PathBuf {
        self.home().files().join(frame)
    }

    /// Says whether a file can be used, before anything is copied.
    pub fn check_file(path: &Path) -> Result<SourceKind> {
        let name = path.file_name().map(|n| n.to_string_lossy().into_owned()).unwrap_or_default();
        let mut head = [0; 512];
        let mut file = std::fs::File::open(path)?;
        let length = std::io::Read::read(&mut file, &mut head)?;
        let kind = identify(&name, &head[..length]).ok_or_else(|| Error::UnsupportedFile(name))?;
        if file.metadata()?.len() > kind.limit_mb() * MB {
            return Err(Error::FileTooLarge { limit_mb: kind.limit_mb() });
        }
        Ok(kind)
    }

    /// Copies a file into the archive. It is read later, by [`Falcon::process_source`].
    pub fn add_file(&self, session_id: &str, path: &Path) -> Result<Source> {
        let kind = Self::check_file(path)?;
        let session = sessions::load(&self.db(), session_id)?;
        let name = safe_file_name(&path.file_name().unwrap_or_default().to_string_lossy());
        let id = new_id();
        let paths = self.source_paths(&session, &id);
        std::fs::create_dir_all(&paths.absolute)?;
        let size = std::fs::copy(path, paths.absolute.join(&name))?;
        self.insert_source(&id, session_id, kind, &name, &format!("{}/{name}", paths.relative), size, None)
    }

    /// Moves a recording into the archive.
    pub fn add_recording(&self, session_id: &str, recording: &Recording) -> Result<Source> {
        let session = sessions::load(&self.db(), session_id)?;
        let has_voice = recording.directory.join(NARRATION).is_file();
        let kind = if recording.screens > 0 { SourceKind::Screen } else { SourceKind::Voice };
        if kind == SourceKind::Voice && !has_voice {
            return Err(Error::NoSpeech);
        }
        let id = new_id();
        let paths = self.source_paths(&session, &id);
        std::fs::create_dir_all(&paths.absolute)?;
        let mut size = 0;
        for entry in std::fs::read_dir(&recording.directory)? {
            let entry = entry?;
            size += std::fs::copy(entry.path(), paths.absolute.join(entry.file_name()))?;
        }
        std::fs::remove_dir_all(&recording.directory)?;
        let name = match kind {
            SourceKind::Screen => session.locale.pick("Registrazione schermo", "Screen recording"),
            _ => session.locale.pick("Risposta a voce", "Spoken answer"),
        };
        let path = if kind == SourceKind::Screen { paths.relative } else { format!("{}/{NARRATION}", paths.relative) };
        self.insert_source(&id, session_id, kind, name, &path, size, Some(recording.duration_ms))
    }

    #[allow(clippy::too_many_arguments)]
    fn insert_source(
        &self,
        id: &str,
        session_id: &str,
        kind: SourceKind,
        name: &str,
        path: &str,
        size: u64,
        duration_ms: Option<i64>,
    ) -> Result<Source> {
        let db = self.db();
        db.execute(
            "INSERT INTO sources (id, session_id, kind, name, path, size_bytes, duration_ms, status, created_at)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9)",
            params![
                id,
                session_id,
                kind,
                name,
                path,
                i64::try_from(size).unwrap_or(i64::MAX),
                duration_ms,
                SourceStatus::Pending,
                now().as_millisecond()
            ],
        )?;
        load(&db, id)
    }

    /// Reads a file and lets Falcon ask about it. Safe to call again after a failure or a crash:
    /// what was already extracted, and paid for, is not extracted twice.
    pub async fn process_source(&self, id: &str) -> Result<Option<Reply>> {
        self.model()?;
        let source = load(&self.db(), id)?;
        if source.status == SourceStatus::Ready {
            return Ok(None);
        }
        let at = now().as_millisecond();
        let claimed = self.db().execute(
            "UPDATE sources SET status = 'processing', error = NULL, heartbeat_at = ?2 WHERE id = ?1
             AND (status IN ('pending', 'failed') OR (status = 'processing' AND coalesce(heartbeat_at, 0) < ?3))",
            params![id, at, at - ABANDONED_MS],
        )?;
        if claimed == 0 {
            return Err(Error::Busy);
        }
        let session = sessions::load(&self.db(), &source.session_id)?;

        let mut beat = tokio::time::interval(HEARTBEAT);
        let work = self.read_and_ask(&source, &session);
        tokio::pin!(work);
        let result = loop {
            tokio::select! {
                result = &mut work => break result,
                _ = beat.tick() => {
                    self.db().execute("UPDATE sources SET heartbeat_at = ?2 WHERE id = ?1", params![id, now().as_millisecond()])?;
                }
            }
        };
        let (status, error) = match &result {
            Ok(_) => (SourceStatus::Ready, None),
            Err(e) => (SourceStatus::Failed, Some(e.message(session.locale))),
        };
        self.db().execute(
            "UPDATE sources SET status = ?2, stage = NULL, error = ?3 WHERE id = ?1",
            params![id, status, error],
        )?;
        result.map(Some)
    }

    fn stage(&self, source: &Source, stage: Stage) -> Result<()> {
        self.db().execute("UPDATE sources SET stage = ?2 WHERE id = ?1", params![source.id, stage])?;
        Ok(())
    }

    async fn read_and_ask(&self, source: &Source, session: &Session) -> Result<Reply> {
        if !source.extracted {
            // A retry starts clean.
            self.db().execute("DELETE FROM evidence WHERE source_id = ?1 AND message_id IS NULL", [&source.id])?;
            match source.kind {
                SourceKind::Document => self.read_document(source, session).await?,
                SourceKind::Voice => self.read_voice(source, session).await?,
                SourceKind::Screen => self.read_screens(source, session).await?,
                SourceKind::Video => {
                    self.unpack_video(source).await?;
                    self.read_screens(source, session).await?;
                }
            }
            self.db().execute(
                "UPDATE sources SET processed_at = ?2 WHERE id = ?1",
                params![source.id, now().as_millisecond()],
            )?;
        }
        self.stage(source, Stage::Thinking)?;
        self.turn(&session.id, source.kind != SourceKind::Voice).await
    }

    async fn read_document(&self, source: &Source, session: &Session) -> Result<()> {
        self.stage(source, Stage::Reading)?;
        let path = self.home().files().join(&source.path);
        let parts = tokio::task::spawn_blocking(move || documents::read(&path))
            .await
            .map_err(|_| Error::UnreadableFile(source.name.clone()))??;
        let mut db = self.db();
        let tx = db.transaction()?;
        for (n, part) in parts.iter().enumerate() {
            evidence::add(
                &tx,
                &NewEvidence {
                    skill_id: &session.skill_id,
                    session_id: &session.id,
                    source_id: Some(&source.id),
                    message_id: None,
                    kind: EvidenceKind::Document,
                    label: format!("{}#{}", source.name, n + 1),
                    person: "",
                    excerpt: part,
                    frame: None,
                    timestamp_ms: None,
                },
            )?;
        }
        tx.commit()?;
        Ok(())
    }

    /// A spoken answer becomes a message, exactly as if it had been typed.
    async fn read_voice(&self, source: &Source, session: &Session) -> Result<()> {
        self.stage(source, Stage::Listening)?;
        let audio = std::fs::read(self.home().files().join(&source.path))?;
        let name = Path::new(&source.path).file_name().unwrap_or_default().to_string_lossy().into_owned();
        let spoken = self.model()?.transcribe(audio, &name, session.locale).await?;
        let text = spoken.iter().map(|s| s.text.as_str()).collect::<Vec<_>>().join(" ");
        if text.trim().is_empty() {
            return Err(Error::NoSpeech);
        }
        let mut db = self.db();
        let tx = db.transaction()?;
        sessions::add_message(&tx, session, text.trim(), EvidenceKind::Transcript, Some(&source.id))?;
        tx.commit()?;
        Ok(())
    }

    async fn unpack_video(&self, source: &Source) -> Result<()> {
        self.stage(source, Stage::Reading)?;
        let video = self.home().files().join(&source.path);
        let directory = video.parent().unwrap_or(&video).to_path_buf();
        let minutes = u64::from(self.settings().max_recording_minutes);
        let duration_ms = media::unpack(&video, &directory, minutes).await?;
        self.db().execute("UPDATE sources SET duration_ms = ?2 WHERE id = ?1", params![source.id, duration_ms])?;
        Ok(())
    }

    async fn read_screens(&self, source: &Source, session: &Session) -> Result<()> {
        let model = self.model()?;
        let mut directory = PathBuf::from(&source.path);
        if source.kind == SourceKind::Video {
            directory.pop();
        }
        // Stored paths always use `/`, on every system.
        let relative = directory.to_string_lossy().replace('\\', "/");
        let absolute = self.home().files().join(&directory);

        let narration = absolute.join(NARRATION);
        let mut spoken: Vec<Speech> = Vec::new();
        if narration.is_file() && model.can_transcribe() {
            self.stage(source, Stage::Listening)?;
            spoken = model.transcribe(std::fs::read(narration)?, NARRATION, session.locale).await?;
        }

        let frames = frames::choose(frames::list(&absolute)?, frames::MAX_ANALYZED);
        if frames.is_empty() && spoken.is_empty() {
            return Err(Error::UnreadableFile(source.name.clone()));
        }
        self.stage(source, Stage::Looking)?;
        let mut seen: Vec<String> = vec![String::new(); frames.len()];
        for (batch, group) in frames.chunks(SCREENS_PER_REQUEST).enumerate() {
            let pictures = group
                .iter()
                .map(|f| Ok((f.at_ms, Picture(std::fs::read(absolute.join(&f.name))?))))
                .collect::<Result<Vec<_>>>()?;
            let (from, to) = (group[0].at_ms - 5_000, group[group.len() - 1].at_ms + 5_000);
            let nearby: Vec<_> = spoken.iter().filter(|s| (from..=to).contains(&s.start_ms)).cloned().collect();
            for (at, text) in prompts::describe_screens(model.as_ref(), pictures, &nearby, session.locale).await? {
                // Attached to the closest screenshot taken, so every claim has a picture behind it.
                let (n, _) =
                    group.iter().enumerate().min_by_key(|(_, f)| (f.at_ms - at).abs()).unwrap_or((0, &group[0]));
                let text_of = &mut seen[batch * SCREENS_PER_REQUEST + n];
                if !text_of.is_empty() {
                    text_of.push(' ');
                }
                text_of.push_str(text.trim());
            }
        }

        let mut db = self.db();
        let tx = db.transaction()?;
        let base = NewEvidence {
            skill_id: &session.skill_id,
            session_id: &session.id,
            source_id: Some(&source.id),
            message_id: None,
            kind: EvidenceKind::Observation,
            label: String::new(),
            person: "",
            excerpt: "",
            frame: None,
            timestamp_ms: None,
        };
        for (frame, text) in frames.iter().zip(&seen) {
            let path = format!("{relative}/{}", frame.name);
            evidence::add(
                &tx,
                &NewEvidence {
                    label: format!("screen:{}", frame.at_ms / 1000),
                    excerpt: text,
                    frame: Some(&path),
                    timestamp_ms: Some(frame.at_ms),
                    ..base.clone()
                },
            )?;
        }
        for s in &spoken {
            evidence::add(
                &tx,
                &NewEvidence {
                    kind: EvidenceKind::Transcript,
                    label: format!("narration:{}", s.start_ms / 1000),
                    person: &session.person.name,
                    excerpt: &s.text,
                    timestamp_ms: Some(s.start_ms),
                    ..base.clone()
                },
            )?;
        }
        tx.commit()?;
        Ok(())
    }

    /// Files of an interview that still have to be read, oldest first.
    pub fn unread_sources(&self, session_id: &str) -> Result<Vec<Source>> {
        Ok(of_session(&self.db(), session_id)?.into_iter().filter(|s| s.status != SourceStatus::Ready).collect())
    }

    /// Removes a file from the archive. What it proved is forgotten; that it existed is not.
    pub fn delete_source(&self, id: &str) -> Result<()> {
        let source = load(&self.db(), id)?;
        let session = sessions::load(&self.db(), &source.session_id)?;
        {
            let mut db = self.db();
            let tx = db.transaction()?;
            evidence::forget_source(&tx, id)?;
            tx.execute("DELETE FROM sources WHERE id = ?1", [id])?;
            tx.commit()?;
        }
        self.remove_files(&self.source_paths(&session, id).relative)
    }

    /// Deletes screenshots and audio older than the retention period. The extracted text stays.
    /// Returns how many recordings were removed.
    pub fn cleanup(&self, today: Timestamp) -> Result<usize> {
        let days = i64::from(self.settings().retention_days);
        let before = today.as_millisecond() - days * 86_400_000;
        let expired: Vec<Source> = {
            let db = self.db();
            let mut query = db.prepare_cached(
                "SELECT * FROM sources WHERE kind <> 'document' AND status = 'ready' AND processed_at < ?1 AND path <> ''",
            )?;
            query.query_map([before], read)?.collect::<rusqlite::Result<_>>()?
        };
        for source in &expired {
            let session = sessions::load(&self.db(), &source.session_id)?;
            self.remove_files(&self.source_paths(&session, &source.id).relative)?;
            let mut db = self.db();
            let tx = db.transaction()?;
            tx.execute("UPDATE evidence SET frame = NULL WHERE source_id = ?1", [&source.id])?;
            tx.execute("UPDATE sources SET path = '' WHERE id = ?1", [&source.id])?;
            tx.commit()?;
        }
        Ok(expired.len())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn file_names_cannot_escape() {
        assert_eq!(safe_file_name("../../etc/passwd"), "passwd");
        assert_eq!(safe_file_name("..\\evil<>.txt"), "evil__.txt");
        assert_eq!(safe_file_name("Relazione è pronta.pdf"), "Relazione è pronta.pdf");
        assert_eq!(safe_file_name(".."), "file");
    }

    #[test]
    fn the_content_decides_what_a_file_is() {
        assert_eq!(identify("a.pdf", b"%PDF-1.7"), Some(SourceKind::Document));
        assert_eq!(identify("a.pdf", b"MZ\x90"), None);
        assert_eq!(identify("note.txt", b"ciao"), Some(SourceKind::Document));
        assert_eq!(identify("note.txt", b"a\0b"), None);
        assert_eq!(identify("call.wav", b"RIFF...."), Some(SourceKind::Voice));
        assert_eq!(identify("demo.mp4", b"\0\0\0\x20ftypisom"), Some(SourceKind::Video));
        assert_eq!(identify("setup.exe", b"MZ"), None);
    }
}
