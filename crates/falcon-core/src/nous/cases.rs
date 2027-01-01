use std::collections::BTreeMap;
use std::io::Read;

use crate::error::{Error, Result};
use crate::skill::{SkillContent, model::normalize};

/// Something that already happened, with the decision that was taken.
#[derive(Debug, Clone, PartialEq, Eq, Default)]
pub struct PastCase {
    pub name: String,
    pub inputs: BTreeMap<String, String>,
    pub text: String,
    pub expected_decision: Option<String>,
}

const NAME: [&str; 3] = ["name", "nome", "id"];
const TEXT: [&str; 4] = ["case", "caso", "description", "descrizione"];
const DECISION: [&str; 5] = ["decision", "decisione", "expected", "atteso", "esito"];

/// Reads past cases from CSV: a column for each input of the skill, plus `decision` and, if useful,
/// `case` and `name`. Commas and semicolons both work, because Excel uses either.
pub fn read_cases(mut csv: impl Read, skill: &SkillContent) -> Result<Vec<PastCase>> {
    let mut bytes = Vec::new();
    csv.read_to_end(&mut bytes)?;
    let text = String::from_utf8_lossy(&bytes).trim_start_matches('\u{feff}').to_owned();
    let header = text.lines().next().unwrap_or_default();
    let delimiter = if header.matches(';').count() > header.matches(',').count() { b';' } else { b',' };
    let mut reader = csv::ReaderBuilder::new().delimiter(delimiter).flexible(true).from_reader(text.as_bytes());
    let invalid = |e: csv::Error| Error::Invalid(e.to_string());

    let columns: Vec<String> = reader.headers().map_err(invalid)?.iter().map(str::to_owned).collect();
    let is = |column: &str, names: &[&str]| names.contains(&normalize(column).as_str());
    // An input called `id` stays an input.
    let input = |column: &str| skill.inputs.iter().find(|i| normalize(&i.name) == normalize(column));
    if !columns.iter().any(|c| input(c).is_some() || is(c, &TEXT)) {
        let wanted: Vec<_> = skill.inputs.iter().map(|i| i.name.as_str()).collect();
        return Err(Error::Invalid(format!("CSV: {} / case", wanted.join(", "))));
    }
    let mut cases = Vec::new();
    for (n, row) in reader.records().enumerate() {
        let row = row.map_err(invalid)?;
        let mut case = PastCase { name: format!("#{}", n + 1), ..PastCase::default() };
        for (column, value) in columns.iter().zip(row.iter()).filter(|(_, v)| !v.trim().is_empty()) {
            let value = value.trim().to_owned();
            if let Some(input) = input(column) {
                case.inputs.insert(input.name.clone(), value);
            } else if is(column, &NAME) {
                case.name = value;
            } else if is(column, &TEXT) {
                case.text = value;
            } else if is(column, &DECISION) {
                case.expected_decision = Some(value);
            }
        }
        if !case.inputs.is_empty() || !case.text.is_empty() {
            cases.push(case);
        }
    }
    Ok(cases)
}

#[cfg(test)]
mod tests {
    #![allow(clippy::unwrap_used)]
    use super::*;
    use crate::skill::Input;

    fn skill() -> SkillContent {
        let input = |name: &str| Input { name: name.into(), required: true, ..Input::default() };
        SkillContent { inputs: vec![input("Contract"), input("Reported at")], ..SkillContent::default() }
    }

    #[test]
    fn excel_and_plain_csv() {
        for csv in [
            "\u{feff}Nome;contract;reported at;Decisione\nRossi;Gold;2026-12-01;SEND\n;;;\n",
            "name,Contract,Reported At,decision\nRossi,Gold,2026-12-01,SEND\n",
        ] {
            let cases = read_cases(csv.as_bytes(), &skill()).unwrap();
            assert_eq!(cases.len(), 1);
            assert_eq!(cases[0].name, "Rossi");
            assert_eq!(cases[0].inputs["Contract"], "Gold");
            assert_eq!(cases[0].inputs["Reported at"], "2026-12-01");
            assert_eq!(cases[0].expected_decision.as_deref(), Some("SEND"));
        }
    }

    #[test]
    fn a_file_about_something_else_is_refused() {
        assert!(read_cases("a,b\n1,2\n".as_bytes(), &skill()).is_err());
    }
}
