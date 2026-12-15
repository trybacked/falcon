import type { RuleCheck } from "@/modules/anchor/schema";

export type CheckOutcome = "match" | "no_match" | "indeterminate";

/** Parses ISO (YYYY-MM-DD, optional time) or European (DD/MM/YYYY, DD-MM-YYYY) dates to a UTC day number. */
export function parseDay(value: string | undefined): number | null {
  if (!value) return null;
  const v = value.trim();
  let y: number, m: number, d: number;
  let match = v.match(/^(\d{4})-(\d{2})-(\d{2})(?:[T\s].*)?$/);
  if (match) {
    [y, m, d] = [Number(match[1]), Number(match[2]), Number(match[3])];
  } else if ((match = v.match(/^(\d{1,2})[/.-](\d{1,2})[/.-](\d{4})$/))) {
    [d, m, y] = [Number(match[1]), Number(match[2]), Number(match[3])];
  } else {
    return null;
  }
  const ms = Date.UTC(y, m - 1, d);
  const date = new Date(ms);
  if (date.getUTCFullYear() !== y || date.getUTCMonth() !== m - 1 || date.getUTCDate() !== d) return null;
  return Math.floor(ms / 86_400_000);
}

export const dayOf = (date: Date) => Math.floor(Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), date.getUTCDate()) / 86_400_000);

const same = (a: string, b: string) => a.trim().toLowerCase() === b.trim().toLowerCase();

/** Deterministic evaluation of a rule's machine-checkable condition. Never guesses on unparseable input. */
export function evaluateCheck(check: RuleCheck, inputs: Record<string, string>, asOf: Date): CheckOutcome {
  const raw = inputs[check.input]?.trim() ?? "";
  switch (check.operator) {
    case "present":
      return raw ? "match" : "no_match";
    case "absent":
      return raw ? "no_match" : "match";
    case "equals":
      return raw ? (same(raw, check.value ?? "") ? "match" : "no_match") : "indeterminate";
    case "not_equals":
      return raw ? (same(raw, check.value ?? "") ? "no_match" : "match") : "indeterminate";
    case "future_date":
    case "past_date":
    case "today_date": {
      const day = parseDay(raw);
      if (day === null) return "indeterminate";
      const today = dayOf(asOf);
      const hit = check.operator === "future_date" ? day > today : check.operator === "past_date" ? day < today : day === today;
      return hit ? "match" : "no_match";
    }
    default: {
      const never: never = check.operator;
      return never;
    }
  }
}
