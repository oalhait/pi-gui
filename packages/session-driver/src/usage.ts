import type { Timestamp } from "./types.js";

/** Token counts in one of pi's usage buckets. */
export interface SessionTokenCounts {
  readonly input: number;
  readonly output: number;
  readonly cacheRead: number;
  readonly cacheWrite: number;
}

export interface SessionContextUsage {
  /** Tokens the next request will carry; null right after compaction until the model replies. */
  readonly tokens: number | null;
  readonly contextWindow: number;
  /** Token count at which pi compacts automatically; absent when auto-compaction is off. */
  readonly compactAtTokens?: number;
}

/**
 * What is known about the provider's prompt cache for the current model. Both
 * times are absolute so readers can count down without new snapshots; pi can
 * stop warming without an event, so a past `nextRefreshAt` means no refresh is
 * coming and `expiresAt` applies.
 */
export interface SessionPromptCache {
  /** Cache lifetime the model declares; absent when it declares none, so expiry is unknowable. */
  readonly lifetimeSeconds?: number;
  /** When the entry lapses unless touched; absent when the model declares no cache lifetime. */
  readonly expiresAt?: Timestamp;
  /** When pi's cache warmer plans its next refresh; absent when warming is not scheduled. */
  readonly nextRefreshAt?: Timestamp;
  /** Retention tier of the entry: "short" (5 minutes on Anthropic) or "long" (1 hour). */
  readonly tier?: PromptCacheTier;
  /** Tier the next request will ask for, when it differs from the entry's tier. */
  readonly nextTier?: PromptCacheTier;
  /**
   * Why the next request will not read the cache, when that is already known: the entry
   * expired, or something changed since the last request. Absent while the entry is warm.
   */
  readonly coldReason?: PromptCacheColdReason;
  /** Why the latest reply missed the cache, when it did and the cause is known. */
  readonly lastMissReason?: PromptCacheColdReason;
  /** pi-gui keeps the entry warm while idle until this time (its keep-alive window). */
  readonly keepAliveUntil?: Timestamp;
  /** pi-gui will compact this idle chat at this time, while its cache is still warm. */
  readonly idleCompactionAt?: Timestamp;
}

export type PromptCacheTier = "short" | "long";

/**
 * Why a prompt cache entry cannot be read: it lapsed, or the request prefix changed. Caches are
 * keyed by model, tools, system prompt, thinking settings and the exact message prefix.
 */
export type PromptCacheColdReason =
  "expired" | "model" | "thinking" | "tools" | "compaction" | "retention";

/** How pi-gui manages provider prompt caches. Saved by the desktop app, read per request. */
export interface PromptCacheSettings {
  /**
   * "short" (default): the provider's standard lifetime, 5 minutes on Anthropic.
   * "long": the extended lifetime where supported, 1 hour on Anthropic. Every cache write costs
   * 2x input instead of 1.25x, so on its own it saves little; it pays off with keep-alive.
   * Overrides pi's process-wide `PI_CACHE_RETENTION` for chat requests.
   */
  readonly retention: PromptCacheTier;
  /**
   * Keep an open, idle chat's cache warm for this many minutes after its last message.
   * 0 turns keep-alive off. Standard (5 minute) caches are kept warm for at most 30 minutes.
   */
  readonly keepAliveMinutes: number;
  /** Compact an idle chat above `idleCompactionTokens` just before its cache expires. */
  readonly idleCompaction: boolean;
  readonly idleCompactionTokens: number;
}

/**
 * Automatic compaction at a share of each model's context window. pi-gui writes it into pi's
 * `compaction.modelOverrides["provider/modelId"].reserveTokens` for each enabled model.
 * Separate from idle compaction (`PromptCacheSettings.idleCompactionTokens`).
 */
export interface AutoCompactSettings {
  /** Percent of the context window at which pi compacts automatically. */
  readonly percent: number;
  /** Per-model percent, keyed by pi's exact `provider/modelId`. */
  readonly modelPercents: Readonly<Record<string, number>>;
}

export const DEFAULT_AUTO_COMPACT_SETTINGS: AutoCompactSettings = {
  percent: 80,
  modelPercents: {},
};

/** The percentages Settings offers; any whole number in this range is accepted. */
export const AUTO_COMPACT_PERCENT_MIN = 10;
export const AUTO_COMPACT_PERCENT_MAX = 99;

export const DEFAULT_PROMPT_CACHE_SETTINGS: PromptCacheSettings = {
  retention: "short",
  keepAliveMinutes: 120,
  idleCompaction: true,
  idleCompactionTokens: 200_000,
};

/** One provider-reported plan limit window, such as a 5-hour or weekly limit. */
export interface SessionPlanLimit {
  readonly windowMinutes: number;
  readonly usedPercent: number;
  readonly resetsAt?: Timestamp;
}

export interface SessionPlanLimits {
  readonly provider: string;
  readonly limits: readonly SessionPlanLimit[];
  readonly reportedAt: Timestamp;
}

/** Context, cache and usage for one session, read from pi at turn boundaries. */
export interface SessionUsageSnapshot {
  readonly context?: SessionContextUsage;
  /** Prompt tokens of the latest reply, for the cache hit rate. */
  readonly lastTurn?: SessionTokenCounts;
  /** Milliseconds from sending the latest reply's request to its first streamed output. */
  readonly lastTurnFirstOutputMs?: number;
  readonly cache: SessionPromptCache;
  /** Totals for the whole session, including compaction and cache-warming requests. */
  readonly totals: SessionTokenCounts & { readonly cost: number };
  /** True when the provider bills through a subscription, so `totals.cost` is not money spent. */
  readonly subscription: boolean;
  readonly planLimits?: SessionPlanLimits;
}
