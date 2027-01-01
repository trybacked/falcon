use std::sync::{Arc, Mutex, MutexGuard, PoisonError, RwLock};

use rusqlite::Connection;

use crate::ai::{self, Model, ModelInfo};
use crate::error::{Error, Result};
use crate::home::Home;
use crate::locale::Locale;
use crate::settings::{KeySource, Keys, Provider, Settings};
use crate::store;

/// One open archive. Cheap to clone; every program goes through it for everything.
#[derive(Clone)]
pub struct Falcon {
    inner: Arc<Inner>,
}

struct Inner {
    home: Home,
    db: Mutex<Connection>,
    settings: RwLock<Settings>,
    keys: Keys,
    /// Replaces the configured provider. Used by the tests and the demo.
    model: Option<Arc<dyn Model>>,
    /// The connection in use, kept while key and model stay the same: it remembers what the model
    /// supports.
    connected: Mutex<Option<(Link, Arc<dyn Model>)>>,
}

/// What identifies a connection to a provider.
#[derive(PartialEq, Eq)]
struct Link {
    provider: Provider,
    model: String,
    key: String,
    speech: Option<(String, String)>,
}

impl std::fmt::Debug for Falcon {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("Falcon").field("home", &self.inner.home.root()).finish_non_exhaustive()
    }
}

impl Falcon {
    /// Opens the archive in `home`, creating it when it does not exist.
    pub fn open(home: Home) -> Result<Self> {
        Self::build(home, None)
    }

    /// Opens an archive that talks to `model` instead of a real provider.
    pub fn with_model(home: Home, model: Arc<dyn Model>) -> Result<Self> {
        Self::build(home, Some(model))
    }

    fn build(home: Home, model: Option<Arc<dyn Model>>) -> Result<Self> {
        if home.is_moved() && !home.database().is_file() {
            // A drive that is not connected must not become an empty archive.
            return Err(Error::ArchiveMissing(home.root().to_owned()));
        }
        std::fs::create_dir_all(home.files())?;
        let db = store::open(&home.database())?;
        let settings = Settings::load(&home)?;
        let keys = Keys::new(home.clone());
        Ok(Self {
            inner: Arc::new(Inner {
                home,
                db: Mutex::new(db),
                settings: RwLock::new(settings),
                keys,
                model,
                connected: Mutex::new(None),
            }),
        })
    }

    pub fn home(&self) -> &Home {
        &self.inner.home
    }

    /// The database is only locked for short reads and writes, never while waiting for a model.
    pub(crate) fn db(&self) -> MutexGuard<'_, Connection> {
        self.inner.db.lock().unwrap_or_else(PoisonError::into_inner)
    }

    pub fn settings(&self) -> Settings {
        self.inner.settings.read().unwrap_or_else(PoisonError::into_inner).clone()
    }

    pub fn update_settings(&self, change: impl FnOnce(&mut Settings)) -> Result<Settings> {
        let mut settings = self.inner.settings.write().unwrap_or_else(PoisonError::into_inner);
        let mut next = settings.clone();
        change(&mut next);
        next.save(&self.inner.home)?;
        settings.clone_from(&next);
        Ok(next)
    }

    /// The chosen language, or the one of the operating system.
    pub fn locale(&self) -> Locale {
        self.settings().locale.unwrap_or_else(system_locale)
    }

    /// Name written next to approvals and corrections.
    pub fn author(&self) -> String {
        let author = self.settings().author;
        if !author.trim().is_empty() {
            return author.trim().to_owned();
        }
        ["USERNAME", "USER"].iter().find_map(|v| std::env::var(v).ok()).unwrap_or_else(|| "Falcon".into())
    }

    pub fn key_source(&self, provider: Provider) -> Option<KeySource> {
        self.inner.keys.get(provider).map(|(_, source)| source)
    }

    /// The last letters of a key, to recognise it.
    pub fn key_hint(&self, provider: Provider) -> Option<String> {
        self.inner.keys.hint(provider)
    }

    pub(crate) fn stored_key(&self, provider: Provider) -> Option<String> {
        self.inner.keys.stored(provider)
    }

    pub fn set_key(&self, provider: Provider, key: Option<&str>) -> Result<()> {
        self.inner.keys.set(provider, key)
    }

    /// Models a key can use. With `key`, checks it before anything is stored.
    pub async fn available_models(&self, provider: Provider, key: Option<&str>) -> Result<Vec<ModelInfo>> {
        let key = match key.map(str::trim).filter(|k| !k.is_empty()) {
            Some(key) => key.to_owned(),
            None => self.inner.keys.get(provider).ok_or(Error::MissingKey)?.0,
        };
        ai::list_models(provider, &key).await
    }

    /// Why the AI cannot be used yet, if it cannot.
    pub fn ai_problem(&self) -> Option<Error> {
        self.model().err()
    }

    /// The first thing to do before Falcon can ask and write.
    pub fn ai_need(&self) -> Option<Need> {
        let provider = self.settings().provider;
        match self.ai_problem()? {
            Error::MissingKey => Some(Need::Key(provider)),
            Error::MissingModel => Some(Need::Model(provider)),
            _ => Some(Need::Consent),
        }
    }

    /// The first thing to do before a voice can become text.
    pub fn speech_need(&self) -> Option<Need> {
        if self.can_transcribe() {
            return None;
        }
        // The key of OpenAI is what people do not expect, so it is said first.
        let silent = self.key_source(Provider::OpenAi).is_none();
        if silent { Some(Need::Key(Provider::OpenAi)) } else { self.ai_need() }
    }

    pub(crate) fn model(&self) -> Result<Arc<dyn Model>> {
        if let Some(model) = &self.inner.model {
            return Ok(model.clone());
        }
        let settings = self.settings();
        let (key, _) = self.inner.keys.get(settings.provider).ok_or(Error::MissingKey)?;
        let name = settings.model().ok_or(Error::MissingModel)?.to_owned();
        if !settings.consent {
            return Err(Error::ConsentRequired);
        }
        let speech = self.inner.keys.get(Provider::OpenAi).map(|(key, _)| (key, settings.speech_model.clone()));
        let link = Link { provider: settings.provider, model: name, key, speech };
        let mut connected = self.inner.connected.lock().unwrap_or_else(PoisonError::into_inner);
        if let Some((_, model)) = connected.as_ref().filter(|(current, _)| *current == link) {
            return Ok(model.clone());
        }
        let model = ai::connect(link.provider, &link.model, &link.key, link.speech.clone());
        *connected = Some((link, model.clone()));
        Ok(model)
    }

    /// Whether spoken answers and narration can become text.
    pub fn can_transcribe(&self) -> bool {
        self.model().is_ok_and(|m| m.can_transcribe())
    }
}

/// What is missing before the AI can do something.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Need {
    Key(Provider),
    Model(Provider),
    Consent,
}

/// The language of the operating system.
pub fn system_locale() -> Locale {
    ["LC_ALL", "LC_MESSAGES", "LANG"]
        .iter()
        .find_map(|v| std::env::var(v).ok().filter(|v| !v.is_empty() && v != "C" && v != "POSIX"))
        .or_else(sys_locale::get_locale)
        .map_or(Locale::En, |tag| Locale::from_tag(&tag))
}
