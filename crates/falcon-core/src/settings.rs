//! Preferences, and the AI keys, which are stored apart from everything else.

use std::collections::BTreeMap;
use std::fs;
use std::path::Path;

use serde::{Deserialize, Serialize};

use crate::error::{Error, Result};
use crate::home::Home;
use crate::locale::Locale;

#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Default, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Provider {
    #[default]
    OpenAi,
    Anthropic,
}

impl Provider {
    pub const ALL: [Self; 2] = [Self::OpenAi, Self::Anthropic];

    pub fn as_str(self) -> &'static str {
        match self {
            Self::OpenAi => "openai",
            Self::Anthropic => "anthropic",
        }
    }

    pub fn label(self) -> &'static str {
        match self {
            Self::OpenAi => "OpenAI",
            Self::Anthropic => "Claude",
        }
    }

    pub fn parse(value: &str) -> Option<Self> {
        match value.trim().to_ascii_lowercase().as_str() {
            "openai" => Some(Self::OpenAi),
            "anthropic" | "claude" => Some(Self::Anthropic),
            _ => None,
        }
    }

    fn variable(self) -> &'static str {
        match self {
            Self::OpenAi => "OPENAI_API_KEY",
            Self::Anthropic => "ANTHROPIC_API_KEY",
        }
    }
}

/// Everything a person can change. Missing fields take the default.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct Settings {
    pub locale: Option<Locale>,
    /// Name written next to approvals and corrections.
    pub author: String,
    pub provider: Provider,
    /// Chosen model for each provider, so that switching back keeps the choice.
    pub models: BTreeMap<Provider, String>,
    /// OpenAI model that turns speech into text.
    pub speech_model: String,
    /// Texts and screenshots may be sent to the AI provider.
    pub consent: bool,
    pub customer_id: Option<String>,
    /// Days after which screenshots and audio are deleted. The extracted text stays.
    pub retention_days: u32,
    pub max_recording_minutes: u32,
    /// What the programs that use the engine keep for themselves, such as the look of a window.
    #[serde(flatten)]
    pub others: serde_json::Map<String, serde_json::Value>,
}

impl Default for Settings {
    fn default() -> Self {
        Self {
            locale: None,
            author: String::new(),
            provider: Provider::OpenAi,
            models: BTreeMap::new(),
            speech_model: "whisper-1".into(),
            consent: false,
            customer_id: None,
            retention_days: 7,
            max_recording_minutes: 10,
            others: serde_json::Map::new(),
        }
    }
}

impl Settings {
    pub fn model(&self) -> Option<&str> {
        self.models.get(&self.provider).map(String::as_str).filter(|m| !m.is_empty())
    }

    pub(crate) fn load(home: &Home) -> Result<Self> {
        match fs::read(home.settings()) {
            Ok(bytes) => Ok(serde_json::from_slice(&bytes)?),
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(Self::default()),
            Err(e) => Err(e.into()),
        }
    }

    pub(crate) fn save(&self, home: &Home) -> Result<()> {
        write_private(&home.settings(), &serde_json::to_vec_pretty(self)?)
    }
}

/// Writes a file only its owner can read, replacing the old one in one move.
pub(crate) fn write_private(path: &Path, bytes: &[u8]) -> Result<()> {
    let temporary = path.with_extension("tmp");
    let mut options = fs::OpenOptions::new();
    options.write(true).create(true).truncate(true);
    #[cfg(unix)]
    std::os::unix::fs::OpenOptionsExt::mode(&mut options, 0o600);
    std::io::Write::write_all(&mut options.open(&temporary)?, bytes)?;
    fs::rename(&temporary, path)?;
    Ok(())
}

/// Where a key comes from.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum KeySource {
    Environment,
    Stored,
}

/// The AI keys. An environment variable wins; otherwise Windows Credential Manager or the macOS
/// Keychain, and on Linux a file only the user can read.
#[derive(Debug, Clone)]
pub(crate) struct Keys {
    home: Home,
}

impl Keys {
    pub fn new(home: Home) -> Self {
        Self { home }
    }

    pub fn get(&self, provider: Provider) -> Option<(String, KeySource)> {
        let from_env = std::env::var(provider.variable()).ok().filter(|k| !k.trim().is_empty());
        from_env
            .map(|k| (k.trim().to_owned(), KeySource::Environment))
            .or_else(|| self.stored(provider).map(|k| (k, KeySource::Stored)))
    }

    /// Enough to tell two keys apart, and useless to anyone else.
    pub fn hint(&self, provider: Provider) -> Option<String> {
        let (key, _) = self.get(provider)?;
        let letters: Vec<char> = key.chars().collect();
        Some(if letters.len() < 12 {
            "…".into()
        } else {
            format!("…{}", letters[letters.len() - 4..].iter().collect::<String>())
        })
    }

    pub fn set(&self, provider: Provider, key: Option<&str>) -> Result<()> {
        let key = key.map(str::trim).filter(|k| !k.is_empty());
        #[cfg(any(windows, target_os = "macos"))]
        if let Ok(entry) = self.entry(provider) {
            let done = match key {
                Some(key) => entry.set_password(key),
                None => match entry.delete_credential() {
                    Err(keyring::Error::NoEntry) => Ok(()),
                    other => other,
                },
            };
            if done.is_ok() {
                return self.write_file(provider, None);
            }
        }
        self.write_file(provider, key)
    }

    #[cfg(any(windows, target_os = "macos"))]
    fn entry(&self, provider: Provider) -> keyring::Result<keyring::Entry> {
        keyring::Entry::new("Falcon", &format!("{}@{}", provider.as_str(), self.home.root().display()))
    }

    pub fn stored(&self, provider: Provider) -> Option<String> {
        #[cfg(any(windows, target_os = "macos"))]
        if let Some(key) = self.entry(provider).ok().and_then(|e| e.get_password().ok()) {
            return Some(key);
        }
        self.read_file().remove(&provider)
    }

    fn read_file(&self) -> BTreeMap<Provider, String> {
        fs::read(self.home.keys()).ok().and_then(|b| serde_json::from_slice(&b).ok()).unwrap_or_default()
    }

    fn write_file(&self, provider: Provider, key: Option<&str>) -> Result<()> {
        let mut keys = self.read_file();
        let changed = match key {
            Some(key) => keys.insert(provider, key.to_owned()).as_deref() != Some(key),
            None => keys.remove(&provider).is_some(),
        };
        if changed {
            write_private(&self.home.keys(), &serde_json::to_vec_pretty(&keys)?).map_err(|e| match e {
                Error::Io(e) => Error::Invalid(e.to_string()),
                other => other,
            })?;
        }
        Ok(())
    }
}
