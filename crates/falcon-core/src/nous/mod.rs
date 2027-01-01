//! Applying an approved skill to a case, and testing it before anyone relies on it.
//!
//! Nothing here acts on the outside world: the result is always a decision and a text.

mod cases;
mod rules;
mod runner;
mod testing;

pub use cases::{PastCase, read_cases};
pub use rules::{Outcome, evaluate, parse_day};
pub use runner::{BlockedStep, RuleUsed, RunRequest, RunResult, RunStatus, run_skill};
pub use testing::{Judgment, NewTest, SkillTest, TestOutcome};
