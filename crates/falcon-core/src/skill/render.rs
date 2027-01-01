//! `SKILL.md`: the portable form of a skill, readable by people and agents.

use std::fmt::Write as _;
use std::sync::LazyLock;

use regex::Regex;
use unicode_normalization::UnicodeNormalization as _;

use super::model::{QuestionStatus, SkillContent, Status};

static SECRETS: LazyLock<Vec<Regex>> = LazyLock::new(|| {
    [
        r"\bsk-[A-Za-z0-9_-]{16,}\b",
        r"\bAKIA[0-9A-Z]{16}\b",
        r"\bgh[pousr]_[A-Za-z0-9]{20,}\b",
        r"(?i)\bBearer\s+[A-Za-z0-9._~+/=-]{16,}",
        r#"(?i)\b(?:api[_-]?key|secret|token|password|passwd|pwd)\b\s*[:=]\s*["']?[^\s"',;]{6,}"#,
        r"(?s)-----BEGIN [A-Z ]*PRIVATE KEY-----.*?-----END [A-Z ]*PRIVATE KEY-----",
    ]
    .into_iter()
    .filter_map(|p| Regex::new(p).ok())
    .collect()
});

/// Replaces anything that looks like a credential.
pub fn redact(text: &str) -> String {
    SECRETS.iter().fold(text.to_owned(), |acc, re| re.replace_all(&acc, "[REDACTED]").into_owned())
}

/// Redacts every string of a JSON value.
pub fn redact_json(value: serde_json::Value) -> serde_json::Value {
    use serde_json::Value;
    match value {
        Value::String(s) => Value::String(redact(&s)),
        Value::Array(items) => Value::Array(items.into_iter().map(redact_json).collect()),
        Value::Object(map) => Value::Object(map.into_iter().map(|(k, v)| (k, redact_json(v))).collect()),
        other => other,
    }
}

/// `Èsempio Nuovo!` becomes `esempio-nuovo`.
pub fn slug(name: &str) -> String {
    let mut out = String::new();
    for c in name.to_lowercase().nfd().filter(|c| !('\u{300}'..='\u{36f}').contains(c)) {
        if c.is_ascii_alphanumeric() {
            out.push(c);
        } else if !out.is_empty() && !out.ends_with('-') {
            out.push('-');
        }
    }
    out.truncate(60);
    let out = out.trim_end_matches('-');
    if out.is_empty() { "skill".into() } else { out.into() }
}

fn label(status: Status) -> &'static str {
    match status {
        Status::Confirmed => "confirmed",
        Status::Inferred => "inferred",
        Status::Unknown => "unknown",
    }
}

fn or_missing(text: &str) -> &str {
    if text.trim().is_empty() { "_Not specified._" } else { text }
}

/// Renders a skill as Markdown with front matter. Credentials are always redacted.
pub fn markdown(content: &SkillContent, skill_id: &str, version: i64) -> String {
    let mut md = String::new();
    // Writing to a String cannot fail.
    let _ = write_markdown(&mut md, content, skill_id, version);
    redact(&md)
}

fn write_markdown(md: &mut String, c: &SkillContent, skill_id: &str, version: i64) -> std::fmt::Result {
    let description = if c.purpose.trim().is_empty() { &c.name } else { &c.purpose };
    let description = description.split_whitespace().collect::<Vec<_>>().join(" ");
    writeln!(md, "---\nname: {}\ndescription: {}\n---\n", slug(&c.name), serde_json::Value::from(description))?;
    writeln!(md, "# {}\n", c.name)?;
    writeln!(
        md,
        "> Falcon skill `{skill_id}` v{version}. Taught and approved by people. A passed test shows it works on that case; \
         it does not certify that the whole process can run on its own.\n"
    )?;
    writeln!(md, "## Purpose\n{}\n", or_missing(&c.purpose))?;
    writeln!(md, "## Trigger\n{}\n", or_missing(&c.trigger))?;
    if !c.inputs.is_empty() {
        writeln!(md, "## Inputs")?;
        for i in &c.inputs {
            let need = if i.required { "required" } else { "optional" };
            let detail = if i.description.is_empty() { String::new() } else { format!(": {}", i.description) };
            writeln!(md, "- `{}` ({need}){detail}", i.name)?;
        }
        writeln!(md)?;
    }
    if !c.steps.is_empty() {
        writeln!(md, "## Procedure")?;
        for (n, s) in c.steps.iter().enumerate() {
            let tool = s.requires_tool.as_ref().map(|t| format!(" (requires tool `{t}`)")).unwrap_or_default();
            writeln!(md, "{}. {} _[{}]_{tool}", n + 1, s.instruction, label(s.status))?;
        }
        writeln!(md)?;
    }
    if !c.rules.is_empty() {
        writeln!(md, "## Decision rules")?;
        for r in &c.rules {
            let code = r.outcome_code.as_ref().map(|o| format!(" (`{o}`)")).unwrap_or_default();
            writeln!(md, "- **If** {} **then** {}{code} _[{}]_", r.condition, r.decision, label(r.status))?;
        }
        writeln!(
            md,
            "\nRules marked `inferred` were not stated explicitly. Rules marked `unknown` must go to a person.\n"
        )?;
    }
    if !c.exceptions.is_empty() {
        writeln!(md, "## Exceptions")?;
        for n in &c.exceptions {
            writeln!(md, "- {} _[{}]_", n.text, label(n.status))?;
        }
        writeln!(md)?;
    }
    if !c.human_only_steps.is_empty() {
        writeln!(md, "## Human-only steps (do not perform; hand over to a person)")?;
        for n in &c.human_only_steps {
            writeln!(md, "- {}", n.text)?;
        }
        writeln!(md)?;
    }
    writeln!(md, "## Tools")?;
    if c.tools.is_empty() {
        writeln!(md, "- None. Produce text only; do not send messages, place calls or change external systems.")?;
    }
    for t in &c.tools {
        let note = if t.available { "" } else { " (not available: treat the steps that need it as blocked)" };
        writeln!(md, "- `{}`{note}", t.name)?;
    }
    writeln!(md, "\n## Expected output\n{}\n", or_missing(&c.expected_output))?;
    let open: Vec<_> = c.open_questions.iter().filter(|q| q.status != QuestionStatus::Answered).collect();
    if !open.is_empty() {
        writeln!(md, "## Open questions")?;
        for q in open {
            let note =
                if q.status == QuestionStatus::Unknown { " _(the person interviewed does not know)_" } else { "" };
            writeln!(md, "- {}{note}", q.question)?;
        }
        writeln!(md)?;
    }
    writeln!(
        md,
        "## When information is missing\nIf a required input is absent or no rule applies, ask instead of guessing."
    )
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn credentials_never_leave() {
        let text = "sk-abcdefghijklmnopqrstuv Bearer abcdefghijklmnopqrstuvwxyz password=hunter22 AKIAABCDEFGHIJKLMNOP";
        let clean = redact(text);
        for secret in ["sk-abc", "abcdefghijklmnopqrstuvwxyz", "hunter22", "AKIA"] {
            assert!(!clean.contains(secret), "{clean}");
        }
        assert_eq!(redact("The password is changed monthly"), "The password is changed monthly");
    }

    #[test]
    fn slugs() {
        assert_eq!(slug("Èsempio Nuovo!"), "esempio-nuovo");
        assert_eq!(slug("¿?"), "skill");
    }
}
