import assert from "node:assert/strict";
import test from "node:test";
import { DEFAULT_PROMPT_CACHE_SETTINGS, type PromptCacheSettings } from "@pi-gui/session-driver";
import {
  detectColdReason,
  keepAliveDecision,
  keepAliveUntil,
  planIdleCompaction,
  resolveRequestRetention,
  warmDelayMs,
} from "../dist/prompt-cache-policy.js";

const MIN = 60_000;
const HOUR = 60 * MIN;
const settings: PromptCacheSettings = DEFAULT_PROMPT_CACHE_SETTINGS;

await test("auto retention is Extended only for Anthropic subscription sign-ins", () => {
  const auto = { retention: "auto" } as const;
  assert.equal(
    resolveRequestRetention(auto, { provider: "anthropic", subscription: true }),
    "long",
  );
  assert.equal(
    resolveRequestRetention(auto, { provider: "anthropic", subscription: false }),
    "short",
  );
  assert.equal(resolveRequestRetention(auto, { provider: "openai", subscription: true }), "short");
  // pi's own PI_CACHE_RETENTION still applies under auto.
  assert.equal(
    resolveRequestRetention(auto, {
      provider: "openai",
      subscription: false,
      envRetention: "long",
    }),
    "long",
  );
  // An explicit choice overrides both.
  assert.equal(
    resolveRequestRetention(
      { retention: "short" },
      { provider: "anthropic", subscription: true, envRetention: "long" },
    ),
    "short",
  );
  assert.equal(
    resolveRequestRetention({ retention: "long" }, { provider: "openai", subscription: false }),
    "long",
  );
});

await test("pi's refresh point is 90% of the lifetime with a 10 second margin", () => {
  assert.equal(warmDelayMs(HOUR), 54 * MIN);
  assert.equal(warmDelayMs(5 * MIN), 270_000);
  assert.equal(warmDelayMs(20_000), 10_000);
  assert.equal(warmDelayMs(10_000), undefined);
});

await test("keep-alive warms an open chat inside its window when pi's economics say so", () => {
  const base = {
    now: 0,
    settings,
    tier: "long" as const,
    lastUserMessageAt: 0,
    presence: "open" as const,
    // A 400k Opus 5.5 prompt: a miss rewrites it (~$2), a refresh reads it (~$0.08).
    missCost: 1.92,
    warmCost: 0.08,
  };
  assert.deepEqual(keepAliveDecision({ ...base, now: 54 * MIN }), { action: "warm" });
  assert.deepEqual(keepAliveDecision({ ...base, now: 108 * MIN }), { action: "warm" });
  assert.deepEqual(keepAliveDecision({ ...base, now: 120 * MIN }), {
    action: "stop",
    reason: "window-ended",
  });
  assert.deepEqual(keepAliveDecision({ ...base, now: 54 * MIN, presence: "background" }), {
    action: "stop",
    reason: "not-open",
  });
  assert.deepEqual(keepAliveDecision({ ...base, now: 54 * MIN, presence: "archived" }), {
    action: "stop",
    reason: "not-open",
  });
  // A small chat is not worth refreshing: 0.15 × $0.04 − $0.002 < $0.05.
  assert.deepEqual(keepAliveDecision({ ...base, now: 54 * MIN, missCost: 0.04, warmCost: 0.002 }), {
    action: "stop",
    reason: "not-worth-it",
  });
  assert.deepEqual(
    keepAliveDecision({ ...base, now: 54 * MIN, settings: { ...settings, keepAliveMinutes: 0 } }),
    { action: "stop", reason: "off" },
  );
});

await test("a 5-minute cache is kept warm for at most 30 idle minutes", () => {
  const input = {
    settings,
    tier: "short" as const,
    lastUserMessageAt: 0,
    presence: "open" as const,
  };
  assert.equal(keepAliveUntil(input), 30 * MIN);
  assert.equal(keepAliveUntil({ ...input, tier: "long" }), 120 * MIN);
  assert.equal(keepAliveUntil({ ...input, presence: "background" }), undefined);
});

await test("idle compaction goes 5 seconds before the refresh that will not happen", () => {
  const base = {
    now: 1_000,
    settings,
    contextTokens: 250_000,
    busy: false,
    presence: "open" as const,
    lastTouchAt: 0,
    ttlMs: HOUR,
    keepAliveWillRefresh: false,
  };
  assert.equal(planIdleCompaction(base), 54 * MIN - 5_000);
  // The keep-alive refreshes first; the keeper plans again after that refresh.
  assert.equal(planIdleCompaction({ ...base, keepAliveWillRefresh: true }), undefined);
  // Below the threshold, switched off, busy or archived: never.
  assert.equal(planIdleCompaction({ ...base, contextTokens: 199_999 }), undefined);
  assert.equal(planIdleCompaction({ ...base, contextTokens: null }), undefined);
  assert.equal(
    planIdleCompaction({ ...base, settings: { ...settings, idleCompaction: false } }),
    undefined,
  );
  assert.equal(planIdleCompaction({ ...base, busy: true }), undefined);
  assert.equal(planIdleCompaction({ ...base, presence: "archived" }), undefined);
  // The keep-alive stopped at its refresh point: compact now, while still warm.
  assert.equal(planIdleCompaction({ ...base, now: 54 * MIN }), 54 * MIN);
  // Already cold (the app was closed): the person decides with "Compact first".
  assert.equal(planIdleCompaction({ ...base, now: HOUR }), undefined);
  assert.equal(planIdleCompaction({ ...base, ttlMs: undefined }), undefined);
});

await test("cold reasons name what changed, then expiry", () => {
  const base = {
    now: 0,
    eventsSinceTouch: [],
    expiresAt: 10,
    tier: "short" as const,
    nextTier: "short" as const,
    toolChangesKeepCache: false,
    thinkingChangesKeepCache: false,
  };
  assert.equal(detectColdReason(base), undefined);
  assert.equal(detectColdReason({ ...base, now: 10 }), "expired");
  assert.equal(detectColdReason({ ...base, now: 10, nextTier: "long" }), "retention");
  assert.equal(
    detectColdReason({ ...base, eventsSinceTouch: [{ type: "model_change" }] }),
    "model",
  );
  assert.equal(
    detectColdReason({ ...base, eventsSinceTouch: [{ type: "thinking_level_change" }] }),
    "thinking",
  );
  assert.equal(
    detectColdReason({
      ...base,
      eventsSinceTouch: [{ type: "thinking_level_change" }],
      thinkingChangesKeepCache: true,
    }),
    undefined,
  );
  assert.equal(
    detectColdReason({ ...base, eventsSinceTouch: [{ type: "tools_change" }] }),
    "tools",
  );
  assert.equal(
    detectColdReason({
      ...base,
      eventsSinceTouch: [{ type: "tools_change" }],
      toolChangesKeepCache: true,
    }),
    undefined,
  );
  assert.equal(
    detectColdReason({
      ...base,
      eventsSinceTouch: [{ type: "model_change" }, { type: "compaction" }],
    }),
    "compaction",
  );
});
