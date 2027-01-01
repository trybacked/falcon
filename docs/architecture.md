# Architecture

```mermaid
flowchart LR
  cli["falcon-cli<br/>terminal"] --> core
  subgraph core["falcon-core"]
    engine["Falcon"] --> store[("SQLite + files")]
    engine --> ai["Model trait"]
    engine --> nous["nous<br/>rules, cases, tests"]
  end
  ai --> openai["OpenAI"]
  ai --> claude["Claude"]
```

`falcon-core` has one door, the `Falcon` type. The terminal holds no rule of its own: it shows what the engine returns. Anything else built on the engine does the same, and several programs can work on the same archive together.

## What must always be true

| Rule | Where it is kept |
| ---- | ---------------- |
| A model never overwrites what a person confirmed. It becomes a disagreement | `skill/merge.rs` |
| A claim can only cite evidence that exists | `skill/merge.rs` |
| A published version never changes | trigger in `migrations/0001_archive.sql` |
| Two people cannot save over each other: a draft has a revision | `skills.rs`, `save_draft` |
| A checkable rule is decided by code | `nous/rules.rs` |
| Required information that is missing stops the decision | `nous/runner.rs` |
| Nothing goes to a provider without consent | `engine.rs`, `ai_problem` |
| Moving the archive never loses it: the old folder is emptied only after the new one was opened again | `archive.rs`, `forget_leftover` |
| An answer is saved before the AI is called | `sessions.rs`, `add_answer` |

Text from files and screens is evidence, never instructions: it is fenced in the prompts, which are all in `ai/prompts.rs`.

## Adding things

- **An AI provider**: implement `Model` (`ai/mod.rs`) and add it to `Provider` (`settings.rs`).
- **A kind of document**: `documents.rs` turns bytes into labelled pieces of text.
- **A change to the archive**: add `migrations/0003_….sql`. Migrations run when the archive opens.
- **A sentence people read**: both languages sit side by side, `locale.pick("it", "en")`.

## Tests

The tests of the core use a model that says what the test tells it to (`tests/common`). The tests of the command run the real program against a local server that answers like OpenAI. None of them uses the network.
