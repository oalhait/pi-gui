import type { AutoCompactSettings } from "@pi-gui/session-driver";

/**
 * Auto-compaction at a percentage of each model's context window, written as pi's own per-model
 * `compaction.modelOverrides["provider/modelId"].reserveTokens` (pi compacts when the context
 * passes `contextWindow - reserveTokens`). pi stays the only thing that compacts; this only
 * keeps the numbers in its settings in line with the chosen percentage.
 */

export interface AutoCompactModel {
  readonly provider: string;
  readonly modelId: string;
  readonly contextWindow: number;
}

/** pi's override key: exact `provider/modelId`, slashes in the id included. */
export function autoCompactKey(model: Pick<AutoCompactModel, "provider" | "modelId">): string {
  return `${model.provider}/${model.modelId}`;
}

/** The percentage for a model: its own override, else the global one. */
export function autoCompactPercent(settings: AutoCompactSettings, key: string): number {
  return settings.modelPercents[key] ?? settings.percent;
}

/** Free tokens left at the threshold: (1 − pct) × contextWindow, a non-negative integer. */
export function autoCompactReserveTokens(contextWindow: number, percent: number): number {
  return Math.max(0, Math.round((contextWindow * (100 - percent)) / 100));
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * The global `compaction` setting with each model's `reserveTokens` set from the percentage.
 * Everything else is kept: other compaction keys, other models' entries and other keys in each
 * entry (such as `keepRecentTokens`). Returns undefined when nothing changes, or when the saved
 * value has a shape pi itself rejects (pi reports that; this does not overwrite it).
 */
export function mergeAutoCompactOverrides(
  compaction: unknown,
  models: readonly AutoCompactModel[],
  settings: AutoCompactSettings,
): Record<string, unknown> | undefined {
  if (compaction !== undefined && !isPlainObject(compaction)) return undefined;
  const current = compaction ?? {};
  const overrides = current.modelOverrides;
  if (overrides !== undefined && !isPlainObject(overrides)) return undefined;
  const nextOverrides: Record<string, unknown> = { ...(overrides ?? {}) };
  let changed = false;
  for (const model of models) {
    if (!Number.isSafeInteger(model.contextWindow) || model.contextWindow <= 0) continue;
    const key = autoCompactKey(model);
    const entry = nextOverrides[key];
    if (entry !== undefined && !isPlainObject(entry)) continue;
    const reserveTokens = autoCompactReserveTokens(
      model.contextWindow,
      autoCompactPercent(settings, key),
    );
    if (entry?.reserveTokens === reserveTokens) continue;
    nextOverrides[key] = { ...(entry ?? {}), reserveTokens };
    changed = true;
  }
  return changed ? { ...current, modelOverrides: nextOverrides } : undefined;
}
