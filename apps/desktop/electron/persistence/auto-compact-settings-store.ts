import { join } from "node:path";
import {
  AUTO_COMPACT_PERCENT_MAX,
  AUTO_COMPACT_PERCENT_MIN,
  DEFAULT_AUTO_COMPACT_SETTINGS,
  type AutoCompactSettings,
} from "@pi-gui/session-driver";
import { readJsonWithBackup, writeFileAtomicQueued } from "./atomic-file-write";

/**
 * The auto-compaction percentage (global and per model). pi-gui keeps pi's own per-model
 * `compaction.modelOverrides[*].reserveTokens` in line with it (the driver's auto-compact.ts);
 * this file only remembers the percentages, so they can be applied again when models change.
 */
export const AUTO_COMPACT_SETTINGS_FILE = "auto-compact-settings.json";
const MAX_MODEL_KEY_LENGTH = 512;

export function isValidAutoCompactPercent(value: unknown): value is number {
  return (
    typeof value === "number" &&
    Number.isInteger(value) &&
    value >= AUTO_COMPACT_PERCENT_MIN &&
    value <= AUTO_COMPACT_PERCENT_MAX
  );
}

/** pi's exact `provider/modelId` key. */
function isModelKey(key: string): boolean {
  return key.length > 2 && key.length <= MAX_MODEL_KEY_LENGTH && /^[^/\s]+\/\S+$/.test(key);
}

function decodeModelPercents(value: unknown): Record<string, number> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new Error("auto-compact settings: modelPercents is not an object");
  }
  const result: Record<string, number> = {};
  for (const [key, percent] of Object.entries(value)) {
    if (!isModelKey(key) || !isValidAutoCompactPercent(percent)) {
      throw new Error(`auto-compact settings: invalid modelPercents entry ${key}`);
    }
    result[key] = percent;
  }
  return result;
}

/** Validate a partial update from the renderer; throws on anything unexpected. */
export function decodeAutoCompactSettingsUpdate(value: unknown): Partial<AutoCompactSettings> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new Error("auto-compact settings: not an object");
  }
  const update: { percent?: number; modelPercents?: Record<string, number> } = {};
  for (const [key, field] of Object.entries(value as Record<string, unknown>)) {
    if (key === "percent" && isValidAutoCompactPercent(field)) update.percent = field;
    else if (key === "modelPercents") update.modelPercents = decodeModelPercents(field);
    else throw new Error(`auto-compact settings: invalid ${key}`);
  }
  return update;
}

export function decodeAutoCompactSettings(value: unknown): AutoCompactSettings {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new Error("auto-compact settings: not an object");
  }
  const { version, ...fields } = value as Record<string, unknown>;
  if (version !== 1) throw new Error("auto-compact settings: unsupported version");
  const update = decodeAutoCompactSettingsUpdate(fields);
  if (update.percent === undefined || update.modelPercents === undefined) {
    throw new Error("auto-compact settings: missing field");
  }
  return { percent: update.percent, modelPercents: update.modelPercents };
}

/** Missing or invalid means defaults for this launch; an invalid file is left in place. */
export async function readAutoCompactSettings(userDataDir: string): Promise<AutoCompactSettings> {
  const result = await readJsonWithBackup(join(userDataDir, AUTO_COMPACT_SETTINGS_FILE));
  if (result.value === undefined) return DEFAULT_AUTO_COMPACT_SETTINGS;
  try {
    return decodeAutoCompactSettings(result.value);
  } catch (error) {
    console.error("[auto-compact-settings]", error instanceof Error ? error.message : error);
    return DEFAULT_AUTO_COMPACT_SETTINGS;
  }
}

export async function writeAutoCompactSettings(
  userDataDir: string,
  settings: AutoCompactSettings,
): Promise<void> {
  await writeFileAtomicQueued(
    join(userDataDir, AUTO_COMPACT_SETTINGS_FILE),
    `${JSON.stringify({ version: 1, ...settings }, null, 2)}\n`,
    decodeAutoCompactSettings,
  );
}
