import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { hydrateHistoryRecord, type HistoryRecord } from "../src/store/history/recovery.js";
import { historySummary } from "../src/store/history-index.js";
import { rowToSession, rowToSummary, upsertSqlite } from "../src/store/history/sqlite-backend.js";
import { useIsolatedHistory } from "./fixtures/isolated-history.js";

const envKeys = [
  "CLAI_DATA_DIR",
  "CLAI_HISTORY_DIR",
  "CLAI_PLAN_DIR",
  "CLAI_LOG_DIR",
  "CLAI_ARTIFACT_DIR",
  "CLAI_JOBS_DIR",
  "CLAI_CONFIG_DIR",
] as const;

describe("config defaultIdentity persistence", () => {
  let dir: string;
  let saved: Partial<Record<(typeof envKeys)[number], string | undefined>>;

  beforeEach(() => {
    saved = Object.fromEntries(envKeys.map((key) => [key, process.env[key]]));
    dir = mkdtempSync(join(tmpdir(), "clai-identity-config-"));
    process.env.CLAI_CONFIG_DIR = join(dir, "config");
    process.env.CLAI_DATA_DIR = dir;
    process.env.CLAI_HISTORY_DIR = dir;
    vi.resetModules();
  });

  afterEach(() => {
    for (const key of envKeys) {
      const value = saved[key];
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    vi.resetModules();
    rmSync(dir, { recursive: true, force: true });
  });

  it("reads developer when defaultIdentity is missing", async () => {
    const { getDefaultIdentity, getConfigPath } = await import("../src/store/config.js");
    expect(getDefaultIdentity()).toBe("developer");
    expect(JSON.parse(readFileSync(getConfigPath(), "utf8")).defaultIdentity).toBe("developer");
  });

  it("persists setDefaultIdentity across config reloads", async () => {
    const first = await import("../src/store/config.js");
    expect(first.setDefaultIdentity("hacker").defaultIdentity).toBe("hacker");
    expect(first.getDefaultIdentity()).toBe("hacker");
    vi.resetModules();
    const second = await import("../src/store/config.js");
    expect(second.getDefaultIdentity()).toBe("hacker");
  });

  it("falls back to developer when the stored value is invalid", async () => {
    const { getConfigPath } = await import("../src/store/config.js");
    const raw = JSON.parse(readFileSync(getConfigPath(), "utf8")) as Record<string, unknown>;
    raw.defaultIdentity = "not-an-identity";
    writeFileSync(getConfigPath(), JSON.stringify(raw, null, 2));
    vi.resetModules();
    const { getDefaultIdentity } = await import("../src/store/config.js");
    expect(getDefaultIdentity()).toBe("developer");
  });
});

describe("history identity persistence", () => {
  useIsolatedHistory("clai-identity-history-");

  const messages = [
    { role: "user" as const, content: "fix the failing test" },
    { role: "assistant" as const, content: "done" },
  ];

  it("round-trips a hacker session through the session store", async () => {
    const { getSession, saveSession } = await import("../src/store/history.js");
    const saved = await saveSession(
      messages,
      "hacker session",
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      "hacker",
    );
    expect(saved.identity).toBe("hacker");
    const loaded = await getSession(saved.id);
    expect(loaded?.identity).toBe("hacker");
    const { listSessionSummaries } = await import("../src/store/history.js");
    const summaries = await listSessionSummaries(10, { recovery: "blocking" });
    expect(summaries.find((summary) => summary.id === saved.id)?.identity).toBe("hacker");
  });

  it("keeps identity when upserting without an explicit identity", async () => {
    const { getSession, upsertSession } = await import("../src/store/history.js");
    const created = await upsertSession(
      "identity-keep",
      messages,
      "hacker keep",
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      "hacker",
    );
    expect(created.identity).toBe("hacker");
    await upsertSession(
      "identity-keep",
      [...messages, { role: "assistant" as const, content: "more" }],
      "hacker keep",
    );
    const loaded = await getSession("identity-keep");
    expect(loaded?.identity).toBe("hacker");
  });

  it("hydrates legacy records without identity as developer", () => {
    const legacy: HistoryRecord = {
      id: "legacy",
      createdAt: "2026-01-01T00:00:00.000Z",
      updatedAt: "2026-01-01T00:00:00.000Z",
      cwd: "/project",
      messages,
    };
    expect(hydrateHistoryRecord(legacy).identity).toBe("developer");
    expect(historySummary(legacy)).not.toHaveProperty("identity");
    expect(historySummary({ ...legacy, identity: "hacker" }).identity).toBe("hacker");
  });

  it("hydrates developer sessions as developer", async () => {
    const { getSession, saveSession } = await import("../src/store/history.js");
    const saved = await saveSession(messages, "dev session", undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined, "developer");
    const loaded = await getSession(saved.id);
    expect(loaded?.identity).toBe("developer");
  });
});

describe("sqlite identity column compatibility", () => {
  const baseRow = {
    id: "s1",
    name: null,
    created_at: "2026-01-01T00:00:00.000Z",
    updated_at: "2026-01-01T00:00:00.000Z",
    writer_generation: null,
    revision: 1,
    cwd: "/project",
  };

  it("rowToSession resolves identity from payload, column, or legacy default", () => {
    const payload = JSON.stringify({
      messages: [{ role: "user", content: "hi" }],
      identity: "hacker",
    });
    expect(rowToSession({ ...baseRow, identity: null, messages_json: payload }).identity).toBe("hacker");
    const legacyPayload = JSON.stringify({ messages: [{ role: "user", content: "hi" }] });
    expect(rowToSession({ ...baseRow, identity: "hacker", messages_json: legacyPayload }).identity).toBe("hacker");
    expect(rowToSession({ ...baseRow, identity: null, messages_json: legacyPayload }).identity).toBe("developer");
    expect(rowToSession({ ...baseRow, messages_json: JSON.stringify([{ role: "user", content: "hi" }]) }).identity).toBe("developer");
  });

  it("rowToSummary carries identity only when present", () => {
    expect(rowToSummary({ ...baseRow, message_count: 2, item_count: 2, has_images: 0 })).not.toHaveProperty("identity");
    expect(rowToSummary({ ...baseRow, message_count: 2, item_count: 2, has_images: 0, identity: "hacker" }).identity).toBe("hacker");
  });

  it("upsertSqlite writes the identity column and payload", () => {
    const calls: Array<{ sql: string; params: unknown[] }> = [];
    const db = {
      exec() {},
      prepare(sql: string) {
        return {
          run(...params: unknown[]) {
            calls.push({ sql, params });
            return { changes: 1 };
          },
          get() {
            return undefined;
          },
          all() {
            return [];
          },
        };
      },
    };
    const record: HistoryRecord = {
      id: "s1",
      createdAt: "2026-01-01T00:00:00.000Z",
      updatedAt: "2026-01-01T00:00:00.000Z",
      cwd: "/project",
      messages: [{ role: "user", content: "hi" }],
      identity: "hacker",
    };
    upsertSqlite(db, record);
    expect(calls).toHaveLength(1);
    expect(calls[0]!.sql).toContain("identity");
    expect(calls[0]!.params).toContain("hacker");
    const payload = JSON.parse(String(calls[0]!.params.at(-1))) as { identity?: string };
    expect(payload.identity).toBe("hacker");
  });
});
