export interface OutputOptions {
  json: boolean;
  color: boolean;
  stdout?: NodeJS.WritableStream;
  stderr?: NodeJS.WritableStream;
}

const wrap = (open: number, close: number) => (on: boolean) => (text: string) => (on ? `\u001b[${open}m${text}\u001b[${close}m` : text);
const STYLES = { bold: wrap(1, 22), dim: wrap(2, 22), red: wrap(31, 39), green: wrap(32, 39), yellow: wrap(33, 39), cyan: wrap(36, 39) };

export type Style = Record<keyof typeof STYLES, (text: string) => string>;

/**
 * Terminal output. stdout carries results only (human text, or one JSON document with `--json`);
 * progress, warnings and errors go to stderr so they never pollute piped data.
 */
export class Output {
  readonly json: boolean;
  readonly style: Style;
  private readonly stdout: NodeJS.WritableStream;
  private readonly stderr: NodeJS.WritableStream;

  constructor(options: OutputOptions) {
    this.json = options.json;
    this.stdout = options.stdout ?? process.stdout;
    this.stderr = options.stderr ?? process.stderr;
    this.style = Object.fromEntries(Object.entries(STYLES).map(([name, make]) => [name, make(options.color)])) as Style;
  }

  /** Human-readable result line on stdout (silent in JSON mode). */
  line(text = ""): void {
    if (!this.json) this.stdout.write(`${text}\n`);
  }

  /** Progress or hint on stderr. */
  note(text: string): void {
    this.stderr.write(`${text}\n`);
  }

  success(text: string): void {
    this.note(`${this.style.green("✔")} ${text}`);
  }

  warn(text: string): void {
    this.note(`${this.style.yellow("!")} ${text}`);
  }

  fail(text: string): void {
    this.note(`${this.style.red("✖")} ${text}`);
  }

  /** A failed command: structured on stdout with `--json`, otherwise one line on stderr. */
  error(code: string, message: string, exitCode: number): void {
    if (this.json) this.stdout.write(`${JSON.stringify({ error: { code, message, exitCode } }, null, 2)}\n`);
    else this.fail(message);
  }

  /** The command result: JSON document with `--json`, otherwise the human rendering. */
  result<T>(data: T, render: (data: T) => void): void {
    if (this.json) this.stdout.write(`${JSON.stringify(data, null, 2)}\n`);
    else render(data);
  }

  /** Raw bytes/text for piping (export to stdout). Never decorated. */
  raw(data: string | Uint8Array): void {
    this.stdout.write(data);
  }

  heading(text: string): void {
    this.line(this.style.bold(text));
  }

  /** Aligned two-column "label  value" block. */
  fields(rows: [label: string, value: string][]): void {
    const width = Math.max(0, ...rows.map(([label]) => label.length));
    for (const [label, value] of rows) this.line(`  ${this.style.dim(label.padEnd(width))}  ${value}`);
  }

  /** Simple padded table with a dimmed header. */
  table(header: string[], rows: string[][]): void {
    const widths = header.map((h, i) => Math.max(h.length, ...rows.map((r) => (r[i] ?? "").length)));
    const format = (cells: string[]) => cells.map((c, i) => c.padEnd(widths[i]!)).join("  ").trimEnd();
    this.line(this.style.dim(format(header)));
    for (const row of rows) this.line(format(row));
  }
}

export function colorEnabled(stream: { isTTY?: boolean } = process.stderr, env: Record<string, string | undefined> = process.env): boolean {
  if (env.NO_COLOR !== undefined && env.NO_COLOR !== "") return false;
  if (env.FORCE_COLOR !== undefined && env.FORCE_COLOR !== "0") return true;
  return Boolean(stream.isTTY);
}
