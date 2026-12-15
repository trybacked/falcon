# Falcon

Teach an AI a skill from your terminal, review it, publish it, test it, export it. No UI, no cloud: the archive (PostgreSQL via PGlite, files, recordings) lives on your machine. AI calls always go through [Vercel AI Gateway](https://vercel.com/ai-gateway).

Works on macOS, Windows and Linux (Node.js >= 20).

## Install

```
npm install -g @trybacked/falcon
falcon init
falcon doctor
```

`falcon --help` and `falcon doctor` work without a key.

## Flow

```
falcon teach "Handle a customer complaint"   # explain it in words (or: falcon teach -  to read stdin)
falcon record                                # show it: screen + microphone
falcon import demo.mp4 notes.pdf             # or import existing files
falcon review                                # inspect the draft, fix conflicts
falcon publish                               # approve and publish a version
falcon test --case "..."                     # try it; then: falcon judge <test> pass|fail
falcon export -o out                         # SKILL.md, JSON or ZIP
```

Also: `resume`, `run`, `skills`, `history`, `sessions`, `workspace`, `cleanup`. Every command takes `--json` (result on stdout, never prompts) and `--lang it|en`. Progress and errors go to stderr.

## Configuration

Run `falcon init`, or set variables (see `.env.example`). PowerShell: `$env:AI_GATEWAY_API_KEY = "..."`; macOS/Linux: `export AI_GATEWAY_API_KEY=...`.

The archive lives in the user data directory (override with `--home` or `FALCON_HOME`). One Falcon process uses it at a time.

## Screen recording prerequisites

| System | Needs |
| --- | --- |
| Windows | FFmpeg (gdigrab, dshow microphone) |
| macOS | FFmpeg, Screen Recording and Microphone permission for your terminal |
| Linux X11 | FFmpeg, `xdpyinfo`, PulseAudio for the microphone |
| Linux Wayland | FFmpeg, `wf-recorder` |

Stop a recording with Ctrl+C or `q`. `falcon doctor` reports what is missing. `import` also needs FFmpeg for videos.

## Exit codes

0 ok · 1 failure · 2 usage · 3 setup (Gateway/FFmpeg) · 4 not found · 5 conflict or validation · 6 archive in use · 130 interrupted

## Development

```
npm install
npm run check    # typecheck, lint, tests (mock Gateway, no network)
npm run build    # dist/falcon.cjs
```
