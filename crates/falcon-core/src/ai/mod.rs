//! Talking to models. Providers only move JSON; what is asked lives in [`prompts`].

mod anthropic;
mod openai;
pub(crate) mod prompts;
mod schema;
mod transport;

use std::sync::Arc;

use async_trait::async_trait;
use schemars::JsonSchema;
use serde::de::DeserializeOwned;

use crate::error::{Error, Result};
use crate::locale::Locale;
use crate::settings::Provider;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Speaker {
    Person,
    Falcon,
}

/// A JPEG screenshot.
#[derive(Clone)]
pub struct Picture(pub Vec<u8>);

impl std::fmt::Debug for Picture {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(f, "Picture({} bytes)", self.0.len())
    }
}

#[derive(Debug, Clone)]
pub struct Turn {
    pub speaker: Speaker,
    pub text: String,
    pub pictures: Vec<Picture>,
}

impl Turn {
    pub fn person(text: impl Into<String>) -> Self {
        Self { speaker: Speaker::Person, text: text.into(), pictures: Vec::new() }
    }

    pub fn falcon(text: impl Into<String>) -> Self {
        Self { speaker: Speaker::Falcon, text: text.into(), pictures: Vec::new() }
    }
}

/// One request whose answer must be JSON of the given shape.
#[derive(Debug, Clone)]
pub struct Request {
    /// Names the task; also the schema name some providers ask for.
    pub task: &'static str,
    pub system: String,
    pub turns: Vec<Turn>,
    pub schema: serde_json::Value,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Speech {
    pub start_ms: i64,
    pub text: String,
}

#[derive(Debug, Clone, PartialEq, Eq, serde::Serialize)]
pub struct ModelInfo {
    pub id: String,
    pub name: String,
}

#[async_trait]
pub trait Model: Send + Sync {
    /// Returns the text of the reply, which should be one JSON object.
    async fn complete(&self, request: &Request) -> Result<String>;

    fn can_transcribe(&self) -> bool {
        false
    }

    async fn transcribe(&self, _wav: Vec<u8>, _name: &str, _locale: Locale) -> Result<Vec<Speech>> {
        Err(Error::NoTranscription)
    }
}

/// A provider for conversations plus, when there is an OpenAI key, speech recognition.
struct Connected {
    chat: Box<dyn Model>,
    speech: Option<openai::Speech>,
}

#[async_trait]
impl Model for Connected {
    async fn complete(&self, request: &Request) -> Result<String> {
        self.chat.complete(request).await
    }
    fn can_transcribe(&self) -> bool {
        self.speech.is_some()
    }
    async fn transcribe(&self, audio: Vec<u8>, name: &str, locale: Locale) -> Result<Vec<Speech>> {
        self.speech.as_ref().ok_or(Error::NoTranscription)?.transcribe(audio, name, locale).await
    }
}

/// Address of a provider. `FALCON_OPENAI_URL` and `FALCON_ANTHROPIC_URL` point Falcon at a company
/// proxy, or at a stand-in during tests.
fn address(provider: Provider) -> String {
    let (variable, usual) = match provider {
        Provider::OpenAi => ("FALCON_OPENAI_URL", openai::BASE_URL),
        Provider::Anthropic => ("FALCON_ANTHROPIC_URL", anthropic::BASE_URL),
    };
    let chosen = std::env::var(variable).ok().filter(|url| !url.trim().is_empty());
    chosen.map_or_else(|| usual.to_owned(), |url| url.trim().trim_end_matches('/').to_owned())
}

/// `speech` is the OpenAI key and the model that turns voice into text.
pub(crate) fn connect(provider: Provider, model: &str, key: &str, speech: Option<(String, String)>) -> Arc<dyn Model> {
    let chat: Box<dyn Model> = match provider {
        Provider::OpenAi => Box::new(openai::Chat::new(&address(provider), key, model)),
        Provider::Anthropic => Box::new(anthropic::Chat::new(&address(provider), key, model)),
    };
    Arc::new(Connected {
        chat,
        speech: speech.map(|(key, model)| openai::Speech::new(&address(Provider::OpenAi), &key, &model)),
    })
}

pub(crate) async fn list_models(provider: Provider, key: &str) -> Result<Vec<ModelInfo>> {
    match provider {
        Provider::OpenAi => openai::list_models(&address(provider), key).await,
        Provider::Anthropic => anthropic::list_models(&address(provider), key).await,
    }
}

const ATTEMPTS: usize = 3;

/// Asks for a `T`, sending a reply that does not fit back with the reason.
pub(crate) async fn generate<T: DeserializeOwned + JsonSchema>(
    model: &dyn Model,
    task: &'static str,
    system: String,
    turns: Vec<Turn>,
) -> Result<T> {
    let mut request = Request { task, system, turns, schema: schema::strict::<T>() };
    let mut problem = String::new();
    for _ in 0..ATTEMPTS {
        let reply = model.complete(&request).await?;
        match schema::parse(&reply) {
            Ok(value) => return Ok(value),
            Err(e) => problem = e.to_string(),
        }
        request.turns.push(Turn::falcon(if reply.trim().is_empty() { "{}".into() } else { reply }));
        request.turns.push(Turn::person(format!(
            "[system] That reply does not match the required JSON: {problem}. Reply again with one corrected JSON object."
        )));
    }
    Err(Error::InvalidReply(problem))
}
