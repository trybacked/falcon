use serde::{Deserialize, Serialize};

/// Language of the interface and of the interviews.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Locale {
    It,
    #[default]
    En,
}

impl Locale {
    pub const ALL: [Self; 2] = [Self::It, Self::En];

    pub fn pick<'a>(self, it: &'a str, en: &'a str) -> &'a str {
        match self {
            Self::It => it,
            Self::En => en,
        }
    }

    /// Language code, as the speech API expects it.
    pub fn code(self) -> &'static str {
        self.pick("it", "en")
    }

    /// The language's own name.
    pub fn name(self) -> &'static str {
        self.pick("Italiano", "English")
    }

    /// Reads tags such as `it`, `it-IT` or `it_IT.UTF-8`. Anything else is English.
    pub fn from_tag(tag: &str) -> Self {
        if tag.to_ascii_lowercase().starts_with("it") { Self::It } else { Self::En }
    }
}
