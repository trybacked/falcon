import { createInterface, type Interface } from "node:readline/promises";
import { Writable } from "node:stream";
import { CancelledError, UsageError } from "./errors";

export interface Choice<T extends string> {
  value: T;
  label: string;
}

export interface Prompter {
  readonly interactive: boolean;
  ask(question: string, options?: { secret?: boolean; signal?: AbortSignal }): Promise<string>;
  /** Runs `handler` on Ctrl+C instead of the default behaviour. Returns the function that unregisters it. */
  onInterrupt(handler: () => void): () => void;
  confirm(question: string, fallback?: boolean): Promise<boolean>;
  choose<T extends string>(question: string, choices: Choice<T>[]): Promise<T>;
  close(): void;
}

/** Used without a TTY: asking is a usage error that names the flag to pass instead. */
export class NonInteractivePrompter implements Prompter {
  readonly interactive = false;

  constructor(private readonly hint: (question: string) => string) {}

  private refuse(question: string): never {
    throw new UsageError(this.hint(question));
  }

  ask(question: string): Promise<string> {
    return this.refuse(question);
  }

  confirm(question: string): Promise<boolean> {
    return this.refuse(question);
  }

  choose<T extends string>(question: string): Promise<T> {
    return this.refuse(question);
  }

  onInterrupt(handler: () => void): () => void {
    process.once("SIGINT", handler);
    return () => void process.off("SIGINT", handler);
  }

  close(): void {}
}

/** readline on stdin; prompts are written to stderr so stdout stays clean for results. */
export class TerminalPrompter implements Prompter {
  readonly interactive = true;
  private muted = false;
  private isClosed = false;
  private interrupt: (() => void) | null = null;
  private readonly rl: Interface;
  private readonly closed: Promise<never>;

  constructor(
    private readonly labels: { yes: string; no: string; pick: string },
    input: NodeJS.ReadableStream = process.stdin,
    output: NodeJS.WritableStream = process.stderr,
  ) {
    const sink = new Writable({
      write: (chunk, encoding, done) => {
        if (!this.muted) output.write(chunk, encoding as BufferEncoding);
        done();
      },
    });
    this.rl = createInterface({ input, output: sink, terminal: Boolean((input as NodeJS.ReadStream).isTTY) });
    this.rl.on("SIGINT", () => (this.interrupt ? this.interrupt() : this.rl.close()));
    this.closed = new Promise<never>((_, reject) =>
      this.rl.once("close", () => {
        this.isClosed = true;
        reject(new CancelledError());
      }),
    );
    this.closed.catch(() => undefined);
  }

  async ask(question: string, options: { secret?: boolean; signal?: AbortSignal } = {}): Promise<string> {
    if (this.isClosed) throw new CancelledError();
    this.muted = false;
    const answer = this.rl.question(`${question} `, { signal: options.signal });
    // The prompt text is already printed; only what the user types is hidden.
    this.muted = Boolean(options.secret);
    try {
      return (await Promise.race([answer, this.closed])).trim();
    } finally {
      if (this.muted) process.stderr.write("\n");
      this.muted = false;
    }
  }

  async confirm(question: string, fallback = true): Promise<boolean> {
    const hint = fallback ? `[${this.labels.yes.toUpperCase()}/${this.labels.no}]` : `[${this.labels.yes}/${this.labels.no.toUpperCase()}]`;
    for (;;) {
      const answer = (await this.ask(`${question} ${hint}`)).toLowerCase();
      if (!answer) return fallback;
      if (answer === this.labels.yes.toLowerCase() || answer === "y" || answer === "s" || answer === "si" || answer === "yes") return true;
      if (answer === this.labels.no.toLowerCase() || answer === "n" || answer === "no") return false;
    }
  }

  async choose<T extends string>(question: string, choices: Choice<T>[]): Promise<T> {
    process.stderr.write(`${question}\n`);
    choices.forEach((choice, index) => process.stderr.write(`  ${index + 1}) ${choice.label}\n`));
    for (;;) {
      const picked = choices[Number(await this.ask(this.labels.pick)) - 1];
      if (picked) return picked.value;
    }
  }

  onInterrupt(handler: () => void): () => void {
    this.interrupt = handler;
    process.once("SIGINT", handler);
    return () => {
      this.interrupt = null;
      process.off("SIGINT", handler);
    };
  }

  close(): void {
    this.rl.close();
  }
}
