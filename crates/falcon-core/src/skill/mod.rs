//! The skill itself: its content, how proposals merge into it, how it is written out.

pub mod merge;
pub mod model;
pub mod render;

pub use merge::{AnyClaim, Disagreement, Merged};
pub use model::{
    Check, Claim, ClaimView, Counts, Edit, Input, Note, Operator, Question, QuestionStatus, Rule, Section,
    SkillContent, Status, Step, Tool,
};
