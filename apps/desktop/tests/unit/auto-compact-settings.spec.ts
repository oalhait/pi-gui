import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test } from "@playwright/test";
import { DEFAULT_AUTO_COMPACT_SETTINGS } from "@pi-gui/session-driver";
import {
  AUTO_COMPACT_SETTINGS_FILE,
  decodeAutoCompactSettingsUpdate,
  readAutoCompactSettings,
  writeAutoCompactSettings,
} from "../../electron/persistence/auto-compact-settings-store";
import {
  expectedCompactAt,
  formatContextTokens,
} from "../../src/features/settings/settings-auto-compact-group";

test("auto-compact settings default to 80% and round-trip through their own file", async () => {
  const userData = await mkdtemp(join(tmpdir(), "auto-compact-settings-"));
  expect(await readAutoCompactSettings(userData)).toEqual({ percent: 80, modelPercents: {} });
  const saved = { percent: 70, modelPercents: { "openrouter/anthropic/claude-x": 90 } };
  await writeAutoCompactSettings(userData, saved);
  expect(await readAutoCompactSettings(userData)).toEqual(saved);
  await writeFile(join(userData, AUTO_COMPACT_SETTINGS_FILE), '{"version":1,"percent":120}');
  expect(await readAutoCompactSettings(userData)).toEqual(DEFAULT_AUTO_COMPACT_SETTINGS);
});

test("renderer updates are validated", () => {
  expect(decodeAutoCompactSettingsUpdate({ percent: 85 })).toEqual({ percent: 85 });
  expect(() => decodeAutoCompactSettingsUpdate({ percent: 100 })).toThrow();
  expect(() => decodeAutoCompactSettingsUpdate({ percent: 80.5 })).toThrow();
  expect(() => decodeAutoCompactSettingsUpdate({ modelPercents: { nope: 80 } })).toThrow();
  expect(() => decodeAutoCompactSettingsUpdate({ reserveTokens: 1 })).toThrow();
});

test("thresholds read like the model picker", () => {
  expect(formatContextTokens(800_000)).toBe("800k");
  expect(formatContextTokens(1_000_000)).toBe("1M");
  expect(expectedCompactAt(1_000_000, 80)).toBe(800_000);
  expect(expectedCompactAt(272_000, 85)).toBe(231_200);
});
