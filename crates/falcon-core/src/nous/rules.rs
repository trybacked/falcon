use std::collections::BTreeMap;
use std::sync::LazyLock;

use jiff::civil::Date;
use regex::Regex;

use crate::skill::{Check, Operator};

/// Result of a check. A value that cannot be read is never guessed.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Outcome {
    Match,
    NoMatch,
    Unreadable,
}

impl From<bool> for Outcome {
    fn from(matches: bool) -> Self {
        if matches { Self::Match } else { Self::NoMatch }
    }
}

/// Reads `2026-12-14` and `14/12/2026`. Impossible dates are refused.
pub fn parse_day(value: &str) -> Option<Date> {
    static ISO: LazyLock<Option<Regex>> = LazyLock::new(|| Regex::new(r"^(\d{4})-(\d{2})-(\d{2})(?:[T\s].*)?$").ok());
    static EUROPEAN: LazyLock<Option<Regex>> =
        LazyLock::new(|| Regex::new(r"^(\d{1,2})[/.-](\d{1,2})[/.-](\d{4})$").ok());
    let value = value.trim();
    let (y, m, d) = if let Some(c) = ISO.as_ref()?.captures(value) {
        (c[1].parse().ok()?, c[2].parse().ok()?, c[3].parse().ok()?)
    } else {
        let c = EUROPEAN.as_ref()?.captures(value)?;
        (c[3].parse().ok()?, c[2].parse().ok()?, c[1].parse().ok()?)
    };
    Date::new(y, m, d).ok()
}

pub fn evaluate(check: &Check, inputs: &BTreeMap<String, String>, today: Date) -> Outcome {
    let value = inputs.get(&check.input).map(|v| v.trim()).filter(|v| !v.is_empty());
    let same = |v: &str| v.to_lowercase() == check.value.as_deref().unwrap_or_default().trim().to_lowercase();
    let day = |test: fn(&Date, &Date) -> bool| match value.and_then(parse_day) {
        Some(day) => test(&day, &today).into(),
        None => Outcome::Unreadable,
    };
    match check.operator {
        Operator::Present => value.is_some().into(),
        Operator::Absent => value.is_none().into(),
        Operator::Equals => value.map_or(Outcome::Unreadable, |v| same(v).into()),
        Operator::NotEquals => value.map_or(Outcome::Unreadable, |v| (!same(v)).into()),
        Operator::FutureDate => day(Date::gt),
        Operator::PastDate => day(Date::lt),
        Operator::TodayDate => day(Date::eq),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use jiff::civil::date;

    fn check(operator: Operator, value: Option<&str>, given: &str) -> Outcome {
        let inputs = BTreeMap::from([("x".to_owned(), given.to_owned())]);
        evaluate(&Check { input: "x".into(), operator, value: value.map(Into::into) }, &inputs, date(2026, 12, 14))
    }

    #[test]
    fn dates_in_both_forms() {
        assert_eq!(parse_day("2026-12-14"), parse_day("14/12/2026"));
        assert_eq!(parse_day("2026-02-30"), None);
        assert_eq!(parse_day("domani"), None);
    }

    #[test]
    fn checks_never_guess() {
        assert_eq!(check(Operator::FutureDate, None, "2026-12-20"), Outcome::Match);
        assert_eq!(check(Operator::PastDate, None, "2026-12-20"), Outcome::NoMatch);
        assert_eq!(check(Operator::TodayDate, None, "14/12/2026"), Outcome::Match);
        assert_eq!(check(Operator::FutureDate, None, "boh"), Outcome::Unreadable);
        assert_eq!(check(Operator::Absent, None, "  "), Outcome::Match);
        assert_eq!(check(Operator::Equals, Some("Gold"), " gold "), Outcome::Match);
        assert_eq!(check(Operator::Equals, Some("x"), ""), Outcome::Unreadable);
        assert_eq!(check(Operator::NotEquals, Some("x"), "y"), Outcome::Match);
    }
}
