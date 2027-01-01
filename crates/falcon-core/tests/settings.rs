#![allow(clippy::unwrap_used)]
use falcon_core::{Error, Falcon, Home, KeySource, Provider};

/// One test, because it relies on the process having no provider keys in its environment.
#[test]
fn nothing_is_sent_before_key_model_and_consent() {
    if std::env::var_os("OPENAI_API_KEY").is_some() || std::env::var_os("ANTHROPIC_API_KEY").is_some() {
        return;
    }
    let dir = tempfile::tempdir().unwrap();
    let falcon = Falcon::open(Home::at(dir.path())).unwrap();
    assert!(matches!(falcon.ai_problem(), Some(Error::MissingKey)));
    falcon.set_key(Provider::Anthropic, Some("  sk-ant-secret ")).unwrap();
    assert!(matches!(falcon.ai_problem(), Some(Error::MissingKey)), "the other provider is selected");
    falcon.update_settings(|s| s.provider = Provider::Anthropic).unwrap();
    assert!(matches!(falcon.ai_problem(), Some(Error::MissingModel)));
    falcon.update_settings(|s| drop(s.models.insert(Provider::Anthropic, "claude".into()))).unwrap();
    assert!(matches!(falcon.ai_problem(), Some(Error::ConsentRequired)));
    falcon.update_settings(|s| s.consent = true).unwrap();
    assert!(falcon.ai_problem().is_none());
    assert!(!falcon.can_transcribe(), "speech needs an OpenAI key");

    let settings = std::fs::read_to_string(dir.path().join("settings.json")).unwrap();
    assert!(!settings.contains("sk-ant"), "keys are never in the settings");
    #[cfg(target_os = "linux")]
    {
        use std::os::unix::fs::PermissionsExt as _;
        let mode = std::fs::metadata(dir.path().join("keys.json")).unwrap().permissions().mode();
        assert_eq!(mode & 0o777, 0o600);
    }
    let again = Falcon::open(Home::at(dir.path())).unwrap();
    assert_eq!(again.key_source(Provider::Anthropic), Some(KeySource::Stored));
    again.set_key(Provider::Anthropic, None).unwrap();
    assert_eq!(again.key_source(Provider::Anthropic), None);
}
