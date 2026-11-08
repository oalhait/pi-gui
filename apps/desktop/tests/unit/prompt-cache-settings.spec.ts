import { mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test } from "@playwright/test";
import { DEFAULT_PROMPT_CACHE_SETTINGS } from "@pi-gui/session-driver";
import {
  PROMPT_CACHE_SETTINGS_FILE,
  decodePromptCacheSettingsUpdate,
  readPromptCacheSettings,
  writePromptCacheSettings,
} from "../../electron/persistence/prompt-cache-settings-store";
import { coldCacheNotice } from "../../src/features/conversation/cold-cache-notice";

test("prompt cache settings default when missing and round-trip through their own file", async () => {
  const userData = await mkdtemp(join(tmpdir(), "prompt-cache-settings-"));
  expect(await readPromptCacheSettings(userData)).toEqual(DEFAULT_PROMPT_CACHE_SETTINGS);
  expect(DEFAULT_PROMPT_CACHE_SETTINGS).toEqual({
    retention: "short",
    keepAliveMinutes: 120,
    idleCompaction: true,
    idleCompactionTokens: 200_000,
  });
  const saved = {
    retention: "long" as const,
    keepAliveMinutes: 60,
    idleCompaction: false,
    idleCompactionTokens: 300_000,
  };
  await writePromptCacheSettings(userData, saved);
  expect(await readPromptCacheSettings(userData)).toEqual(saved);
  expect(JSON.parse(await readFile(join(userData, PROMPT_CACHE_SETTINGS_FILE), "utf8"))).toEqual({
    version: 1,
    ...saved,
  });
});

test("an invalid prompt cache settings file falls back to defaults", async () => {
  const userData = await mkdtemp(join(tmpdir(), "prompt-cache-settings-bad-"));
  const path = join(userData, PROMPT_CACHE_SETTINGS_FILE);
  await writeFile(path, JSON.stringify({ version: 1, retention: "forever" }));
  expect(await readPromptCacheSettings(userData)).toEqual(DEFAULT_PROMPT_CACHE_SETTINGS);
  await expect(writePromptCacheSettings(userData, DEFAULT_PROMPT_CACHE_SETTINGS)).rejects.toThrow();
  expect(await readFile(path, "utf8")).toContain("forever");
});

test("renderer updates are validated field by field", () => {
  expect(decodePromptCacheSettingsUpdate({ retention: "short" })).toEqual({ retention: "short" });
  expect(decodePromptCacheSettingsUpdate({ keepAliveMinutes: 0, idleCompaction: true })).toEqual({
    keepAliveMinutes: 0,
    idleCompaction: true,
  });
  expect(() => decodePromptCacheSettingsUpdate({ retention: "1h" })).toThrow();
  expect(() => decodePromptCacheSettingsUpdate({ retention: "auto" })).toThrow();
  expect(() => decodePromptCacheSettingsUpdate({ keepAliveMinutes: -1 })).toThrow();
  expect(() => decodePromptCacheSettingsUpdate({ idleCompactionTokens: 10 })).toThrow();
  expect(() => decodePromptCacheSettingsUpdate({ cacheWarming: "idle" })).toThrow();
  expect(() => decodePromptCacheSettingsUpdate(null)).toThrow();
});

test("the cold-cache notice appears only for large chats whose cache is cold", () => {
  const now = Date.parse("2026-11-07T12:00:00Z");
  const usage = (tokens: number | null, cache: Record<string, string>) => ({
    context: { tokens, contextWindow: 1_000_000 },
    cache,
    totals: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0 },
    subscription: true,
  });
  const expired = { expiresAt: "2026-11-07T11:59:00Z", tier: "long" };
  const warm = { expiresAt: "2026-11-07T12:30:00Z", tier: "long" };
  expect(coldCacheNotice(usage(400_000, expired), now)).toEqual({
    tokens: 400_000,
    reason: "expired",
  });
  expect(coldCacheNotice(usage(400_000, warm), now)).toBeUndefined();
  expect(coldCacheNotice(usage(400_000, { ...warm, coldReason: "model" }), now)).toEqual({
    tokens: 400_000,
    reason: "model switched",
  });
  expect(coldCacheNotice(usage(50_000, expired), now)).toBeUndefined();
  expect(coldCacheNotice(usage(null, expired), now)).toBeUndefined();
  // An idle compaction is already planned: no prompt to compact.
  expect(
    coldCacheNotice(usage(400_000, { ...expired, idleCompactionAt: "2026-11-07T12:00:05Z" }), now),
  ).toBeUndefined();
});
