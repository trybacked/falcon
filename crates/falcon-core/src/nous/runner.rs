use std::collections::BTreeMap;

use jiff::civil::Date;
use serde::{Deserialize, Serialize};

use super::rules::{Outcome, evaluate};
use crate::ai::Model;
use crate::ai::prompts::{self, Case};
use crate::error::Result;
use crate::locale::Locale;
use crate::skill::{SkillContent, Status};

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum RunStatus {
    Completed,
    NeedsInformation,
    /// A step needs a tool nobody made available.
    Blocked,
    HumanReview,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct RuleUsed {
    pub id: String,
    pub condition: String,
    pub decision: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct BlockedStep {
    pub id: String,
    pub instruction: String,
    pub tool: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RunResult {
    pub status: RunStatus,
    pub decision: String,
    pub summary: String,
    /// A text to use. Never proof that something was done.
    pub output: String,
    pub rules_used: Vec<RuleUsed>,
    pub human_actions: Vec<String>,
    pub blocked_steps: Vec<BlockedStep>,
    pub missing_inputs: Vec<String>,
    /// The decision came from a checkable rule and not from the model.
    pub deterministic: bool,
    pub as_of: Date,
    pub inputs: BTreeMap<String, String>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct RunRequest {
    pub inputs: BTreeMap<String, String>,
    pub case_text: String,
    pub as_of: Date,
    pub locale: Locale,
}

const NEEDS_INFORMATION: &str = "NEEDS_INFORMATION";
const HUMAN_REVIEW: &str = "HUMAN_REVIEW";

fn clean(inputs: BTreeMap<String, String>) -> BTreeMap<String, String> {
    inputs.into_iter().map(|(k, v)| (k, v.trim().to_owned())).filter(|(_, v)| !v.is_empty()).collect()
}

/// Applies a skill to a case: reads the inputs, lets checkable rules decide, then asks the model
/// for what is left.
pub async fn run_skill(model: &dyn Model, content: &SkillContent, request: RunRequest) -> Result<RunResult> {
    let mut inputs = clean(request.inputs);
    let required = || content.inputs.iter().filter(|i| i.required).map(|i| &i.name);
    if !request.case_text.trim().is_empty() && required().any(|name| !inputs.contains_key(name)) {
        for (name, value) in clean(prompts::read_inputs(model, content, &request.case_text).await?) {
            // What the person typed wins over what was read.
            inputs.entry(name).or_insert(value);
        }
    }
    let missing: Vec<_> = required().filter(|name| !inputs.contains_key(*name)).cloned().collect();
    let mut result = RunResult {
        status: RunStatus::NeedsInformation,
        decision: NEEDS_INFORMATION.into(),
        summary: String::new(),
        output: String::new(),
        rules_used: Vec::new(),
        human_actions: content.human_only_steps.iter().map(|n| n.text.clone()).collect(),
        blocked_steps: content
            .steps
            .iter()
            .filter_map(|s| {
                let tool = s.requires_tool.as_ref()?;
                let available = content.tools.iter().any(|t| &t.name == tool && t.available);
                (!available).then(|| BlockedStep {
                    id: s.id.clone(),
                    instruction: s.instruction.clone(),
                    tool: tool.clone(),
                })
            })
            .collect(),
        missing_inputs: missing,
        deterministic: true,
        as_of: request.as_of,
        inputs,
    };
    if !result.missing_inputs.is_empty() {
        result.summary = request
            .locale
            .pick(
                "Mancano informazioni obbligatorie: non è stata presa nessuna decisione.",
                "Required information is missing: no decision was taken.",
            )
            .into();
        return Ok(result);
    }

    let checked = content.rules.iter().find(|rule| {
        rule.check.as_ref().is_some_and(|check| evaluate(check, &result.inputs, request.as_of) == Outcome::Match)
    });
    let decided = checked.map(|rule| match (rule.status, &rule.outcome_code) {
        (Status::Unknown, _) => HUMAN_REVIEW,
        (_, Some(code)) => code.as_str(),
        (_, None) => rule.decision.as_str(),
    });
    let applied = prompts::apply(
        model,
        Case {
            content,
            inputs: &result.inputs,
            text: &request.case_text,
            decided: decided.zip(checked).map(|(decision, rule)| (decision, rule.id.as_str())),
            locale: request.locale,
        },
    )
    .await?;

    let used = checked.map_or(applied.rules_used, |rule| vec![rule.id.clone()]);
    result.rules_used = used
        .iter()
        .filter_map(|id| content.rules.iter().find(|r| &r.id == id))
        .map(|r| RuleUsed { id: r.id.clone(), condition: r.condition.clone(), decision: r.decision.clone() })
        .collect();
    result.deterministic = checked.is_some();
    result.decision = decided.map_or(applied.decision, str::to_owned);
    result.summary = applied.summary;
    result.output = applied.output;
    result.status = match result.decision.as_str() {
        NEEDS_INFORMATION => RunStatus::NeedsInformation,
        HUMAN_REVIEW => RunStatus::HumanReview,
        _ if !result.blocked_steps.is_empty() => RunStatus::Blocked,
        _ => RunStatus::Completed,
    };
    if result.status == RunStatus::NeedsInformation {
        result.missing_inputs = applied.needs_information;
    }
    Ok(result)
}
