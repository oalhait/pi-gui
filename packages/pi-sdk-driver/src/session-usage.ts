import type { AgentSession, ExtensionFactory } from "@earendil-works/pi-coding-agent";
import type {
  PromptCacheColdReason,
  PromptCacheTier,
  SessionPlanLimit,
  SessionPlanLimits,
  SessionPromptCache,
  SessionTokenCounts,
  SessionUsageSnapshot,
} from "@pi-gui/session-driver";
import type { PromptCacheKeeperState } from "./prompt-cache-keeper.js";
import { latestFirstOutputMs } from "./request-timing.js";
import { detectColdReason, isCacheMiss, type CacheBreakEvent } from "./prompt-cache-policy.js";

/**
 * Reads context, cache and usage from pi at a turn boundary. pi owns every
 * number here; this only reshapes it for the desktop contract. `cacheState` is
 * pi-gui's own prompt-cache upkeep (prompt-cache-keeper.ts), when it runs.
 */
export function readSessionUsage(
  session: AgentSession,
  planLimits: SessionPlanLimits | undefined,
  cacheState?: PromptCacheKeeperState,
  now = Date.now(),
): SessionUsageSnapshot | undefined {
  const model = session.model;
  if (!model) return undefined;

  const stats = session.getSessionStats();
  const contextUsage = stats.contextUsage;
  const compaction = session.settingsManager.getCompactionSettings(model);
  const branch = session.sessionManager.getBranch();
  const firstOutputMs = latestFirstOutputMs(branch);

  return {
    ...(contextUsage
      ? {
          context: {
            tokens: contextUsage.tokens,
            contextWindow: contextUsage.contextWindow,
            ...(compaction.enabled && contextUsage.contextWindow > compaction.reserveTokens
              ? { compactAtTokens: contextUsage.contextWindow - compaction.reserveTokens }
              : {}),
          },
        }
      : {}),
    ...withLastTurn(latestAssistantUsage(branch)),
    ...(firstOutputMs !== undefined ? { lastTurnFirstOutputMs: firstOutputMs } : {}),
    cache: promptCache(session, model, branch, cacheState, now),
    totals: {
      input: stats.tokens.input,
      output: stats.tokens.output,
      cacheRead: stats.tokens.cacheRead,
      cacheWrite: stats.tokens.cacheWrite,
      cost: stats.cost,
    },
    // Kimi Coding is subscription-backed despite API-key auth; pi's footer special-cases it too.
    subscription:
      model.provider === "kimi-coding" || session.modelRuntime.isUsingSubscription(model.provider),
    ...(planLimits && planLimits.provider === model.provider ? { planLimits } : {}),
  };
}

type BranchEntry = ReturnType<AgentSession["sessionManager"]["getBranch"]>[number];
type SessionModel = NonNullable<AgentSession["model"]>;

interface AssistantUsage {
  readonly counts: SessionTokenCounts;
  readonly cacheWrite1h: number;
  readonly provider: string;
  readonly model: string;
  /** When the request started, which is when the provider last touched its cache entry. */
  readonly requestedAtMs: number;
  readonly index: number;
}

function withLastTurn(usage: AssistantUsage | undefined): { lastTurn?: SessionTokenCounts } {
  return usage ? { lastTurn: usage.counts } : {};
}

function latestAssistantUsage(
  branch: readonly BranchEntry[],
  before = branch.length,
): AssistantUsage | undefined {
  for (let index = before - 1; index >= 0; index -= 1) {
    const entry = branch[index];
    if (entry?.type !== "message" || entry.message.role !== "assistant") continue;
    const message = entry.message;
    if (message.stopReason === "aborted" || message.stopReason === "error") continue;
    const { input, output, cacheRead, cacheWrite } = message.usage;
    if (input + output + cacheRead + cacheWrite === 0) continue;
    return {
      counts: { input, output, cacheRead, cacheWrite },
      cacheWrite1h: message.usage.cacheWrite1h ?? 0,
      provider: message.provider,
      model: message.model,
      requestedAtMs: message.timestamp,
      index,
    };
  }
  return undefined;
}

function promptCache(
  session: AgentSession,
  model: SessionModel,
  branch: readonly BranchEntry[],
  cacheState: PromptCacheKeeperState | undefined,
  now: number,
): SessionPromptCache {
  const warming = session.cacheWarmingStatus;
  const nextRefreshAt =
    warming?.state === "scheduled" && warming.nextWarmAt !== undefined
      ? new Date(warming.nextWarmAt).toISOString()
      : undefined;
  const reply = latestAssistantUsage(branch);
  const nextTier = cacheState?.nextTier ?? envTier();
  // After a restart the tier of the last write shows in its usage; otherwise assume the next one.
  const tier: PromptCacheTier =
    cacheState?.touchTier ?? (reply && reply.cacheWrite1h > 0 ? "long" : nextTier);
  const ttlMs = promptCacheTtlMs(model, tier);
  const touchedAtMs = latestCacheTouchMs(model, branch);
  const expiresAtMs =
    ttlMs !== undefined && touchedAtMs !== undefined ? touchedAtMs + ttlMs : undefined;
  const compat = model.compat as
    { supportsMidConvoToolChanges?: boolean; supportsMidConvoEffort?: boolean } | undefined;
  const toolChangesKeepCache = compat?.supportsMidConvoToolChanges === true;
  const thinkingChangesKeepCache = compat?.supportsMidConvoEffort === true;
  const coldReason =
    reply === undefined
      ? undefined
      : detectColdReason({
          now,
          eventsSinceTouch: cacheBreakEvents(branch, reply.index + 1, branch.length),
          expiresAt: expiresAtMs,
          tier,
          nextTier,
          toolChangesKeepCache,
          thinkingChangesKeepCache,
        });
  const lastMissReason = reply
    ? lastReplyMissReason(branch, reply, model, toolChangesKeepCache, thinkingChangesKeepCache)
    : undefined;
  return {
    ...(ttlMs !== undefined ? { lifetimeSeconds: ttlMs / 1000 } : {}),
    ...(expiresAtMs !== undefined ? { expiresAt: new Date(expiresAtMs).toISOString() } : {}),
    ...(nextRefreshAt ? { nextRefreshAt } : {}),
    ...(model.promptCache ? { tier } : {}),
    ...(model.promptCache && nextTier !== tier ? { nextTier } : {}),
    ...(coldReason ? { coldReason } : {}),
    ...(lastMissReason ? { lastMissReason } : {}),
    ...(cacheState?.keepAliveUntil !== undefined
      ? { keepAliveUntil: new Date(cacheState.keepAliveUntil).toISOString() }
      : {}),
    ...(cacheState?.idleCompactionAt !== undefined
      ? { idleCompactionAt: new Date(cacheState.idleCompactionAt).toISOString() }
      : {}),
  };
}

/** Why the latest reply missed the cache, from what happened since the request before it. */
function lastReplyMissReason(
  branch: readonly BranchEntry[],
  reply: AssistantUsage,
  model: SessionModel,
  toolChangesKeepCache: boolean,
  thinkingChangesKeepCache: boolean,
): PromptCacheColdReason | undefined {
  const previous = latestAssistantUsage(branch, reply.index);
  if (!previous) return undefined;
  const previousPrompt =
    previous.counts.input + previous.counts.cacheRead + previous.counts.cacheWrite;
  if (!isCacheMiss(previousPrompt, reply.counts.cacheRead)) return undefined;
  // The newest touch before the reply: the previous reply, or a refresh after it.
  let touchedAt = previous.requestedAtMs;
  for (let index = previous.index + 1; index < reply.index; index += 1) {
    const entry = branch[index];
    if (entry?.type !== "usage" || entry.kind !== "cache_warm") continue;
    const at = Date.parse(entry.timestamp);
    if (Number.isFinite(at) && at > touchedAt) touchedAt = at;
  }
  const tier: PromptCacheTier = previous.cacheWrite1h > 0 ? "long" : "short";
  const ttlMs = promptCacheTtlMs(model, tier);
  return (
    detectColdReason({
      // Judge the gap at the moment the reply was requested.
      now: reply.requestedAtMs,
      eventsSinceTouch: [
        ...cacheBreakEvents(branch, previous.index + 1, reply.index),
        ...(previous.model !== reply.model ? [{ type: "model_change" as const }] : []),
      ],
      expiresAt: ttlMs !== undefined ? touchedAt + ttlMs : undefined,
      tier,
      nextTier: reply.cacheWrite1h > 0 ? "long" : tier,
      toolChangesKeepCache,
      thinkingChangesKeepCache,
    }) ?? (ttlMs === undefined ? undefined : "expired")
  );
}

/** Session events in `branch[from, to)` that change the provider's cache key. */
function cacheBreakEvents(
  branch: readonly BranchEntry[],
  from: number,
  to: number,
): CacheBreakEvent[] {
  const events: CacheBreakEvent[] = [];
  for (let index = Math.max(0, from); index < to; index += 1) {
    const entry = branch[index];
    if (!entry) continue;
    if (entry.type === "model_change") events.push({ type: "model_change" });
    else if (entry.type === "thinking_level_change") events.push({ type: "thinking_level_change" });
    else if (entry.type === "compaction") events.push({ type: "compaction" });
    else if (entry.type === "message" && entry.message.role === "system") {
      const message = entry.message as { toolsAdded?: unknown[]; toolsRemoved?: unknown[] };
      if ((message.toolsAdded?.length ?? 0) > 0 || (message.toolsRemoved?.length ?? 0) > 0) {
        events.push({ type: "tools_change" });
      }
    }
  }
  return events;
}

function envTier(): PromptCacheTier {
  return process.env.PI_CACHE_RETENTION === "long" ? "long" : "short";
}

/**
 * The cache lifetime of a tier, from the model's declared `promptCache` (as pi's
 * `getPromptCacheTtlMs`, which pi does not export, reads it).
 */
export function promptCacheTtlMs(model: SessionModel, tier: PromptCacheTier): number | undefined {
  const seconds = model.promptCache?.[tier];
  return seconds === undefined ? undefined : seconds * 1000;
}

/**
 * Latest request that touched the current model's cache entry: its last reply,
 * or a cache-warming refresh after it. Another model's requests do not count.
 */
export function latestCacheTouchMs(
  model: SessionModel,
  branch: readonly BranchEntry[],
): number | undefined {
  const reply = latestAssistantUsage(branch);
  if (!reply || reply.provider !== model.provider || reply.model !== model.id) return undefined;
  let latest = reply.requestedAtMs;
  for (let index = reply.index + 1; index < branch.length; index += 1) {
    const entry = branch[index];
    if (entry?.type !== "usage" || entry.kind !== "cache_warm") continue;
    if (entry.provider !== model.provider) continue;
    const at = Date.parse(entry.timestamp);
    if (Number.isFinite(at) && at > latest) latest = at;
  }
  return latest;
}

/** When the person last sent a message on this branch. */
export function lastUserMessageMs(branch: readonly BranchEntry[]): number | undefined {
  for (let index = branch.length - 1; index >= 0; index -= 1) {
    const entry = branch[index];
    if (entry?.type !== "message" || entry.message.role !== "user") continue;
    const at = entry.message.timestamp ?? Date.parse(entry.timestamp);
    return Number.isFinite(at) ? at : undefined;
  }
  return undefined;
}

/**
 * Captures plan-limit headers from provider responses. pi fires
 * `after_provider_response` only on HTTP transports; Codex over WebSocket
 * (pi's default) never reports them.
 */
export function createPlanLimitsExtension(options: {
  readonly onPlanLimits: (limits: SessionPlanLimits) => void;
}): ExtensionFactory {
  return (pi) => {
    pi.on("after_provider_response", (event, context) => {
      const provider = context.model?.provider;
      if (!provider || event.status < 200 || event.status >= 300) return;
      const limits = parsePlanLimitHeaders(event.headers);
      if (limits.length === 0) return;
      options.onPlanLimits({ provider, limits, reportedAt: new Date().toISOString() });
    });
  };
}

export function parsePlanLimitHeaders(
  rawHeaders: Readonly<Record<string, string>>,
  nowMs = Date.now(),
): SessionPlanLimit[] {
  const headers = new Map(
    Object.entries(rawHeaders).map(([name, value]) => [name.toLowerCase(), value]),
  );
  const number = (name: string): number | undefined => {
    const raw = headers.get(name);
    if (raw === undefined || raw.trim() === "") return undefined;
    const value = Number(raw);
    return Number.isFinite(value) ? value : undefined;
  };
  const epochSeconds = (name: string): string | undefined => {
    const value = number(name);
    return value !== undefined && value > 0 ? new Date(value * 1000).toISOString() : undefined;
  };

  const limits: SessionPlanLimit[] = [];

  // ChatGPT subscription (Codex): verified against a live response on 2026-09-24.
  for (const slot of ["primary", "secondary"] as const) {
    const windowMinutes = number(`x-codex-${slot}-window-minutes`);
    const usedPercent = number(`x-codex-${slot}-used-percent`);
    if (!windowMinutes || usedPercent === undefined) continue;
    const resetAfter = number(`x-codex-${slot}-reset-after-seconds`);
    const resetsAt =
      epochSeconds(`x-codex-${slot}-reset-at`) ??
      (resetAfter ? new Date(nowMs + resetAfter * 1000).toISOString() : undefined);
    limits.push({ windowMinutes, usedPercent, ...(resetsAt ? { resetsAt } : {}) });
  }

  // Claude subscription unified limits: utilization is a 0-1 fraction.
  // Not yet checked against a live response.
  for (const [slot, windowMinutes] of [
    ["5h", 5 * 60],
    ["7d", 7 * 24 * 60],
  ] as const) {
    const utilization = number(`anthropic-ratelimit-unified-${slot}-utilization`);
    if (utilization === undefined) continue;
    const resetsAt = epochSeconds(`anthropic-ratelimit-unified-${slot}-reset`);
    limits.push({
      windowMinutes,
      usedPercent: utilization * 100,
      ...(resetsAt ? { resetsAt } : {}),
    });
  }

  return limits;
}
