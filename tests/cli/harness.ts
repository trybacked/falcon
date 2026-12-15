import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { FOLLOW_UP_SKILL } from "@/modules/nous/fixtures/followUp";
import type { Prompter } from "@/cli/prompt";
import { runCli } from "@/cli/program";
import type { Environment } from "@/cli/runtime";

export interface Gateway {
  url: string;
  /** Raw JSON bodies received, in order. */
  requests: { messages: { role: string; content: unknown }[] }[];
  /** While true, every request fails with HTTP 400 (a provider outage that retrying cannot fix). */
  failing: boolean;
  close(): Promise<void>;
}

const reply = (kind: "interview" | "runner" | "frames", turn: number) => {
  switch (kind) {
    case "interview":
      return { proposal: FOLLOW_UP_SKILL, reply: `Domanda di prova ${turn}?` };
    case "runner":
      return { decision: "HUMAN_REVIEW", summary: "Mock summary", output: "Mock output", rulesUsed: [], needsInformation: [] };
    case "frames":
      return { observations: [] };
    default: {
      const unreachable: never = kind;
      return unreachable;
    }
  }
};

/** A stand-in for Vercel AI Gateway. Only tests use it: the product never fakes a model. */
export async function startGateway(): Promise<Gateway> {
  const requests: Gateway["requests"] = [];
  const state = { failing: false };
  const server: Server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (c: Buffer) => chunks.push(c));
    req.on("end", () => {
      const body = JSON.parse(Buffer.concat(chunks).toString("utf8")) as Gateway["requests"][number];
      requests.push(body);
      if (state.failing) {
        res.statusCode = 400;
        return void res.end("{}");
      }
      const text = JSON.stringify(body.messages.map((m) => (typeof m.content === "string" ? m.content : JSON.stringify(m.content))));
      const kind = text.includes("interviewer of Backed") ? "interview" : text.includes("screen recording") ? "frames" : "runner";
      res.setHeader("content-type", "application/json");
      res.end(JSON.stringify({ choices: [{ message: { content: JSON.stringify(reply(kind, requests.length)) } }] }));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;
  return {
    url: `http://127.0.0.1:${port}`,
    requests,
    get failing() {
      return state.failing;
    },
    set failing(value: boolean) {
      state.failing = value;
    },
    close: () => new Promise((resolve) => server.close(() => resolve())),
  };
}

export interface CliResult {
  code: number;
  stdout: string;
  stderr: string;
  json<T = unknown>(): T;
}

export interface CliSandbox {
  home: string;
  dir: string;
  run(args: string[], options?: { env?: Record<string, string | undefined>; stdin?: string; prompter?: Prompter }): Promise<CliResult>;
  dispose(): Promise<void>;
}

/** An isolated archive + working directory; commands run in-process with a controlled environment. */
export async function createSandbox(gateway?: Gateway): Promise<CliSandbox> {
  const dir = await mkdtemp(join(tmpdir(), "falcon cli "));
  const home = join(dir, "archive");
  const baseEnv: Record<string, string | undefined> = {
    FALCON_HOME: home,
    FALCON_LANG: "en",
    NO_COLOR: "1",
    ...(gateway ? { AI_GATEWAY_API_KEY: "test-key", AI_GATEWAY_BASE_URL: gateway.url, EXTERNAL_PROCESSING_APPROVED: "true" } : {}),
  };
  return {
    home,
    dir,
    async run(args, options = {}) {
      const out = new PassThrough();
      const err = new PassThrough();
      const stdin = new PassThrough();
      let stdout = "";
      let stderr = "";
      out.on("data", (c) => (stdout += c));
      err.on("data", (c) => (stderr += c));
      stdin.end(options.stdin ?? "");
      const environment: Environment = {
        env: { ...baseEnv, ...options.env },
        cwd: dir,
        stdin,
        stdout: out,
        stderr: err,
        prompter: options.prompter,
      };
      const code = await runCli(args, environment);
      return { code, stdout, stderr, json: <T>() => JSON.parse(stdout) as T };
    },
    dispose: () => rm(dir, { recursive: true, force: true }),
  };
}

/** Answers prompts from a script; running out of answers fails the test loudly. */
export function scriptedPrompter(answers: string[], choices: string[] = []): Prompter {
  const asked: string[] = [];
  return {
    interactive: true,
    asked,
    async ask(question: string) {
      asked.push(question);
      const next = answers.shift();
      if (next === undefined) throw new Error(`Unexpected prompt: ${question}`);
      return next;
    },
    async confirm(question: string, fallback = true) {
      const next = answers.shift();
      asked.push(question);
      return next === undefined ? fallback : next === "y";
    },
    async choose<T extends string>(question: string) {
      asked.push(question);
      const next = choices.shift();
      if (next === undefined) throw new Error(`Unexpected choice: ${question}`);
      return next as T;
    },
    onInterrupt: () => () => undefined,
    close: () => undefined,
  } as Prompter & { asked: string[] };
}
