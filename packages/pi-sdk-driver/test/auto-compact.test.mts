import assert from "node:assert/strict";
import test from "node:test";
import { DEFAULT_AUTO_COMPACT_SETTINGS } from "@pi-gui/session-driver";
import { autoCompactReserveTokens, mergeAutoCompactOverrides } from "../dist/auto-compact.js";

const opus = { provider: "anthropic", modelId: "claude-opus-5-5", contextWindow: 1_000_000 };
const gpt = { provider: "openai", modelId: "gpt-5", contextWindow: 400_000 };
const withSlash = { provider: "openrouter", modelId: "anthropic/claude-x", contextWindow: 200_000 };

await test("reserve tokens are (1 - pct) of the context window", () => {
  assert.equal(autoCompactReserveTokens(1_000_000, 80), 200_000);
  assert.equal(autoCompactReserveTokens(400_000, 80), 80_000);
  assert.equal(autoCompactReserveTokens(272_000, 85), 40_800);
});

await test("writes each enabled model's entry and keeps everything else", () => {
  const compaction = {
    enabled: true,
    keepRecentTokens: 30_000,
    modelOverrides: {
      "anthropic/claude-opus-5-5": { reserveTokens: 16_384, keepRecentTokens: 50_000 },
      "someone/hand-tuned": { reserveTokens: 1234 },
    },
  };
  const next = mergeAutoCompactOverrides(
    compaction,
    [opus, gpt, withSlash],
    DEFAULT_AUTO_COMPACT_SETTINGS,
  );
  assert.deepEqual(next, {
    enabled: true,
    keepRecentTokens: 30_000,
    modelOverrides: {
      "anthropic/claude-opus-5-5": { reserveTokens: 200_000, keepRecentTokens: 50_000 },
      "someone/hand-tuned": { reserveTokens: 1234 },
      "openai/gpt-5": { reserveTokens: 80_000 },
      "openrouter/anthropic/claude-x": { reserveTokens: 40_000 },
    },
  });
  // Already in line: nothing to write.
  assert.equal(
    mergeAutoCompactOverrides(next, [opus, gpt], DEFAULT_AUTO_COMPACT_SETTINGS),
    undefined,
  );
});

await test("a per-model percentage wins over the global one", () => {
  const next = mergeAutoCompactOverrides(undefined, [opus, gpt], {
    percent: 80,
    modelPercents: { "openai/gpt-5": 50 },
  });
  assert.deepEqual(next, {
    modelOverrides: {
      "anthropic/claude-opus-5-5": { reserveTokens: 200_000 },
      "openai/gpt-5": { reserveTokens: 200_000 },
    },
  });
});

await test("shapes pi rejects are left for pi to report", () => {
  assert.equal(mergeAutoCompactOverrides("nope", [opus], DEFAULT_AUTO_COMPACT_SETTINGS), undefined);
  assert.equal(
    mergeAutoCompactOverrides({ modelOverrides: [] }, [opus], DEFAULT_AUTO_COMPACT_SETTINGS),
    undefined,
  );
  assert.equal(
    mergeAutoCompactOverrides(
      { modelOverrides: { "anthropic/claude-opus-5-5": 5 } },
      [opus],
      DEFAULT_AUTO_COMPACT_SETTINGS,
    ),
    undefined,
  );
});
