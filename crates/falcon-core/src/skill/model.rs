//! What a skill contains. The JSON form is stable: it is what `skill.json` exports.

use schemars::JsonSchema;
use serde::{Deserialize, Serialize};

/// How sure Falcon is about a claim.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "lowercase")]
pub enum Status {
    /// A person said it.
    Confirmed,
    /// Deduced from a screen, a file or an incomplete answer.
    #[default]
    Inferred,
    /// A person said they do not know.
    Unknown,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Edit {
    pub by: String,
    pub at: jiff::Timestamp,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "snake_case")]
pub enum Operator {
    Present,
    Absent,
    FutureDate,
    PastDate,
    TodayDate,
    Equals,
    NotEquals,
}

/// The part of a rule a computer can check without a model.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
pub struct Check {
    pub input: String,
    pub operator: Operator,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub value: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Default, Serialize, Deserialize)]
pub struct Input {
    pub name: String,
    #[serde(default)]
    pub description: String,
    #[serde(default)]
    pub required: bool,
}

#[derive(Debug, Clone, PartialEq, Eq, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Step {
    pub id: String,
    #[serde(default)]
    pub status: Status,
    #[serde(default)]
    pub evidence_ids: Vec<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub edited_by: Option<Edit>,
    pub instruction: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub requires_tool: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Rule {
    pub id: String,
    #[serde(default)]
    pub status: Status,
    #[serde(default)]
    pub evidence_ids: Vec<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub edited_by: Option<Edit>,
    pub condition: String,
    pub decision: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub check: Option<Check>,
    /// Short code such as `WAIT`, returned when `check` matches.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub outcome_code: Option<String>,
}

/// An exception, or something only a person may do.
#[derive(Debug, Clone, PartialEq, Eq, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Note {
    pub id: String,
    #[serde(default)]
    pub status: Status,
    #[serde(default)]
    pub evidence_ids: Vec<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub edited_by: Option<Edit>,
    pub text: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Default, Serialize, Deserialize)]
pub struct Tool {
    pub name: String,
    #[serde(default)]
    pub description: String,
    #[serde(default)]
    pub available: bool,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Default, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "lowercase")]
pub enum QuestionStatus {
    #[default]
    Open,
    Answered,
    Unknown,
}

#[derive(Debug, Clone, PartialEq, Eq, Default, Serialize, Deserialize)]
pub struct Question {
    pub id: String,
    pub question: String,
    #[serde(default)]
    pub status: QuestionStatus,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub answer: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct SkillContent {
    pub name: String,
    pub purpose: String,
    pub trigger: String,
    pub inputs: Vec<Input>,
    pub steps: Vec<Step>,
    pub rules: Vec<Rule>,
    pub exceptions: Vec<Note>,
    pub tools: Vec<Tool>,
    pub human_only_steps: Vec<Note>,
    pub expected_output: String,
    pub open_questions: Vec<Question>,
}

/// The four lists whose items carry a source.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum Section {
    Steps,
    Rules,
    Exceptions,
    HumanOnlySteps,
}

impl Section {
    pub const ALL: [Self; 4] = [Self::Steps, Self::Rules, Self::Exceptions, Self::HumanOnlySteps];

    pub fn as_str(self) -> &'static str {
        match self {
            Self::Steps => "steps",
            Self::Rules => "rules",
            Self::Exceptions => "exceptions",
            Self::HumanOnlySteps => "humanOnlySteps",
        }
    }

    pub fn parse(value: &str) -> Option<Self> {
        Self::ALL.into_iter().find(|s| s.as_str() == value)
    }
}

pub(crate) fn normalize(value: &str) -> String {
    value.split_whitespace().collect::<Vec<_>>().join(" ").to_lowercase()
}

/// Something a person taught or Falcon deduced, always tied to its evidence.
pub trait Claim: Clone {
    fn id(&self) -> &str;
    fn status(&self) -> Status;
    fn set_status(&mut self, status: Status);
    fn evidence_ids(&self) -> &[String];
    fn evidence_ids_mut(&mut self) -> &mut Vec<String>;
    fn set_edited_by(&mut self, edit: Edit);
    /// Equal signatures mean the same claim, whatever the spacing and case.
    fn signature(&self) -> String;
    /// One readable sentence.
    fn text(&self) -> String;
}

macro_rules! claim {
    ($type:ty, |$c:ident| $signature:expr, $text:expr) => {
        impl Claim for $type {
            fn id(&self) -> &str {
                &self.id
            }
            fn status(&self) -> Status {
                self.status
            }
            fn set_status(&mut self, status: Status) {
                self.status = status;
            }
            fn evidence_ids(&self) -> &[String] {
                &self.evidence_ids
            }
            fn evidence_ids_mut(&mut self) -> &mut Vec<String> {
                &mut self.evidence_ids
            }
            fn set_edited_by(&mut self, edit: Edit) {
                self.edited_by = Some(edit);
            }
            fn signature(&self) -> String {
                let $c = self;
                $signature
            }
            fn text(&self) -> String {
                let $c = self;
                $text
            }
        }
    };
}

claim!(
    Step,
    |s| format!("{}|{}", normalize(&s.instruction), normalize(s.requires_tool.as_deref().unwrap_or_default())),
    s.instruction.clone()
);
claim!(
    Rule,
    |r| format!(
        "{}|{}|{:?}|{}",
        normalize(&r.condition),
        normalize(&r.decision),
        r.check,
        normalize(r.outcome_code.as_deref().unwrap_or_default())
    ),
    format!("{} → {}", r.condition, r.decision)
);
claim!(Note, |n| normalize(&n.text), n.text.clone());

/// Runs the same code on each of the four lists of claims.
macro_rules! each_section {
    ($content:expr, |$section:ident, $list:ident| $body:expr) => {{
        {
            let ($section, $list) = ($crate::skill::Section::Steps, &mut $content.steps);
            $body;
        }
        {
            let ($section, $list) = ($crate::skill::Section::Rules, &mut $content.rules);
            $body;
        }
        {
            let ($section, $list) = ($crate::skill::Section::Exceptions, &mut $content.exceptions);
            $body;
        }
        {
            let ($section, $list) = ($crate::skill::Section::HumanOnlySteps, &mut $content.human_only_steps);
            $body;
        }
    }};
}
pub(crate) use each_section;

/// A claim without its type, for lists that mix sections.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ClaimView {
    pub section: Section,
    pub id: String,
    pub status: Status,
    pub evidence_ids: Vec<String>,
    pub signature: String,
    pub text: String,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Default, Serialize)]
pub struct Counts {
    pub confirmed: usize,
    pub inferred: usize,
    pub unknown: usize,
}

impl Counts {
    pub fn total(self) -> usize {
        self.confirmed + self.inferred + self.unknown
    }
}

impl SkillContent {
    pub fn named(name: impl Into<String>) -> Self {
        Self { name: name.into(), ..Self::default() }
    }

    pub fn claims(&self) -> Vec<ClaimView> {
        fn view<C: Claim>(section: Section, list: &[C]) -> impl Iterator<Item = ClaimView> + '_ {
            list.iter().map(move |c| ClaimView {
                section,
                id: c.id().to_owned(),
                status: c.status(),
                evidence_ids: c.evidence_ids().to_vec(),
                signature: c.signature(),
                text: c.text(),
            })
        }
        view(Section::Steps, &self.steps)
            .chain(view(Section::Rules, &self.rules))
            .chain(view(Section::Exceptions, &self.exceptions))
            .chain(view(Section::HumanOnlySteps, &self.human_only_steps))
            .collect()
    }

    pub fn counts(&self) -> Counts {
        let mut counts = Counts::default();
        for claim in self.claims() {
            match claim.status {
                Status::Confirmed => counts.confirmed += 1,
                Status::Inferred => counts.inferred += 1,
                Status::Unknown => counts.unknown += 1,
            }
        }
        counts
    }

    pub fn evidence_ids(&self) -> Vec<String> {
        let mut ids: Vec<String> = Vec::new();
        for id in self.claims().into_iter().flat_map(|c| c.evidence_ids) {
            if !ids.contains(&id) {
                ids.push(id);
            }
        }
        ids
    }

    /// Rewrites every evidence id; ids mapped to `None` are dropped.
    pub fn map_evidence(mut self, map: impl Fn(&str) -> Option<String>) -> Self {
        each_section!(self, |_section, list| for claim in list.iter_mut() {
            let ids = claim.evidence_ids_mut();
            *ids = ids.iter().filter_map(|id| map(id)).collect();
        });
        self
    }

    /// Drops rows a person left empty while editing.
    pub fn without_empty_rows(mut self) -> Self {
        let filled = |s: &str| !s.trim().is_empty();
        self.inputs.retain(|i| filled(&i.name));
        self.steps.retain(|s| filled(&s.instruction));
        self.rules.retain(|r| filled(&r.condition) && filled(&r.decision));
        self.exceptions.retain(|n| filled(&n.text));
        self.human_only_steps.retain(|n| filled(&n.text));
        self.tools.retain(|t| filled(&t.name));
        self
    }
}
