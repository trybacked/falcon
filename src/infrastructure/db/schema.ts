import {
  bigint,
  boolean,
  index,
  integer,
  jsonb,
  pgTable,
  primaryKey,
  serial,
  text,
  timestamp,
  uniqueIndex,
  uuid,
} from "drizzle-orm/pg-core";
import type { SkillContent } from "@/modules/anchor/schema";

const id = () => uuid("id").primaryKey().defaultRandom();
const createdAt = () => timestamp("created_at", { withTimezone: true }).notNull().defaultNow();
const ref = (name: string) => uuid(name);

export const users = pgTable("users", {
  id: id(),
  email: text("email").notNull().unique(),
  name: text("name").notNull(),
  passwordHash: text("password_hash").notNull(),
  createdAt: createdAt(),
});

export const workspaces = pgTable("workspaces", {
  id: id(),
  name: text("name").notNull(),
  createdAt: createdAt(),
});

export const memberships = pgTable(
  "memberships",
  {
    userId: ref("user_id").notNull().references(() => users.id, { onDelete: "cascade" }),
    workspaceId: ref("workspace_id").notNull().references(() => workspaces.id, { onDelete: "cascade" }),
    role: text("role", { enum: ["owner", "member"] }).notNull(),
    createdAt: createdAt(),
  },
  (t) => [primaryKey({ columns: [t.userId, t.workspaceId] })],
);

export const authSessions = pgTable("auth_sessions", {
  id: id(),
  userId: ref("user_id").notNull().references(() => users.id, { onDelete: "cascade" }),
  /** Workspace the user switched to; falls back to the oldest membership when unset. */
  activeWorkspaceId: ref("active_workspace_id").references(() => workspaces.id, { onDelete: "set null" }),
  tokenHash: text("token_hash").notNull().unique(),
  expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
  createdAt: createdAt(),
});

export const apiKeys = pgTable("api_keys", {
  id: id(),
  workspaceId: ref("workspace_id").notNull().references(() => workspaces.id, { onDelete: "cascade" }),
  name: text("name").notNull(),
  prefix: text("prefix").notNull(),
  keyHash: text("key_hash").notNull().unique(),
  createdBy: ref("created_by").references(() => users.id, { onDelete: "set null" }),
  createdAt: createdAt(),
  lastUsedAt: timestamp("last_used_at", { withTimezone: true }),
  revokedAt: timestamp("revoked_at", { withTimezone: true }),
});

export const skills = pgTable(
  "skills",
  {
    id: id(),
    workspaceId: ref("workspace_id").notNull().references(() => workspaces.id, { onDelete: "cascade" }),
    name: text("name").notNull(),
    draft: jsonb("draft").$type<SkillContent>().notNull(),
    draftRevision: integer("draft_revision").notNull().default(1),
    latestVersion: integer("latest_version").notNull().default(0),
    publishedDraftRevision: integer("published_draft_revision"),
    archivedAt: timestamp("archived_at", { withTimezone: true }),
    createdBy: ref("created_by").references(() => users.id, { onDelete: "set null" }),
    createdAt: createdAt(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [index("skills_workspace_idx").on(t.workspaceId)],
);

export const skillVersions = pgTable(
  "skill_versions",
  {
    id: id(),
    skillId: ref("skill_id").notNull().references(() => skills.id, { onDelete: "cascade" }),
    version: integer("version").notNull(),
    content: jsonb("content").$type<SkillContent>().notNull(),
    contentHash: text("content_hash").notNull(),
    approvedBy: ref("approved_by").references(() => users.id, { onDelete: "set null" }),
    approvedAt: timestamp("approved_at", { withTimezone: true }).notNull().defaultNow(),
    changeNote: text("change_note"),
  },
  (t) => [uniqueIndex("skill_versions_unique").on(t.skillId, t.version)],
);

export const skillDraftRevisions = pgTable(
  "skill_draft_revisions",
  {
    id: id(),
    skillId: ref("skill_id").notNull().references(() => skills.id, { onDelete: "cascade" }),
    revision: integer("revision").notNull(),
    content: jsonb("content").$type<SkillContent>().notNull(),
    source: text("source", { enum: ["created", "edit", "interview", "analysis", "conflict", "correction"] }).notNull(),
    actorUserId: ref("actor_user_id").references(() => users.id, { onDelete: "set null" }),
    sessionId: ref("session_id"),
    createdAt: createdAt(),
  },
  (t) => [uniqueIndex("draft_revisions_unique").on(t.skillId, t.revision)],
);

export const skillConflicts = pgTable("skill_conflicts", {
  id: id(),
  skillId: ref("skill_id").notNull().references(() => skills.id, { onDelete: "cascade" }),
  sessionId: ref("session_id"),
  section: text("section", { enum: ["steps", "rules", "exceptions", "humanOnlySteps"] }).notNull(),
  itemId: text("item_id").notNull(),
  existing: jsonb("existing").$type<Record<string, unknown>>().notNull(),
  proposed: jsonb("proposed").$type<Record<string, unknown>>().notNull(),
  status: text("status", { enum: ["open", "resolved"] }).notNull().default("open"),
  resolution: text("resolution", { enum: ["keep", "replace"] }),
  resolvedBy: ref("resolved_by").references(() => users.id, { onDelete: "set null" }),
  resolvedAt: timestamp("resolved_at", { withTimezone: true }),
  createdAt: createdAt(),
});

export const teachingSessions = pgTable(
  "teaching_sessions",
  {
    id: id(),
    workspaceId: ref("workspace_id").notNull().references(() => workspaces.id, { onDelete: "cascade" }),
    skillId: ref("skill_id").notNull().references(() => skills.id, { onDelete: "cascade" }),
    title: text("title").notNull(),
    mode: text("mode", { enum: ["show", "explain"] }).notNull(),
    kind: text("kind", { enum: ["teaching", "correction"] }).notNull().default("teaching"),
    locale: text("locale", { enum: ["it", "en"] }).notNull().default("it"),
    createdBy: ref("created_by").references(() => users.id, { onDelete: "set null" }),
    createdAt: createdAt(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [index("sessions_workspace_idx").on(t.workspaceId)],
);

export const messages = pgTable(
  "messages",
  {
    id: id(),
    seq: serial("seq"),
    sessionId: ref("session_id").notNull().references(() => teachingSessions.id, { onDelete: "cascade" }),
    role: text("role", { enum: ["user", "assistant", "system"] }).notNull(),
    content: text("content").notNull(),
    /** Name of the provider that produced an assistant message (e.g. "dev" is labelled in the UI). */
    provider: text("provider"),
    authorId: ref("author_id").references(() => users.id, { onDelete: "set null" }),
    createdAt: createdAt(),
  },
  (t) => [index("messages_session_idx").on(t.sessionId, t.seq)],
);

export const assets = pgTable(
  "assets",
  {
    id: id(),
    workspaceId: ref("workspace_id").notNull().references(() => workspaces.id, { onDelete: "cascade" }),
    sessionId: ref("session_id").notNull().references(() => teachingSessions.id, { onDelete: "cascade" }),
    parentAssetId: ref("parent_asset_id"),
    kind: text("kind", { enum: ["recording", "document", "voice_note", "frame"] }).notNull(),
    name: text("name").notNull(),
    mimeType: text("mime_type").notNull(),
    expectedSize: bigint("expected_size", { mode: "number" }).notNull().default(0),
    sizeBytes: bigint("size_bytes", { mode: "number" }).notNull().default(0),
    chunkCount: integer("chunk_count").notNull().default(1),
    durationMs: integer("duration_ms"),
    status: text("status", { enum: ["uploading", "ready", "processed", "failed"] }).notNull().default("uploading"),
    storageKey: text("storage_key").notNull(),
    createdBy: ref("created_by").references(() => users.id, { onDelete: "set null" }),
    createdAt: createdAt(),
    processedAt: timestamp("processed_at", { withTimezone: true }),
  },
  (t) => [index("assets_session_idx").on(t.sessionId)],
);

export const evidence = pgTable(
  "evidence",
  {
    id: id(),
    workspaceId: ref("workspace_id").notNull().references(() => workspaces.id, { onDelete: "cascade" }),
    sessionId: ref("session_id").references(() => teachingSessions.id, { onDelete: "set null" }),
    skillId: ref("skill_id").references(() => skills.id, { onDelete: "cascade" }),
    assetId: ref("asset_id").references(() => assets.id, { onDelete: "set null" }),
    frameAssetId: ref("frame_asset_id").references(() => assets.id, { onDelete: "set null" }),
    messageId: ref("message_id").references(() => messages.id, { onDelete: "set null" }),
    kind: text("kind", { enum: ["message", "transcript", "observation", "document", "correction"] }).notNull(),
    /** Human-readable pointer kept even when the source is deleted (e.g. "Messaggio 3", "00:12"). */
    label: text("label").notNull(),
    excerpt: text("excerpt"),
    timestampMs: integer("timestamp_ms"),
    available: boolean("available").notNull().default(true),
    createdAt: createdAt(),
  },
  (t) => [index("evidence_session_idx").on(t.sessionId), index("evidence_skill_idx").on(t.skillId)],
);

export const processingJobs = pgTable(
  "processing_jobs",
  {
    id: id(),
    workspaceId: ref("workspace_id").notNull().references(() => workspaces.id, { onDelete: "cascade" }),
    sessionId: ref("session_id").notNull().references(() => teachingSessions.id, { onDelete: "cascade" }),
    assetId: ref("asset_id").references(() => assets.id, { onDelete: "cascade" }),
    type: text("type", { enum: ["process_recording", "ingest_document", "transcribe_voice_note"] }).notNull(),
    status: text("status", { enum: ["queued", "running", "succeeded", "failed"] }).notNull().default("queued"),
    stage: text("stage"),
    attempts: integer("attempts").notNull().default(0),
    maxAttempts: integer("max_attempts").notNull().default(3),
    lastError: text("last_error"),
    runAfter: timestamp("run_after", { withTimezone: true }).notNull().defaultNow(),
    lockedAt: timestamp("locked_at", { withTimezone: true }),
    createdAt: createdAt(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [index("jobs_status_idx").on(t.status, t.runAfter), uniqueIndex("jobs_asset_type_unique").on(t.assetId, t.type)],
);

export const skillTests = pgTable(
  "skill_tests",
  {
    id: id(),
    workspaceId: ref("workspace_id").notNull().references(() => workspaces.id, { onDelete: "cascade" }),
    skillId: ref("skill_id").notNull().references(() => skills.id, { onDelete: "cascade" }),
    version: integer("version").notNull(),
    environment: text("environment", { enum: ["manual", "fixture"] }).notNull().default("manual"),
    inputs: jsonb("inputs").$type<Record<string, string>>().notNull(),
    caseText: text("case_text"),
    expectedOutcome: text("expected_outcome"),
    expectedDecision: text("expected_decision"),
    result: jsonb("result").$type<Record<string, unknown>>().notNull(),
    outcome: text("outcome", { enum: ["pending", "pass", "fail", "needs_information"] }).notNull().default("pending"),
    judgedBy: ref("judged_by").references(() => users.id, { onDelete: "set null" }),
    judgedAt: timestamp("judged_at", { withTimezone: true }),
    correction: text("correction"),
    createdBy: ref("created_by").references(() => users.id, { onDelete: "set null" }),
    createdAt: createdAt(),
  },
  (t) => [index("tests_skill_idx").on(t.skillId)],
);

