<div align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/assets/logo-white.png" />
    <img src="docs/assets/logo.png" alt="Falcon" width="480" />
  </picture>
  <p>
    <strong>Learn how a customer really works</strong><br />
    Falcon interviews the people who do the job and turns it into skills you approve, test and give to agents
  </p>
  <p>
    <img src="https://img.shields.io/badge/Rust-2024-B7410E?style=for-the-badge&logo=rust&logoColor=white" alt="Rust" />
    <img src="https://img.shields.io/badge/AI-OpenAI_%7C_Claude-000000?style=for-the-badge" alt="OpenAI or Claude" />
    <img src="https://img.shields.io/badge/Platform-Windows_%7C_macOS_%7C_Linux-1B4D3E?style=for-the-badge" alt="Platforms" />
  </p>
</div>

What an agent needs to know about a company is rarely written down. It is in the head of the person who has answered the phone for ten years. Falcon asks them, one question at a time, and writes a **skill**: when the job starts, what you need to know, the steps, how decisions are made, the exceptions, and what must stay with a person.

Every line of a skill says how certain it is and where it comes from: an answer, a page of a document, a moment of a screen recording. Nothing is published until a person approves it.

Falcon is made for forward deployed engineers. You keep one library for each customer, on your computer.

This repository is the engine and the `falcon` command.

## Start

You need [Rust](https://rustup.rs) 1.90 or later and a key of OpenAI or Claude.

```bash
git clone https://github.com/trybacked/falcon.git
cd falcon
cargo install --path crates/falcon-cli

falcon init                                  # key, model, consent, first customer
falcon teach "Handle an urgent call"         # the interview
falcon import procedure.pdf price-list.xlsx
falcon review
falcon publish
falcon test --cases past-calls.csv
falcon export --format zip
```

| System | Also needs |
| ------ | ---------- |
| Windows | Visual Studio Build Tools with "Desktop development with C++" |
| macOS | 14 or later, Xcode command line tools. Permission for Screen Recording and Microphone the first time you record |
| Linux | `libasound2-dev libpipewire-0.3-dev libgbm-dev libclang-dev` |

[FFmpeg](https://ffmpeg.org) is needed only to import videos made elsewhere. Recording the screen and the voice does not use it.

## How it works

| Step | What happens |
| ---- | ------------ |
| **Interview** | Falcon asks one question at a time. People answer by typing, by voice, by showing the screen or with files |
| **Draft** | It grows after every answer. Each line is confirmed, deduced or unknown |
| **Disagreements** | A new answer never overwrites what a person confirmed: you choose between the two |
| **Publish** | You approve a version, under your name. It never changes again |
| **Test** | Try a case, or a CSV of cases already solved, and see how often Falcon decides as people did |
| **Export** | `SKILL.md`, JSON or a ZIP, ready for an agent |

A rule can be made **checkable**: "contract equals Gold". Those rules are decided by code, not by the AI, and the result says so.

## The command

| To | Run |
| -- | --- |
| Interview someone, and go on later | `falcon teach`, `falcon resume` |
| Show the work instead of explaining it | `falcon record --mic` |
| Give documents, spreadsheets, audio, videos | `falcon import` |
| Read what was understood and settle disagreements | `falcon review` |
| Approve, and see what changed | `falcon publish`, `falcon history` |
| Check it against real cases | `falcon test`, `falcon judge` |
| Keep customers apart, in the categories you make | `falcon customer`, `falcon customer category "Rossi" Logistics` |
| Keep the archive in another folder | `falcon archive move D:\Falcon` |
| See whether everything is in place | `falcon doctor` |

`falcon --help` lists the rest. With `--json` the result goes to stdout as one JSON value and nothing is asked. Exit codes: 0 ok, 1 failure, 2 usage, 3 setup, 4 not found, 5 conflict.

Moving the archive copies it, checks the copy and only then empties the old folder. If the folder is on a drive that is not connected, Falcon says so and never starts an empty archive in its place.

## Where the data goes

| Data | Leaves the computer |
| ---- | ------------------- |
| Archive, files, recordings | No |
| Keys | No. They are kept by Windows Credential Manager or macOS Keychain; on Linux in a file only you can read |
| Answers, documents, screenshots | Yes, to the provider you chose, and only after you agree |
| Voice | Yes, to OpenAI, which turns it into text. Without an OpenAI key, voice is off |

Screenshots and audio delete themselves after 7 days unless you change it. The text taken from them stays.

`OPENAI_API_KEY` and `ANTHROPIC_API_KEY` win over saved keys. `FALCON_HOME` decides where the archive is. `FALCON_OPENAI_URL` and `FALCON_ANTHROPIC_URL` point to a company proxy.

## Code

```
crates/
  falcon-core   everything Falcon knows how to do: archive, interviews, skills, tests, AI
  falcon-cli    the `falcon` command
```

[Architecture](docs/architecture.md) says how the parts fit and what must always be true.

```bash
cargo test --workspace
cargo clippy --workspace --all-targets
```

The first Falcon was written in TypeScript. Its last state is [here](https://github.com/trybacked/falcon/tree/d35b432), and this one does not read its archive.

## Licence

All rights reserved, see [LICENSE](LICENSE).
