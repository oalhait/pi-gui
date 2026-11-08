import type { AgentSession, ExtensionFactory } from "@earendil-works/pi-coding-agent";
import type { PromptCacheSettings, PromptCacheTier, SessionRef } from "@pi-gui/session-driver";
import { installCacheWarmerSeam, type CacheWarmerSeam } from "./compat/pi-cache-warmer.js";
import {
  keepAliveDecision,
  keepAliveUntil,
  planIdleCompaction,
  resolveRequestRetention,
  type SessionPresence,
} from "./prompt-cache-policy.js";
import { REQUEST_TIMING_CUSTOM_TYPE, type RequestTimingData } from "./request-timing.js";
import { latestCacheTouchMs, lastUserMessageMs, promptCacheTtlMs } from "./session-usage.js";

/** What the desktop tells the driver about prompt caching. */
export interface PromptCacheHost {
  readonly settings: () => PromptCacheSettings;
  /** Whether the chat is shown in a window, loaded in the background, or archived. */
  readonly presence: (sessionRef: SessionRef) => SessionPresence;
  /** Called when settings or presence change, so idle chats plan again. Returns unsubscribe. */
  readonly subscribe?: (listener: () => void) => () => void;
  /**
   * Compacts an idle chat the way the host shows /compact; resolves when compaction ends.
   * Without it the driver compacts directly.
   */
  readonly compact?: (sessionRef: SessionRef) => Promise<void>;
}

/** What the keeper adds to a usage snapshot. */
export interface PromptCacheKeeperState {
  /** Tier of the request that last touched the cache, when this process sent it. */
  readonly touchTier: PromptCacheTier | undefined;
  /** Tier the next request will ask for. */
  readonly nextTier: PromptCacheTier;
  readonly keepAliveUntil: number | undefined;
  readonly idleCompactionAt: number | undefined;
}

/** How often a busy chat is looked at again for its idle point. */
const IDLE_RECHECK_MS = 1_000;

interface Timers {
  readonly now: () => number;
  readonly setTimeout: (callback: () => void, ms: number) => unknown;
  readonly clearTimeout: (handle: unknown) => void;
}

const REAL_TIMERS: Timers = {
  now: () => Date.now(),
  setTimeout: (callback, ms) => {
    const handle = setTimeout(callback, ms);
    handle.unref?.();
    return handle;
  },
  clearTimeout: (handle) => clearTimeout(handle as ReturnType<typeof setTimeout>),
};

export interface PromptCacheKeeperDeps {
  readonly session: AgentSession;
  readonly sessionRef: () => SessionRef;
  readonly host: PromptCacheHost;
  /** A run, queue, send, dialog or compaction is in flight. */
  readonly isBusy: () => boolean;
  /** Compact through the driver, so the transcript shows it like /compact. */
  readonly compact: () => Promise<void>;
  /** The keeper's state changed: refresh the usage snapshot. */
  readonly onChanged: () => void;
  readonly timers?: Timers;
}

type StreamFunction = AgentSession["agent"]["streamFunction"];

/**
 * One chat's prompt-cache upkeep: the retention tier of each request, idle keep-alive past pi's
 * 30-minute idle limit, and compacting a large idle chat just before its cache expires.
 * pi sends every request, replays its own refreshes and compacts; this only decides when.
 */
export class PromptCacheKeeper {
  private readonly timers: Timers;
  private readonly seam: CacheWarmerSeam | undefined;
  private readonly unsubscribeHost: (() => void) | undefined;
  private touchTier: PromptCacheTier | undefined;
  private compactionTimer: unknown;
  private recheckTimer: unknown;
  private idleCompactionAt: number | undefined;
  private compacting = false;
  private disposed = false;
  /** The last run settled with pi's refresh kept for the keep-alive (see the warmer seam). */
  private heldOverSettle = false;
  /** First output of the reply streaming now, saved with its message at turn_end. */
  pendingFirstOutputMs: number | undefined;

  constructor(private readonly deps: PromptCacheKeeperDeps) {
    this.timers = deps.timers ?? REAL_TIMERS;
    this.wrapStreamFunction();
    this.seam = installCacheWarmerSeam(deps.session, {
      holdOverSettle: () => {
        this.heldOverSettle = this.keepAliveUntil() !== undefined;
        return this.heldOverSettle;
      },
    });
    this.unsubscribeHost = deps.host.subscribe?.(() => {
      this.plan();
      // The tier shown may have changed even when the plan did not.
      this.deps.onChanged();
    });
  }

  /** Tier the next request asks for. */
  nextTier(): PromptCacheTier {
    const model = this.deps.session.model;
    if (!model) return "short";
    return resolveRequestRetention(this.deps.host.settings(), {
      provider: model.provider,
      subscription: this.isSubscription(model.provider),
      envRetention: process.env.PI_CACHE_RETENTION,
    });
  }

  state(): PromptCacheKeeperState {
    return {
      touchTier: this.touchTier,
      nextTier: this.nextTier(),
      keepAliveUntil: this.keepAliveUntil(),
      idleCompactionAt: this.idleCompactionAt,
    };
  }

  /**
   * pi asks before each refresh. While a run is going, pi's own decision stands. While idle,
   * the keep-alive policy decides; when it stops, the chat may be compacted before expiry.
   */
  decideWarming(event: { warmCost: number; missCost: number }): "warm" | "stop" | undefined {
    if (this.disposed || this.deps.isBusy()) return undefined;
    const presence = this.presence();
    if (!this.heldOverSettle) {
      // pi's own idle warming (its `cacheWarming` setting) decides, for open chats only.
      if (presence === "open") return undefined;
      this.timers.setTimeout(() => this.plan(true), 0);
      return "stop";
    }
    const settings = this.deps.host.settings();
    const tier = this.touchTier ?? this.nextTier();
    const decision = keepAliveDecision({
      now: this.timers.now(),
      settings,
      tier,
      lastUserMessageAt: lastUserMessageMs(this.deps.session.sessionManager.getBranch()),
      presence,
      warmCost: event.warmCost,
      missCost: event.missCost,
    });
    if (decision.action === "stop") this.timers.setTimeout(() => this.plan(true), 0);
    return decision.action;
  }

  /** A refresh was saved: keep warming from the same request, and plan again. */
  onWarmed(): void {
    if (this.disposed) return;
    if (this.heldOverSettle && !this.deps.isBusy() && this.keepAliveUntil() !== undefined) {
      this.seam?.restart();
    }
    this.plan();
  }

  /** The chat went idle, settings changed or the chat was opened: plan the idle compaction. */
  plan(keepAliveStopped = false): void {
    if (this.disposed) return;
    // pi settles a run before the driver's own send and queue bookkeeping ends: look again
    // once that is done, so the idle point is not missed.
    if (this.deps.isBusy() && !this.compacting) this.recheckWhenIdle();
    const previous = this.idleCompactionAt;
    const at = this.computeCompactionAt(keepAliveStopped);
    if (at !== previous) {
      this.clearCompactionTimer();
      if (at !== undefined) {
        this.idleCompactionAt = at;
        this.compactionTimer = this.timers.setTimeout(
          () => {
            this.fireCompaction().catch((error: unknown) =>
              console.warn("[pi-sdk-driver] idle compaction failed", error),
            );
          },
          Math.max(0, at - this.timers.now()),
        );
      }
      this.deps.onChanged();
    }
  }

  dispose(): void {
    this.disposed = true;
    this.clearCompactionTimer();
    if (this.recheckTimer !== undefined) this.timers.clearTimeout(this.recheckTimer);
    this.recheckTimer = undefined;
    this.unsubscribeHost?.();
    this.seam?.dispose();
  }

  private computeCompactionAt(keepAliveStopped: boolean): number | undefined {
    if (this.compacting) return this.idleCompactionAt;
    const session = this.deps.session;
    const model = session.model;
    if (!model) return undefined;
    const branch = session.sessionManager.getBranch();
    const tier = this.touchTier ?? this.nextTier();
    const warming = session.cacheWarmingStatus;
    const until = this.keepAliveUntil();
    const willRefresh =
      !keepAliveStopped &&
      warming?.state === "scheduled" &&
      warming.nextWarmAt !== undefined &&
      (until === undefined || warming.nextWarmAt < until);
    return planIdleCompaction({
      now: this.timers.now(),
      settings: this.deps.host.settings(),
      contextTokens: session.getSessionStats().contextUsage?.tokens,
      busy: this.deps.isBusy(),
      presence: this.presence(),
      lastTouchAt: latestCacheTouchMs(model, branch),
      ttlMs: promptCacheTtlMs(model, tier),
      keepAliveWillRefresh: willRefresh,
    });
  }

  private async fireCompaction(): Promise<void> {
    this.compactionTimer = undefined;
    if (this.disposed) return;
    // Check again: a message, a queue or a setting change since planning wins.
    const planned = this.idleCompactionAt;
    this.idleCompactionAt = undefined;
    const now = this.computeCompactionAt(true);
    if (planned === undefined || now === undefined || now > this.timers.now() + 1_000) {
      this.plan();
      return;
    }
    this.compacting = true;
    this.idleCompactionAt = planned;
    this.deps.onChanged();
    try {
      await this.deps.compact();
    } catch (error) {
      console.warn("[pi-sdk-driver] idle compaction failed", error);
    } finally {
      this.compacting = false;
      this.idleCompactionAt = undefined;
      this.deps.onChanged();
    }
  }

  private recheckWhenIdle(): void {
    if (this.recheckTimer !== undefined) return;
    this.recheckTimer = this.timers.setTimeout(() => {
      this.recheckTimer = undefined;
      this.plan();
    }, IDLE_RECHECK_MS);
  }

  private clearCompactionTimer(): void {
    if (this.compactionTimer !== undefined) this.timers.clearTimeout(this.compactionTimer);
    this.compactionTimer = undefined;
    this.idleCompactionAt = undefined;
  }

  private keepAliveUntil(): number | undefined {
    if (this.disposed) return undefined;
    return keepAliveUntil({
      settings: this.deps.host.settings(),
      tier: this.touchTier ?? this.nextTier(),
      lastUserMessageAt: lastUserMessageMs(this.deps.session.sessionManager.getBranch()),
      presence: this.presence(),
    });
  }

  private presence(): SessionPresence {
    try {
      return this.deps.host.presence(this.deps.sessionRef());
    } catch {
      return "background";
    }
  }

  private isSubscription(provider: string): boolean {
    try {
      return this.deps.session.modelRuntime.isUsingSubscription(provider);
    } catch {
      return false;
    }
  }

  /**
   * Ask every model request of the session for the chosen tier. pi's request options carry
   * `cacheRetention` through to the provider and to its cache warmer, so the tier, the warmer's
   * refresh point and the expiry shown all agree. Compaction summaries pass through here
   * with their own retention and are left alone.
   */
  private wrapStreamFunction(): void {
    const agent = this.deps.session.agent;
    const original: StreamFunction = agent.streamFunction;
    const wrapped = ((model, context, options) => {
      // pi's compaction and summary requests choose their own retention ("none") and session
      // id; they neither use nor replace the session's cache entry.
      if (
        options?.cacheRetention !== undefined ||
        options?.sessionId !== this.deps.session.sessionManager.getSessionId()
      ) {
        return original(model, context, options);
      }
      const tier = this.nextTier();
      this.touchTier = tier;
      this.heldOverSettle = false;
      this.pendingFirstOutputMs = undefined;
      return original(model, context, { ...options, cacheRetention: tier });
    }) as StreamFunction;
    agent.streamFunction = wrapped;
  }
}

/**
 * The hidden extension that connects pi's warming decisions and turn boundaries to each
 * session's keeper, and saves each reply's time to first output as a custom entry (custom
 * entries never reach the model).
 */
export function createPromptCacheExtension(options: {
  readonly keeperFor: (sessionId: string) => PromptCacheKeeper | undefined;
}): ExtensionFactory {
  return (pi) => {
    pi.on("cache_warming_decision", (event, ctx) => {
      const keeper = options.keeperFor(ctx.sessionManager.getSessionId());
      const action = keeper?.decideWarming(event);
      return action ? { action } : undefined;
    });
    pi.on("turn_end", (event, ctx) => {
      const keeper = options.keeperFor(ctx.sessionManager.getSessionId());
      const firstOutputMs = keeper?.pendingFirstOutputMs;
      if (!keeper || firstOutputMs === undefined) return;
      keeper.pendingFirstOutputMs = undefined;
      const data: RequestTimingData = { messageEntryId: event.messageEntryId, firstOutputMs };
      pi.appendEntry(REQUEST_TIMING_CUSTOM_TYPE, data);
    });
  };
}
