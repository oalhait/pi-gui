import assert from "node:assert/strict";
import test from "node:test";
import {
  DEFAULT_PROMPT_CACHE_SETTINGS,
  type PromptCacheSettings,
  type SessionRef,
} from "@pi-gui/session-driver";
import { PromptCacheKeeper } from "../dist/prompt-cache-keeper.js";
import type { SessionPresence } from "../dist/prompt-cache-policy.js";

const SECOND = 1_000;

/** A clock and timer queue that only move when the test advances them. */
class FakeTimers {
  time = 0;
  private nextId = 1;
  private readonly pending = new Map<number, { at: number; callback: () => void }>();
  readonly now = () => this.time;
  readonly setTimeout = (callback: () => void, ms: number) => {
    const id = this.nextId++;
    this.pending.set(id, { at: this.time + ms, callback });
    return id;
  };
  readonly clearTimeout = (handle: unknown) => {
    this.pending.delete(handle as number);
  };
  async advanceTo(time: number): Promise<void> {
    for (;;) {
      const due = [...this.pending.entries()]
        .filter(([, timer]) => timer.at <= time)
        .sort((a, b) => a[1].at - b[1].at)[0];
      if (!due) break;
      this.pending.delete(due[0]);
      this.time = Math.max(this.time, due[1].at);
      due[1].callback();
      await new Promise((resolve) => setImmediate(resolve));
    }
    this.time = time;
  }
}

interface FakeWarmer {
  started: { options: { cacheRetention?: string } }[];
  settled: number;
  start(request: { options: { cacheRetention?: string } }, isCurrent: () => boolean): void;
  onAgentSettled(): void;
}

function fakeSession(options: { contextTokens: number; touchedAt: number }) {
  const touch = { at: options.touchedAt };
  const warmer: FakeWarmer = {
    started: [],
    settled: 0,
    start(request) {
      this.started.push(request);
    },
    onAgentSettled() {
      this.settled += 1;
    },
  };
  const requests: unknown[] = [];
  const session = {
    _cacheWarmer: warmer,
    model: {
      provider: "anthropic",
      id: "claude-opus-5-5",
      promptCache: { short: 20, long: 40 },
    },
    agent: {
      streamFunction: (_model: unknown, _context: unknown, requestOptions: unknown) => {
        requests.push(requestOptions);
        warmer.start({ options: requestOptions as { cacheRetention?: string } }, () => true);
        return {};
      },
    },
    modelRuntime: { isUsingSubscription: () => true },
    cacheWarmingStatus: undefined as
      { state: "scheduled" | "inactive"; nextWarmAt?: number } | undefined,
    getSessionStats: () => ({ contextUsage: { tokens: options.contextTokens } }),
    sessionManager: {
      getSessionId: () => "s",
      getBranch: () => [
        {
          type: "message",
          timestamp: new Date(0).toISOString(),
          message: { role: "user", timestamp: 0 },
        },
        {
          type: "message",
          message: {
            role: "assistant",
            provider: "anthropic",
            model: "claude-opus-5-5",
            stopReason: "stop",
            timestamp: touch.at,
            usage: { input: 10, output: 10, cacheRead: options.contextTokens, cacheWrite: 0 },
          },
        },
      ],
    },
  };
  return { session, warmer, requests, touch };
}

function makeKeeper(options: {
  settings?: Partial<PromptCacheSettings>;
  contextTokens?: number;
  presence?: SessionPresence;
}) {
  const timers = new FakeTimers();
  const fake = fakeSession({ contextTokens: options.contextTokens ?? 250_000, touchedAt: 0 });
  const state = {
    busy: false,
    compactions: 0,
    presence: options.presence ?? ("open" as SessionPresence),
    settings: { ...DEFAULT_PROMPT_CACHE_SETTINGS, ...options.settings },
  };
  const ref: SessionRef = { workspaceId: "w", sessionId: "s" };
  const keeper = new PromptCacheKeeper({
    session: fake.session as never,
    sessionRef: () => ref,
    host: { settings: () => state.settings, presence: () => state.presence },
    isBusy: () => state.busy,
    compact: async () => {
      state.compactions += 1;
    },
    onChanged: () => undefined,
    timers,
  });
  return { keeper, timers, state, ...fake };
}

/** A refresh touched the entry (pi saves it as a usage entry; the fake moves the reply). */
function fakeTouch(touch: { at: number }, at: number): void {
  touch.at = at;
}

await test("every session request asks for the chosen retention tier", () => {
  const { keeper, session, requests, state } = makeKeeper({});
  session.agent.streamFunction({}, {}, { sessionId: "s" });
  // Standard by default, also on a Claude subscription.
  assert.deepEqual(requests.at(-1), { sessionId: "s", cacheRetention: "short" });
  state.settings = { ...state.settings, retention: "long" };
  session.agent.streamFunction({}, {}, { sessionId: "s" });
  assert.deepEqual(requests.at(-1), { sessionId: "s", cacheRetention: "long" });
  state.settings = { ...state.settings, retention: "short" };
  session.agent.streamFunction({}, {}, { sessionId: "s" });
  // The change applies to the next request, without a restart.
  assert.deepEqual(requests.at(-1), { sessionId: "s", cacheRetention: "short" });
  assert.equal(keeper.state().nextTier, "short");
  // A compaction summary keeps pi's own choice (no caching) and its own session id.
  session.agent.streamFunction({}, {}, { sessionId: "summary", cacheRetention: "none" });
  assert.deepEqual(requests.at(-1), { sessionId: "summary", cacheRetention: "none" });
  keeper.dispose();
});

await test("an idle chat above the threshold compacts 5 seconds before the refresh point", async () => {
  const { keeper, timers, state } = makeKeeper({
    settings: { keepAliveMinutes: 0, retention: "long" },
  });
  keeper.plan();
  // 40s lifetime: pi refreshes at 30s; compaction goes at 25s, before the 40s expiry.
  assert.equal(keeper.state().idleCompactionAt, 25 * SECOND);
  await timers.advanceTo(24 * SECOND);
  assert.equal(state.compactions, 0);
  await timers.advanceTo(26 * SECOND);
  assert.equal(state.compactions, 1);
  keeper.dispose();
});

await test("no idle compaction below the threshold or when switched off", () => {
  const small = makeKeeper({ contextTokens: 150_000, settings: { keepAliveMinutes: 0 } });
  small.keeper.plan();
  assert.equal(small.keeper.state().idleCompactionAt, undefined);
  small.keeper.dispose();
  const off = makeKeeper({ settings: { keepAliveMinutes: 0, idleCompaction: false } });
  off.keeper.plan();
  assert.equal(off.keeper.state().idleCompactionAt, undefined);
  off.keeper.dispose();
});

await test("a chat that became busy or got a queued message is not compacted", async () => {
  const { keeper, timers, state } = makeKeeper({
    settings: { keepAliveMinutes: 0, retention: "long" },
  });
  keeper.plan();
  assert.equal(keeper.state().idleCompactionAt, 25 * SECOND);
  state.busy = true;
  await timers.advanceTo(30 * SECOND);
  assert.equal(state.compactions, 0);
  // Nothing is planned while busy.
  keeper.plan();
  assert.equal(keeper.state().idleCompactionAt, undefined);
  keeper.dispose();
});

await test("keep-alive holds pi's refresh over the settle and stops at the window's end", async () => {
  const { keeper, warmer, timers, state, session, touch } = makeKeeper({
    settings: { retention: "long", keepAliveMinutes: 1 },
  });
  session.agent.streamFunction({}, {}, { sessionId: "s" });
  // The run settles: the keep-alive applies, so pi's idle limit is not applied.
  (session._cacheWarmer as FakeWarmer).onAgentSettled();
  assert.equal(warmer.settled, 0);
  session.cacheWarmingStatus = { state: "scheduled", nextWarmAt: 30 * SECOND };
  keeper.plan();
  // A refresh is due before the window ends, so no compaction yet.
  assert.equal(keeper.state().idleCompactionAt, undefined);
  assert.equal(keeper.state().keepAliveUntil, 60 * SECOND);
  await timers.advanceTo(30 * SECOND);
  assert.equal(keeper.decideWarming({ warmCost: 0.08, missCost: 1.92 }), "warm");
  // After the refresh, warming restarts from the same request.
  const before = warmer.started.length;
  fakeTouch(touch, 30 * SECOND);
  keeper.onWarmed();
  assert.equal(warmer.started.length, before + 1);
  assert.equal(warmer.started.at(-1)?.options.cacheRetention, "long");
  // Past the window, the keep-alive stops and the chat is compacted while still warm.
  await timers.advanceTo(61 * SECOND);
  assert.equal(keeper.decideWarming({ warmCost: 0.08, missCost: 1.92 }), "stop");
  await timers.advanceTo(62 * SECOND);
  assert.equal(state.compactions, 1);
  keeper.dispose();
});

await test("only chats open in a window are kept warm", async () => {
  const { keeper, warmer, session, state } = makeKeeper({ presence: "background" });
  session.agent.streamFunction({}, {}, { sessionId: "s" });
  (session._cacheWarmer as FakeWarmer).onAgentSettled();
  // Not open: pi's own settle handling applies.
  assert.equal(warmer.settled, 1);
  // pi's own idle warming is stopped for a chat that is not open.
  assert.equal(keeper.decideWarming({ warmCost: 0.08, missCost: 1.92 }), "stop");
  state.presence = "open";
  assert.equal(keeper.decideWarming({ warmCost: 0.08, missCost: 1.92 }), undefined);
  keeper.dispose();
});
