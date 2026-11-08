import type {
  PromptCacheColdReason,
  PromptCacheSettings,
  PromptCacheTier,
} from "@pi-gui/session-driver";

/**
 * pi-gui's prompt-cache policy as pure functions: which retention tier a request asks for,
 * whether an idle chat's cache is worth one more refresh, when an idle chat is compacted, and
 * why a cache is cold. The runtime wiring lives in prompt-cache-keeper.ts; pi still sends every
 * request and owns warming, compaction and pricing.
 */

/** pi's own idle continuation estimate (cache-warmer.js); pi does not export it. */
export const IDLE_CONTINUATION_PROBABILITY = 0.15;
/** pi warms only when the expected saving is at least this many dollars. */
export const MINIMUM_EXPECTED_SAVINGS = 0.05;
/** A 5-minute cache is refreshed every 4.5 minutes; past 30 idle minutes that costs more than it saves. */
export const SHORT_TIER_KEEP_ALIVE_CAP_MINUTES = 30;
/** Idle compaction runs this long before the refresh point that will not happen (oh-my-pi's lead). */
export const IDLE_COMPACTION_LEAD_MS = 5_000;
/** Never start an idle compaction this close to expiry: the summary request would race it. */
export const IDLE_COMPACTION_EXPIRY_MARGIN_MS = 2_000;

export interface RetentionContext {
  readonly provider: string;
  /** The provider bills through a subscription (an OAuth sign-in such as Claude Pro/Max). */
  readonly subscription: boolean;
  /** `PI_CACHE_RETENTION`, pi's documented process-wide override. */
  readonly envRetention?: string | undefined;
}

/**
 * The retention tier a request asks for. "auto" follows Claude Code and oh-my-pi: Anthropic
 * subscription seats get the 1-hour tier, since their gaps between messages are often longer
 * than 5 minutes; everything else keeps pi's default, including `PI_CACHE_RETENTION=long`.
 */
export function resolveRequestRetention(
  settings: Pick<PromptCacheSettings, "retention">,
  context: RetentionContext,
): PromptCacheTier {
  if (settings.retention !== "auto") return settings.retention;
  if (context.provider === "anthropic" && context.subscription) return "long";
  return context.envRetention === "long" ? "long" : "short";
}

/** pi's refresh point: 90% of the lifetime, at least 10 seconds before expiry (cache-warmer.js). */
export function warmDelayMs(ttlMs: number): number | undefined {
  if (ttlMs <= 10_000) return undefined;
  return Math.max(1, Math.floor(Math.min(ttlMs * 0.9, ttlMs - 10_000)));
}

/** Minutes of idle keep-alive the settings allow for a tier; 0 means none. */
export function keepAliveMinutes(settings: PromptCacheSettings, tier: PromptCacheTier): number {
  const minutes = Math.max(0, settings.keepAliveMinutes);
  return tier === "short" ? Math.min(minutes, SHORT_TIER_KEEP_ALIVE_CAP_MINUTES) : minutes;
}

/** Where a chat is: shown in a window, loaded but not shown, or archived. */
export type SessionPresence = "open" | "background" | "archived";

export interface KeepAliveInput {
  readonly now: number;
  readonly settings: PromptCacheSettings;
  readonly tier: PromptCacheTier;
  /** When the person last sent a message in this chat. */
  readonly lastUserMessageAt: number | undefined;
  readonly presence: SessionPresence;
  /** Values from pi's `cache_warming_decision` event. */
  readonly warmCost: number;
  readonly missCost: number;
}

export type KeepAliveDecision =
  | { readonly action: "warm" }
  | {
      readonly action: "stop";
      readonly reason: "off" | "not-open" | "window-ended" | "not-worth-it";
    };

/** The idle keep-alive window's end, or undefined when keep-alive does not apply. */
export function keepAliveUntil(
  input: Pick<KeepAliveInput, "settings" | "tier" | "lastUserMessageAt" | "presence">,
): number | undefined {
  const minutes = keepAliveMinutes(input.settings, input.tier);
  if (minutes <= 0 || input.presence !== "open" || input.lastUserMessageAt === undefined) {
    return undefined;
  }
  return input.lastUserMessageAt + minutes * 60_000;
}

/**
 * Whether an idle chat's cache gets one more refresh. Uses pi's own economics (its idle
 * continuation probability and $0.05 minimum saving) on pi's cost estimates, and refreshes only
 * chats open in a window, within the keep-alive window after the last message.
 */
export function keepAliveDecision(input: KeepAliveInput): KeepAliveDecision {
  if (keepAliveMinutes(input.settings, input.tier) <= 0) return { action: "stop", reason: "off" };
  if (input.presence !== "open") return { action: "stop", reason: "not-open" };
  const until = keepAliveUntil(input);
  if (until === undefined || input.now >= until) return { action: "stop", reason: "window-ended" };
  const expectedSavings = IDLE_CONTINUATION_PROBABILITY * input.missCost - input.warmCost;
  if (!(expectedSavings >= MINIMUM_EXPECTED_SAVINGS)) {
    return { action: "stop", reason: "not-worth-it" };
  }
  return { action: "warm" };
}

export interface IdleCompactionInput {
  readonly now: number;
  readonly settings: PromptCacheSettings;
  /** Prompt tokens of the next request; null or undefined when unknown (right after compaction). */
  readonly contextTokens: number | null | undefined;
  /** A run, queued message, send, dialog or compaction is in flight. */
  readonly busy: boolean;
  readonly presence: SessionPresence;
  /** When the latest request (reply or refresh) touched the cache entry. */
  readonly lastTouchAt: number | undefined;
  readonly ttlMs: number | undefined;
  /**
   * The keep-alive refreshes the entry at its refresh point: wait for that refresh and plan
   * again from it rather than compacting now.
   */
  readonly keepAliveWillRefresh: boolean;
}

/**
 * When to compact an idle chat, or undefined for not now. The compaction goes just before the
 * refresh point that will not happen (the keep-alive ended, or there is none), so the summary
 * request is sent while the entry is still warm and the next message starts from a short prefix
 * instead of rewriting the whole history.
 */
export function planIdleCompaction(input: IdleCompactionInput): number | undefined {
  const { settings } = input;
  if (!settings.idleCompaction || input.busy || input.presence === "archived") return undefined;
  if (typeof input.contextTokens !== "number") return undefined;
  if (input.contextTokens < settings.idleCompactionTokens) return undefined;
  if (input.lastTouchAt === undefined || input.ttlMs === undefined) return undefined;
  if (input.keepAliveWillRefresh) return undefined;
  const delay = warmDelayMs(input.ttlMs);
  if (delay === undefined) return undefined;
  const expiresAt = input.lastTouchAt + input.ttlMs;
  const at = Math.max(input.now, input.lastTouchAt + delay - IDLE_COMPACTION_LEAD_MS);
  // Already cold, or too close to expiry to be read warm: the person decides (Compact first).
  if (at > expiresAt - IDLE_COMPACTION_EXPIRY_MARGIN_MS) return undefined;
  return at;
}

/** The session events between two requests that change the cache key. */
export type CacheBreakEvent =
  | { readonly type: "model_change" }
  | { readonly type: "thinking_level_change" }
  | { readonly type: "compaction" }
  | { readonly type: "tools_change" };

export interface ColdReasonInput {
  readonly now: number;
  /** Events on the branch since the request that last touched the entry. */
  readonly eventsSinceTouch: readonly CacheBreakEvent[];
  readonly expiresAt: number | undefined;
  /** Tier of the last touch and of the next request, when known. */
  readonly tier: PromptCacheTier | undefined;
  readonly nextTier: PromptCacheTier | undefined;
  /** The model changes tools mid-conversation without a cache break (pi's `supportsMidConvoToolChanges`). */
  readonly toolChangesKeepCache: boolean;
  /** The model changes thinking effort mid-conversation without a cache break. */
  readonly thinkingChangesKeepCache: boolean;
}

/**
 * Why the next request will not read the cache, most specific first. A tier change alone does
 * not break an Anthropic prefix, but the entry keeps its old lifetime until rewritten, so it is
 * reported only once the cache is cold anyway.
 */
export function detectColdReason(input: ColdReasonInput): PromptCacheColdReason | undefined {
  const has = (type: CacheBreakEvent["type"]) =>
    input.eventsSinceTouch.some((event) => event.type === type);
  if (has("compaction")) return "compaction";
  if (has("model_change")) return "model";
  if (has("tools_change") && !input.toolChangesKeepCache) return "tools";
  if (has("thinking_level_change") && !input.thinkingChangesKeepCache) return "thinking";
  if (input.expiresAt !== undefined && input.now >= input.expiresAt) {
    return input.tier !== undefined && input.nextTier !== undefined && input.tier !== input.nextTier
      ? "retention"
      : "expired";
  }
  return undefined;
}

/** A reply missed the cache when it read less than half of the previous request's prompt. */
export function isCacheMiss(previousPromptTokens: number, cacheRead: number): boolean {
  return previousPromptTokens >= 4_096 && cacheRead < previousPromptTokens * 0.5;
}
