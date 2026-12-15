import { en } from "./en";
import { it, type Messages } from "./it";

export type Locale = "it" | "en";
export type MessageKey = keyof Messages;
export type Translate = (key: MessageKey, vars?: Record<string, string | number>) => string;

export const LOCALES: readonly Locale[] = ["it", "en"];
const catalogs: Record<Locale, Messages> = { it, en };

export const isLocale = (value: string | undefined): value is Locale => value === "it" || value === "en";

export function createTranslator(locale: Locale): Translate {
  const messages = catalogs[locale];
  return (key, vars = {}) => Object.entries(vars).reduce((text, [name, value]) => text.replaceAll(`{${name}}`, String(value)), messages[key]);
}

/** Language of the operating system, limited to the supported locales. */
export function systemLocale(): Locale {
  const tag = Intl.DateTimeFormat().resolvedOptions().locale.toLowerCase();
  return tag.startsWith("it") ? "it" : "en";
}
