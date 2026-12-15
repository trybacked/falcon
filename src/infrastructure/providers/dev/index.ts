import type { Providers } from "../ports";
import { DevInterviewModel } from "./interview";
import { DevSkillRunner, NoFrameAnalyzer } from "./runner";

/** Deterministic stand-in for the Gateway. Test-only: it is never selected by the product. */
export function createDevProviders(): Providers {
  return {
    id: "dev",
    isDevelopment: true,
    interview: new DevInterviewModel(),
    frames: new NoFrameAnalyzer(),
    transcriber: null,
    runner: new DevSkillRunner(),
  };
}
