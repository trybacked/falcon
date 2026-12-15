import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { z } from "zod";
import type { Locale } from "./i18n";

const profileSchema = z.object({
  workspaceId: z.string().uuid().optional(),
  locale: z.enum(["it", "en"]).optional(),
});

export type Profile = z.infer<typeof profileSchema>;

/** Small per-archive preferences (active workspace, language) kept next to the archive. */
export class ProfileStore {
  constructor(private readonly path: string) {}

  read(): Profile {
    if (!existsSync(this.path)) return {};
    const parsed = profileSchema.safeParse(JSON.parse(readFileSync(this.path, "utf8")));
    return parsed.success ? parsed.data : {};
  }

  update(changes: { workspaceId?: string; locale?: Locale }): Profile {
    const next = { ...this.read(), ...changes };
    mkdirSync(dirname(this.path), { recursive: true });
    writeFileSync(this.path, `${JSON.stringify(next, null, 2)}\n`);
    return next;
  }
}
