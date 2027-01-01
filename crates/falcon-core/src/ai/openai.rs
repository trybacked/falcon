//! OpenAI: Chat Completions for conversations, Audio for speech.

use std::sync::atomic::{AtomicU8, Ordering};

use async_trait::async_trait;
use base64::Engine as _;
use base64::engine::general_purpose::STANDARD as BASE64;
use reqwest::multipart::{Form, Part};
use serde_json::{Value, json};

use super::{Model, ModelInfo, Request, Speaker, schema, transport};
use crate::error::{Error, Result};
use crate::locale::Locale;

pub(super) const BASE_URL: &str = "https://api.openai.com/v1";

/// How the shape of the reply is requested, from the strictest. Older models refuse the first ones.
const FORMATS: [Format; 3] = [Format::Schema, Format::Object, Format::Prompt];

#[derive(Clone, Copy, PartialEq, Eq)]
enum Format {
    Schema,
    Object,
    Prompt,
}

pub(super) struct Chat {
    base_url: String,
    key: String,
    model: String,
    /// Index into [`FORMATS`], remembered once a model refuses one.
    format: AtomicU8,
}

impl Chat {
    pub fn new(base_url: &str, key: &str, model: &str) -> Self {
        Self { base_url: base_url.into(), key: key.into(), model: model.into(), format: AtomicU8::new(0) }
    }

    fn body(&self, request: &Request, format: Format) -> Value {
        let mut system = request.system.clone();
        if format != Format::Schema {
            system += &schema::instructions(&request.schema);
        }
        let mut messages = vec![json!({ "role": "system", "content": system })];
        for turn in &request.turns {
            let role = if turn.speaker == Speaker::Person { "user" } else { "assistant" };
            let content = if turn.pictures.is_empty() {
                json!(turn.text)
            } else {
                let mut parts = vec![json!({ "type": "text", "text": turn.text })];
                parts.extend(turn.pictures.iter().map(|p| {
                    json!({ "type": "image_url", "image_url": { "url": format!("data:image/jpeg;base64,{}", BASE64.encode(&p.0)) } })
                }));
                json!(parts)
            };
            messages.push(json!({ "role": role, "content": content }));
        }
        let mut body = json!({ "model": self.model, "messages": messages });
        match format {
            Format::Schema => {
                body["response_format"] = json!({
                    "type": "json_schema",
                    "json_schema": { "name": request.task, "strict": true, "schema": request.schema }
                });
            }
            Format::Object => body["response_format"] = json!({ "type": "json_object" }),
            Format::Prompt => {}
        }
        body
    }
}

#[async_trait]
impl Model for Chat {
    async fn complete(&self, request: &Request) -> Result<String> {
        loop {
            let index = self.format.load(Ordering::Relaxed);
            let body = self.body(request, FORMATS[usize::from(index)]);
            let url = format!("{}/chat/completions", self.base_url);
            let reply =
                match transport::send(|| Ok(transport::client().post(&url).bearer_auth(&self.key).json(&body))).await {
                    Err(Error::Provider { status: 400, detail })
                        if usize::from(index) + 1 < FORMATS.len()
                            && (detail.contains("response_format") || detail.contains("json_schema")) =>
                    {
                        self.format.store(index + 1, Ordering::Relaxed);
                        continue;
                    }
                    other => other?,
                };
            let message = &reply["choices"][0]["message"];
            if message["refusal"].is_string() {
                return Err(Error::Refused);
            }
            return Ok(message["content"].as_str().unwrap_or_default().to_owned());
        }
    }
}

/// Models that cannot hold a conversation.
const NOT_CHAT: &[&str] = &[
    "embedding",
    "tts",
    "whisper",
    "dall-e",
    "image",
    "audio",
    "realtime",
    "moderation",
    "transcribe",
    "sora",
    "instruct",
    "davinci",
    "babbage",
    "search",
];

pub(super) async fn list_models(base_url: &str, key: &str) -> Result<Vec<ModelInfo>> {
    let url = format!("{base_url}/models");
    let reply = transport::send(|| Ok(transport::client().get(&url).bearer_auth(key))).await?;
    let mut models: Vec<(i64, ModelInfo)> = reply["data"]
        .as_array()
        .into_iter()
        .flatten()
        .filter_map(|m| Some((m["created"].as_i64().unwrap_or(0), m["id"].as_str()?)))
        .filter(|(_, id)| !NOT_CHAT.iter().any(|word| id.contains(word)))
        .map(|(created, id)| (created, ModelInfo { id: id.into(), name: id.into() }))
        .collect();
    models.sort_by(|a, b| b.0.cmp(&a.0).then_with(|| a.1.id.cmp(&b.1.id)));
    Ok(models.into_iter().map(|(_, m)| m).collect())
}

pub(super) struct Speech {
    base_url: String,
    key: String,
    model: String,
}

impl Speech {
    pub fn new(base_url: &str, key: &str, model: &str) -> Self {
        Self { base_url: base_url.into(), key: key.into(), model: model.into() }
    }

    pub async fn transcribe(&self, audio: Vec<u8>, name: &str, locale: Locale) -> Result<Vec<super::Speech>> {
        let url = format!("{}/audio/transcriptions", self.base_url);
        // Only Whisper reports when each sentence was said.
        let format = if self.model.starts_with("whisper") { "verbose_json" } else { "json" };
        let reply = transport::send(|| {
            let form = Form::new()
                .text("model", self.model.clone())
                .text("language", locale.code())
                .text("response_format", format)
                .part("file", Part::bytes(audio.clone()).file_name(name.to_owned()));
            Ok(transport::client().post(&url).bearer_auth(&self.key).multipart(form))
        })
        .await?;
        let mut spoken: Vec<_> = reply["segments"]
            .as_array()
            .into_iter()
            .flatten()
            .filter_map(|s| {
                let start_ms = (s["start"].as_f64().unwrap_or(0.0) * 1000.0).round() as i64;
                Some(super::Speech { start_ms, text: s["text"].as_str()?.trim().to_owned() })
            })
            .collect();
        if spoken.is_empty() {
            spoken.push(super::Speech {
                start_ms: 0,
                text: reply["text"].as_str().unwrap_or_default().trim().to_owned(),
            });
        }
        spoken.retain(|s| !s.text.is_empty());
        Ok(spoken)
    }
}

#[cfg(test)]
mod tests {
    #![allow(clippy::unwrap_used)]
    use wiremock::matchers::{body_partial_json, header, method, path};
    use wiremock::{Mock, MockServer, ResponseTemplate};

    use super::super::{Picture, Turn};
    use super::*;

    fn request() -> Request {
        let look = Turn { pictures: vec![Picture(vec![1, 2, 3])], ..Turn::person("look") };
        Request { task: "interview", system: "Be brief".into(), turns: vec![look], schema: json!({ "type": "object" }) }
    }

    fn answer(text: &str) -> ResponseTemplate {
        ResponseTemplate::new(200).set_body_json(json!({ "choices": [{ "message": { "content": text } }] }))
    }

    #[tokio::test]
    async fn pictures_and_schema_are_sent() {
        let server = MockServer::start().await;
        Mock::given(method("POST"))
            .and(path("/chat/completions"))
            .and(header("authorization", "Bearer key"))
            .and(body_partial_json(json!({
                "model": "m",
                "response_format": { "type": "json_schema", "json_schema": { "name": "interview", "strict": true } },
                "messages": [
                    { "role": "system", "content": "Be brief" },
                    { "role": "user", "content": [
                        { "type": "text", "text": "look" },
                        { "type": "image_url", "image_url": { "url": "data:image/jpeg;base64,AQID" } }
                    ]}
                ]
            })))
            .respond_with(answer("{}"))
            .expect(1)
            .mount(&server)
            .await;
        assert_eq!(Chat::new(&server.uri(), "key", "m").complete(&request()).await.unwrap(), "{}");
    }

    #[tokio::test]
    async fn an_older_model_is_asked_in_a_simpler_way_and_remembered() {
        let server = MockServer::start().await;
        let refusal =
            json!({ "error": { "message": "Invalid parameter: response_format json_schema is not supported" } });
        Mock::given(body_partial_json(json!({ "response_format": { "type": "json_schema" } })))
            .respond_with(ResponseTemplate::new(400).set_body_json(refusal))
            .expect(1)
            .mount(&server)
            .await;
        Mock::given(body_partial_json(json!({ "response_format": { "type": "json_object" } })))
            .respond_with(answer("{}"))
            .expect(2)
            .mount(&server)
            .await;
        let chat = Chat::new(&server.uri(), "key", "old");
        chat.complete(&request()).await.unwrap();
        chat.complete(&request()).await.unwrap();
    }

    #[tokio::test]
    async fn a_busy_provider_is_tried_again_and_a_wrong_key_is_not() {
        let server = MockServer::start().await;
        let busy = ResponseTemplate::new(429).insert_header("retry-after", "0");
        Mock::given(method("POST")).respond_with(busy).up_to_n_times(1).expect(1).mount(&server).await;
        Mock::given(method("POST")).respond_with(answer("{}")).expect(1).mount(&server).await;
        Chat::new(&server.uri(), "key", "m").complete(&request()).await.unwrap();

        let server = MockServer::start().await;
        let wrong = json!({ "error": { "message": "Incorrect API key" } });
        Mock::given(method("POST"))
            .respond_with(ResponseTemplate::new(401).set_body_json(wrong))
            .expect(1)
            .mount(&server)
            .await;
        let error = Chat::new(&server.uri(), "key", "m").complete(&request()).await.unwrap_err();
        assert!(matches!(error, Error::Provider { status: 401, detail } if detail == "Incorrect API key"));
    }

    #[tokio::test]
    async fn speech_comes_with_times() {
        let server = MockServer::start().await;
        let heard =
            json!({ "text": "a b", "segments": [{ "start": 1.25, "text": " a " }, { "start": 2.0, "text": "b" }] });
        Mock::given(path("/audio/transcriptions"))
            .respond_with(ResponseTemplate::new(200).set_body_json(heard))
            .mount(&server)
            .await;
        let spoken =
            Speech::new(&server.uri(), "key", "whisper-1").transcribe(vec![0], "a.wav", Locale::It).await.unwrap();
        assert_eq!(spoken[0], super::super::Speech { start_ms: 1250, text: "a".into() });
        assert_eq!(spoken.len(), 2);
    }

    #[tokio::test]
    async fn only_models_that_talk_are_offered_newest_first() {
        let server = MockServer::start().await;
        let models = json!({ "data": [
            { "id": "old-chat", "created": 1 }, { "id": "text-embedding-3", "created": 9 }, { "id": "new-chat", "created": 5 }
        ]});
        Mock::given(path("/models"))
            .respond_with(ResponseTemplate::new(200).set_body_json(models))
            .mount(&server)
            .await;
        let ids: Vec<_> = list_models(&server.uri(), "key").await.unwrap().into_iter().map(|m| m.id).collect();
        assert_eq!(ids, ["new-chat", "old-chat"]);
    }
}
