import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { skillRepresentations } from "@/modules/anchor/export";
import { getSkillDetail } from "@/modules/anchor/detail";
import { listSkills, setArchived } from "@/modules/anchor/service";
import { startTeaching } from "@/modules/falcon/interview";
import { createTestEnv, newUser, type TestEnv } from "../helpers";

let env: TestEnv;
beforeAll(async () => {
  env = await createTestEnv();
});
afterAll(() => env.dispose());

describe("skill library", () => {
  it("lists session counts, archives without deleting, and hides archived skills from agents", async () => {
    const { ctx } = env;
    const { principal } = await newUser(ctx);
    const started = await startTeaching(ctx, principal, { goal: "Voglio insegnare come preparare un follow-up", mode: "explain" }, "it");

    const [listed] = await listSkills(ctx, principal);
    expect(listed).toMatchObject({ id: started.skillId, status: "draft", sessionCount: 1, latestVersion: 0 });

    await setArchived(ctx, principal, started.skillId, true);
    expect((await listSkills(ctx, principal))[0]?.status).toBe("archived");
    expect(await listSkills(ctx, principal, { publishedOnly: true })).toHaveLength(0);

    await setArchived(ctx, principal, started.skillId, false);
    expect((await listSkills(ctx, principal))[0]?.status).toBe("draft");
  });

  it("exposes the exact markdown and json representations with the detail", async () => {
    const { ctx } = env;
    const { principal } = await newUser(ctx);
    const started = await startTeaching(ctx, principal, { goal: "Voglio insegnare come preparare un follow-up", mode: "explain" }, "it");
    const detail = await getSkillDetail(ctx, principal, started.skillId);
    expect(detail.sessions).toHaveLength(1);
    expect(detail.representations).toEqual(skillRepresentations(detail.draft, { skillId: started.skillId, version: 0 }));
    expect(JSON.parse(detail.representations.json)).toMatchObject({ schemaVersion: 1, skillId: started.skillId });
  });
});
