//! Merging what a model proposes into the draft, without ever overwriting a person.

use std::collections::HashSet;

use super::model::{
    Claim, Edit, Note, Question, QuestionStatus, Rule, Section, SkillContent, Status, Step, Tool, each_section,
    normalize,
};

/// A claim of any section.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum AnyClaim {
    Step(Step),
    Rule(Rule),
    Note(Note),
}

macro_rules! on_claim {
    ($value:expr, $c:ident => $body:expr) => {
        match $value {
            AnyClaim::Step($c) => $body,
            AnyClaim::Rule($c) => $body,
            AnyClaim::Note($c) => $body,
        }
    };
}

impl AnyClaim {
    pub fn text(&self) -> String {
        on_claim!(self, c => c.text())
    }

    pub fn signature(&self) -> String {
        on_claim!(self, c => c.signature())
    }

    pub(crate) fn to_json(&self) -> serde_json::Result<String> {
        on_claim!(self, c => serde_json::to_string(c))
    }

    pub(crate) fn from_json(section: Section, json: &str) -> serde_json::Result<Self> {
        Ok(match section {
            Section::Steps => Self::Step(serde_json::from_str(json)?),
            Section::Rules => Self::Rule(serde_json::from_str(json)?),
            Section::Exceptions | Section::HumanOnlySteps => Self::Note(serde_json::from_str(json)?),
        })
    }
}

impl From<Step> for AnyClaim {
    fn from(value: Step) -> Self {
        Self::Step(value)
    }
}
impl From<Rule> for AnyClaim {
    fn from(value: Rule) -> Self {
        Self::Rule(value)
    }
}
impl From<Note> for AnyClaim {
    fn from(value: Note) -> Self {
        Self::Note(value)
    }
}

/// The proposal disagrees with something a person confirmed: a person decides.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Disagreement {
    pub section: Section,
    pub item_id: String,
    pub existing: AnyClaim,
    pub proposed: AnyClaim,
}

#[derive(Debug, Clone, Default)]
pub struct Merged {
    pub content: SkillContent,
    pub disagreements: Vec<Disagreement>,
    pub changed: bool,
}

fn union(a: &[String], b: &[String]) -> Vec<String> {
    let mut all = a.to_vec();
    all.extend(b.iter().filter(|id| !a.contains(id)).cloned());
    all
}

fn merge_claims<C: Claim + Into<AnyClaim>>(
    section: Section,
    items: &mut Vec<C>,
    proposed: &[C],
    known_evidence: &HashSet<String>,
    disagreements: &mut Vec<Disagreement>,
) -> bool {
    let mut changed = false;
    for candidate in proposed {
        let mut candidate = candidate.clone();
        candidate.evidence_ids_mut().retain(|id| known_evidence.contains(id));
        let Some(existing) = items.iter_mut().find(|c| c.id() == candidate.id()) else {
            items.push(candidate);
            changed = true;
            continue;
        };
        let evidence = union(existing.evidence_ids(), candidate.evidence_ids());
        if existing.signature() == candidate.signature() {
            let promoted = candidate.status() == Status::Confirmed && existing.status() != Status::Confirmed;
            if promoted {
                existing.set_status(Status::Confirmed);
            }
            if promoted || evidence.len() != existing.evidence_ids().len() {
                *existing.evidence_ids_mut() = evidence;
                changed = true;
            }
        } else if existing.status() == Status::Confirmed {
            disagreements.push(Disagreement {
                section,
                item_id: existing.id().to_owned(),
                existing: existing.clone().into(),
                proposed: candidate.into(),
            });
        } else {
            *candidate.evidence_ids_mut() = evidence;
            *existing = candidate;
            changed = true;
        }
    }
    changed
}

fn merge_questions(items: &mut Vec<Question>, proposed: Vec<Question>) -> bool {
    let mut changed = false;
    for question in proposed {
        match items.iter_mut().find(|q| q.id == question.id) {
            None => {
                items.push(question);
                changed = true;
            }
            Some(existing) if existing.status == QuestionStatus::Open && question.status != QuestionStatus::Open => {
                existing.status = question.status;
                existing.answer = question.answer;
                changed = true;
            }
            Some(_) => {}
        }
    }
    changed
}

/// Applies a proposal to a draft.
///
/// * Confirmed claims are never replaced: a different proposal becomes a [`Disagreement`].
/// * Nothing is ever deleted, and evidence the archive does not know is dropped.
/// * A model can name a tool but never declare it available.
pub fn merge(current: &SkillContent, mut proposed: SkillContent, known_evidence: &HashSet<String>) -> Merged {
    let mut merged = Merged { content: current.clone(), ..Merged::default() };
    let content = &mut merged.content;

    for (field, value) in [
        (&mut content.name, &proposed.name),
        (&mut content.purpose, &proposed.purpose),
        (&mut content.trigger, &proposed.trigger),
        (&mut content.expected_output, &proposed.expected_output),
    ] {
        if field.trim().is_empty() && !value.trim().is_empty() {
            field.clone_from(value);
            merged.changed = true;
        }
    }
    for input in proposed.inputs.drain(..) {
        if !content.inputs.iter().any(|i| normalize(&i.name) == normalize(&input.name)) {
            content.inputs.push(input);
            merged.changed = true;
        }
    }
    for tool in proposed.tools.drain(..) {
        if !content.tools.iter().any(|t| normalize(&t.name) == normalize(&tool.name)) {
            content.tools.push(Tool { available: false, ..tool });
            merged.changed = true;
        }
    }

    let (found, changed) = (&mut merged.disagreements, &mut merged.changed);
    *changed |= merge_claims(Section::Steps, &mut content.steps, &proposed.steps, known_evidence, found);
    *changed |= merge_claims(Section::Rules, &mut content.rules, &proposed.rules, known_evidence, found);
    *changed |= merge_claims(Section::Exceptions, &mut content.exceptions, &proposed.exceptions, known_evidence, found);
    *changed |= merge_claims(
        Section::HumanOnlySteps,
        &mut content.human_only_steps,
        &proposed.human_only_steps,
        known_evidence,
        found,
    );
    *changed |= merge_questions(&mut content.open_questions, proposed.open_questions);
    merged
}

/// Accepts the proposed side of a disagreement in the name of a person.
pub fn accept(
    mut content: SkillContent,
    item_id: &str,
    proposed: &AnyClaim,
    section: Section,
    edit: &Edit,
) -> SkillContent {
    fn replace<C: Claim>(list: &mut [C], item_id: &str, proposed: &C, edit: &Edit) {
        if let Some(item) = list.iter_mut().find(|c| c.id() == item_id) {
            let evidence = union(item.evidence_ids(), proposed.evidence_ids());
            *item = proposed.clone();
            *item.evidence_ids_mut() = evidence;
            item.set_status(Status::Confirmed);
            item.set_edited_by(edit.clone());
        }
    }
    match (section, proposed) {
        (Section::Steps, AnyClaim::Step(c)) => replace(&mut content.steps, item_id, c, edit),
        (Section::Rules, AnyClaim::Rule(c)) => replace(&mut content.rules, item_id, c, edit),
        (Section::Exceptions, AnyClaim::Note(c)) => replace(&mut content.exceptions, item_id, c, edit),
        (Section::HumanOnlySteps, AnyClaim::Note(c)) => replace(&mut content.human_only_steps, item_id, c, edit),
        _ => {}
    }
    content
}

/// Marks one claim as confirmed by a person. Returns whether it exists.
pub fn confirm(content: &mut SkillContent, section: Section, item_id: &str, edit: &Edit) -> bool {
    let mut found = false;
    each_section!(content, |current, list| if current == section
        && let Some(claim) = list.iter_mut().find(|c| c.id() == item_id)
    {
        claim.set_status(Status::Confirmed);
        claim.set_edited_by(edit.clone());
        found = true;
    });
    found
}

/// Attributes to a person every claim they changed since `previous`.
pub fn attribute_changes(previous: &SkillContent, next: &mut SkillContent, edit: &Edit) {
    let before: Vec<_> = previous.claims();
    each_section!(next, |section, list| for claim in list.iter_mut() {
        let same = before.iter().any(|b| {
            b.section == section && b.id == claim.id() && b.signature == claim.signature() && b.status == claim.status()
        });
        if !same {
            claim.set_edited_by(edit.clone());
        }
    });
}
