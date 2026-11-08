import { join } from "node:path";
import { DEFAULT_PROMPT_CACHE_SETTINGS, type PromptCacheSettings } from "@pi-gui/session-driver";
import { readJsonWithBackup, writeFileAtomicQueued } from "./atomic-file-write";

/**
 * How pi-gui manages provider prompt caches (see the driver's prompt-cache-keeper.ts), kept in
 * its own file so that ui-state and run-settings decoders of older builds never meet it.
 * Main reads these for every request; a change applies to the next request without a restart.
 */
export const PROMPT_CACHE_SETTINGS_FILE = "prompt-cache-settings.json";

/** The choices Settings offers; any whole number in range is accepted from the file. */
export const KEEP_ALIVE_MINUTE_CHOICES = [0, 30, 60, 120, 240] as const;
export const IDLE_COMPACTION_TOKEN_CHOICES = [100_000, 150_000, 200_000, 300_000, 400_000] as const;
const MAX_KEEP_ALIVE_MINUTES = 24 * 60;
const MIN_IDLE_COMPACTION_TOKENS = 1_000;
const MAX_IDLE_COMPACTION_TOKENS = 10_000_000;
const FIELDS = new Set([
  "version",
  "retention",
  "keepAliveMinutes",
  "idleCompaction",
  "idleCompactionTokens",
]);

interface PersistedPromptCacheSettings extends PromptCacheSettings {
  readonly version: 1;
}

export function isValidRetention(value: unknown): value is PromptCacheSettings["retention"] {
  return value === "auto" || value === "short" || value === "long";
}

export function isValidKeepAliveMinutes(value: unknown): value is number {
  return (
    typeof value === "number" &&
    Number.isInteger(value) &&
    value >= 0 &&
    value <= MAX_KEEP_ALIVE_MINUTES
  );
}

export function isValidIdleCompactionTokens(value: unknown): value is number {
  return (
    typeof value === "number" &&
    Number.isInteger(value) &&
    value >= MIN_IDLE_COMPACTION_TOKENS &&
    value <= MAX_IDLE_COMPACTION_TOKENS
  );
}

/** Validate a partial update from the renderer; throws on anything unexpected. */
export function decodePromptCacheSettingsUpdate(value: unknown): Partial<PromptCacheSettings> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new Error("prompt cache settings: not an object");
  }
  const record = value as Record<string, unknown>;
  const update: {
    -readonly [K in keyof PromptCacheSettings]?: PromptCacheSettings[K];
  } = {};
  for (const [key, field] of Object.entries(record)) {
    if (key === "retention" && isValidRetention(field)) update.retention = field;
    else if (key === "keepAliveMinutes" && isValidKeepAliveMinutes(field)) {
      update.keepAliveMinutes = field;
    } else if (key === "idleCompaction" && typeof field === "boolean") {
      update.idleCompaction = field;
    } else if (key === "idleCompactionTokens" && isValidIdleCompactionTokens(field)) {
      update.idleCompactionTokens = field;
    } else throw new Error(`prompt cache settings: invalid ${key}`);
  }
  return update;
}

export function decodePromptCacheSettings(value: unknown): PromptCacheSettings {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new Error("prompt cache settings: not an object");
  }
  const record = value as Record<string, unknown>;
  for (const key of Object.keys(record)) {
    if (!FIELDS.has(key)) throw new Error(`prompt cache settings: unsupported field ${key}`);
  }
  if (record.version !== 1) throw new Error("prompt cache settings: unsupported version");
  const { version: _version, ...fields } = record;
  const update = decodePromptCacheSettingsUpdate(fields);
  if (Object.keys(update).length !== FIELDS.size - 1) {
    throw new Error("prompt cache settings: missing field");
  }
  return { ...DEFAULT_PROMPT_CACHE_SETTINGS, ...update };
}

/**
 * Read the saved settings. Missing means defaults; an invalid file also yields defaults for
 * this launch, and is left in place: a later write refuses to replace it without a backup.
 */
export async function readPromptCacheSettings(userDataDir: string): Promise<PromptCacheSettings> {
  const result = await readJsonWithBackup(join(userDataDir, PROMPT_CACHE_SETTINGS_FILE));
  if (result.value === undefined) return DEFAULT_PROMPT_CACHE_SETTINGS;
  try {
    return decodePromptCacheSettings(result.value);
  } catch (error) {
    console.error("[prompt-cache-settings]", error instanceof Error ? error.message : error);
    return DEFAULT_PROMPT_CACHE_SETTINGS;
  }
}

export async function writePromptCacheSettings(
  userDataDir: string,
  settings: PromptCacheSettings,
): Promise<void> {
  const persisted: PersistedPromptCacheSettings = { version: 1, ...settings };
  await writeFileAtomicQueued(
    join(userDataDir, PROMPT_CACHE_SETTINGS_FILE),
    `${JSON.stringify(persisted, null, 2)}\n`,
    decodePromptCacheSettings,
  );
}
