<div align="center">
  <picture>
    <img src="docs/assets/logo.png" alt="Falcon" width="420" />
  </picture>
  <p>
    <strong>Teach an AI a skill from your terminal</strong><br />
    Explain or show the work, review the draft, publish a versioned skill, test it, export it. All local, no UI
  </p>
  <p>
    <img src="https://img.shields.io/badge/Node.js-20+-5FA04E?style=for-the-badge&logo=nodedotjs&logoColor=white" alt="Node.js 20+" />
    <img src="https://img.shields.io/badge/TypeScript-CLI-3178C6?style=for-the-badge&logo=typescript&logoColor=white" alt="TypeScript" />
    <img src="https://img.shields.io/badge/Vercel_AI_Gateway-required-000000?style=for-the-badge&logo=vercel&logoColor=white" alt="Vercel AI Gateway" />
    <img src="https://img.shields.io/badge/Platform-macOS_%7C_Windows_%7C_Linux-1B4D3E?style=for-the-badge" alt="Platforms" />
  </p>
</div>

Knowledge about how work really gets done lives in people's heads and screens. Falcon turns it into a **skill**: you explain it in words, show it on screen, or import existing files, and Falcon interviews you, builds an editable **draft**, and publishes a **versioned skill** you can test and export for agents.

Everything runs in your terminal and on your machine. The archive (embedded PostgreSQL via PGlite, files, recordings) is local; there is no cloud and no UI. AI calls always go through **[Vercel AI Gateway](https://vercel.com/ai-gateway)** and only after your explicit consent. Falcon does not replace your systems of record: it focuses on **traceable evidence**, **privacy** and **reviewable outputs** you approve before anything is published.

---

## Quick start

```bash
npm install -g @trybacked/falcon
falcon init            # archive, AI Gateway key, consent
falcon doctor          # environment, Gateway, FFmpeg, screen recording

falcon teach "Handle a customer complaint"
falcon review
falcon publish
falcon test --case "A customer reports a late delivery"
falcon export -o out    # ZIP by default
```

`falcon --help` and `falcon doctor` work without a key. In PowerShell set the key with `$env:AI_GATEWAY_API_KEY = "..."`, on macOS/Linux with `export AI_GATEWAY_API_KEY=...`; or just run `falcon init`.

**Contributors** (from source):

```bash
git clone https://github.com/trybacked/falcon.git
cd falcon && npm install
npm run build && node dist/falcon.cjs --help
```

---

## Skill model

| Artifact | Meaning |
| -------- | ------- |
| **Workspace** | A local space that owns skills and sessions (`falcon workspace`) |
| **Session** | One teaching run: conversation, recordings, documents, evidence |
| **Evidence** | Timestamped frames, narration and document excerpts, each citable |
| **Draft** | Editable skill with revisions; conflicts are resolved in `review` |
| **Version** | Immutable, approved snapshot created by `publish` |
| **Test** | A published skill tried on a case, then judged with `judge` |

```mermaid
flowchart LR
  teach["teach · record · import"] --> evidence["Evidence"]
  evidence --> draft["Draft"]
  draft --> review["Review"]
  review --> publish["Publish version"]
  publish --> test["Test · judge"]
  publish --> export["Export SKILL.md · JSON · ZIP"]
```

---

## Operating model

| Step | Question | What happens |
| ---- | -------- | ------------ |
| **Teach** | What is the skill? | `teach` interviews you; `resume` continues after an interruption |
| **Show** | How is it done? | `record` captures screen and microphone; `import` adds videos, PDFs, notes |
| **Review** | Is the draft right? | `review` shows the draft and resolves conflicts |
| **Publish** | Is it approved? | `publish` creates a new immutable version |
| **Test** | Does it work? | `test` applies it to a case; `judge <test> pass\|fail` records the outcome |
| **Export** | How do agents get it? | `export` writes `SKILL.md`, JSON or ZIP |

---

## Command reference

Global: `--json` (result on stdout, never prompts) · `--lang it|en` · `--home <dir>` · `--no-color` · `--version`. Progress and errors go to stderr.

| Command | Phase | Result |
| ------- | ----- | ------ |
| `falcon init` | Setup | Archive, Gateway key and consent |
| `falcon doctor` | Setup | Checks Node, archive, Gateway, FFmpeg, recording |
| `falcon teach [goal]` | Teach | Guided interview (`-f <file>` or `-f -` reads the goal; `--show` for goals shown with files) |
| `falcon resume [session]` | Teach | Continues a session |
| `falcon record [--mic] [-d <seconds>] [-y]` | Show | Screen (and microphone) to `<archive>/recordings` |
| `falcon import <files...>` | Show | Adds recordings, documents, voice notes |
| `falcon review [skill]` | Review | Shows the draft (`--format readable\|markdown\|json`), `--edit` to change it |
| `falcon publish [skill] [-n <note>] [-y]` | Publish | New approved version |
| `falcon test [skill]` / `falcon judge <test> pass\|fail` | Test | Stored test (`-c`, `--case-file`, `-i name=value`, `--fixtures`) and its verdict |
| `falcon run [skill]` | Test | Applies a skill to a case (same options), stores nothing |
| `falcon export [skill] [--format md\|json\|zip] [-o <path>]` | Export | `SKILL.md`, JSON or ZIP (default) |
| `falcon skills list\|archive\|restore\|delete` · `falcon history <skill>` | Library | Browse and manage skills |
| `falcon sessions list\|show\|delete` · `falcon workspace list\|create\|use` | Library | Sessions and local workspaces |
| `falcon cleanup` | Maintenance | Deletes recordings past retention |

If a skill or session is omitted, the most recent one is used (or you are asked, on a terminal).

**Exit codes:** 0 ok · 1 failure · 2 usage · 3 setup (Gateway/FFmpeg) · 4 not found · 5 conflict or validation · 6 archive in use · 130 interrupted

---

## Screen recording

| System | Needs |
| ------ | ----- |
| Windows | FFmpeg (gdigrab, dshow microphone) |
| macOS | FFmpeg; Screen Recording and Microphone permission for your terminal |
| Linux X11 | FFmpeg, `xdpyinfo`, PulseAudio for the microphone |
| Linux Wayland | FFmpeg, `wf-recorder` |

Stop with Ctrl+C or `q`. Importing videos also needs FFmpeg. `falcon doctor` reports what is missing.

---

## Data residency

| Data | Leaves the machine |
| ---- | ------------------ |
| Archive, files, recordings | **No** — under the archive directory (`--home` / `FALCON_HOME`) |
| Gateway key | **No** — stored in `config.env` readable only by you |
| AI requests (interview, frame analysis, transcription, tests) | **Yes** — sent to Vercel AI Gateway, only with consent (`EXTERNAL_PROCESSING_APPROVED`) |

Sensitive strings (keys, passwords) are redacted from exported skills. One Falcon process uses an archive at a time.

---

## Development

```bash
npm install
npm run check    # typecheck, lint, tests (mock Gateway, no network)
npm run build    # dist/falcon.cjs
```

```
falcon/
├── src/cli/             # commands, prompts, i18n (it/en), capture backends
├── src/modules/         # sessions, skills, export, analysis, auth (local)
├── src/infrastructure/  # config, PGlite, storage, providers, worker, lock
├── drizzle/             # database migrations (shipped in the package)
├── scripts/build.mjs    # esbuild bundle → dist/falcon.cjs
└── tests/               # unit, integration, CLI journeys
```

| Component | Responsibility |
| --------- | -------------- |
| `src/cli` | User-facing commands, output, exit codes, recording |
| `src/modules` | Domain logic: sessions, drafts, publishing, testing, export |
| `src/infrastructure` | Local runtime: database, files, Gateway client, job queue |
