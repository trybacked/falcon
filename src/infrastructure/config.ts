import { z } from "zod";
import { archivePaths, defaultHome, type ArchivePaths } from "./home";

const bool = z
  .enum(["true", "false", "1", "0", ""])
  .optional()
  .transform((v) => v === "true" || v === "1");

const schema = z.object({
  /** Local archive directory (database, files, configuration). */
  FALCON_HOME: z.string().optional(),
  SESSION_TTL_DAYS: z.coerce.number().int().positive().default(14),

  /** Vercel AI Gateway key. Mandatory for every AI operation. */
  AI_GATEWAY_API_KEY: z.string().optional(),
  /** One multimodal model "provider/model" for interview, screen frames and test runs. */
  AI_MODEL: z.string().default("openai/gpt-4o-mini"),
  /** Optional speech-to-text model, only if your gateway offers one. Disabled by default. */
  AI_TRANSCRIPTION_MODEL: z.string().optional(),
  AI_GATEWAY_BASE_URL: z.string().default("https://ai-gateway.vercel.sh/v1"),
  /** Raw content may be sent to the Gateway only after the user approved it. */
  EXTERNAL_PROCESSING_APPROVED: bool,

  MAX_RECORDING_SECONDS: z.coerce.number().int().positive().default(600),
  MAX_UPLOAD_MB: z.coerce.number().positive().default(200),
  UPLOAD_CHUNK_MB: z.coerce.number().positive().default(4),
  FRAME_INTERVAL_SECONDS: z.coerce.number().positive().default(5),
  MAX_FRAMES: z.coerce.number().int().positive().default(24),
  SCENE_THRESHOLD: z.coerce.number().min(0).max(1).default(0.3),
  FFMPEG_PATH: z.string().default("ffmpeg"),
  FFPROBE_PATH: z.string().default("ffprobe"),
  RECORDING_RETENTION_DAYS: z.coerce.number().int().positive().default(7),

  JOB_MAX_ATTEMPTS: z.coerce.number().int().positive().default(3),
});

export type AppConfig = Omit<z.infer<typeof schema>, "FALCON_HOME"> & {
  paths: ArchivePaths;
  maxUploadBytes: number;
  chunkBytes: number;
};

export function loadConfig(env: Record<string, string | undefined> = process.env): AppConfig {
  const { FALCON_HOME, ...parsed } = schema.parse(env);
  return {
    ...parsed,
    paths: archivePaths(FALCON_HOME || defaultHome()),
    maxUploadBytes: Math.floor(parsed.MAX_UPLOAD_MB * 1024 * 1024),
    chunkBytes: Math.floor(parsed.UPLOAD_CHUNK_MB * 1024 * 1024),
  };
}
