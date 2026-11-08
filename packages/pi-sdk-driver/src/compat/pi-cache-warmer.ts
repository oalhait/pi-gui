/**
 * Private Pi 1.4 hooks into a session's cache warmer, for keeping an idle chat warm past pi's
 * fixed 30-minute idle limit.
 *
 * pi's warmer (`core/cache-warmer.js`) replays the session's last request with a one-token cap
 * shortly before its cache entry expires, and asks extensions through `cache_warming_decision`
 * before each refresh. Its idle phase stops 30 minutes after the request that started it, so a
 * 1-hour entry, whose first refresh is due after 54 minutes, is never refreshed while idle.
 * There is no setting or hook for that limit (see the upstream proposal), so this seam:
 *
 * - remembers the last request pi asked the warmer to keep warm (`start`);
 * - lets the run stay in its active phase when the run settles (`onAgentSettled`), so the
 *   refresh already scheduled for that request still happens;
 * - restarts warming from the same request after a refresh (`restart`), giving one more refresh.
 *
 * Every refresh still goes through pi's own replay, safety checks (context changed, model
 * changed, deadline missed, warming off) and the `cache_warming_decision` hook, where pi-gui
 * applies its keep-alive policy. An upstream shape change fails here, closed: warming falls
 * back to pi's own behaviour.
 */

interface WarmerRequest {
  readonly model: unknown;
  readonly context: unknown;
  readonly options: unknown;
}

interface PrivateCacheWarmer {
  start(request: WarmerRequest, isCurrent: () => boolean): void;
  onAgentSettled(): void;
}

export interface CacheWarmerSeam {
  /** Start warming again from the last request, if its context is still current. */
  restart(): boolean;
  /** Cache retention of the last request pi asked to keep warm. */
  lastRetention(): string | undefined;
  dispose(): void;
}

export interface CacheWarmerSeamHooks {
  /** At run settle: true keeps pi's scheduled refresh instead of applying its idle limit. */
  readonly holdOverSettle: () => boolean;
}

function isPrivateCacheWarmer(value: unknown): value is PrivateCacheWarmer {
  if (typeof value !== "object" || value === null) return false;
  const warmer = value as Partial<PrivateCacheWarmer>;
  return typeof warmer.start === "function" && typeof warmer.onAgentSettled === "function";
}

/** Install the seam on a session; undefined when this pi build has no compatible warmer. */
export function installCacheWarmerSeam(
  session: object,
  hooks: CacheWarmerSeamHooks,
): CacheWarmerSeam | undefined {
  const warmer = (session as { _cacheWarmer?: unknown })._cacheWarmer;
  if (!isPrivateCacheWarmer(warmer)) return undefined;
  const originalStart = warmer.start;
  const originalSettled = warmer.onAgentSettled;
  let last: { request: WarmerRequest; isCurrent: () => boolean } | undefined;
  let disposed = false;

  warmer.start = function start(request, isCurrent) {
    if (!disposed) last = { request, isCurrent };
    originalStart.call(this, request, isCurrent);
  };
  warmer.onAgentSettled = function onAgentSettled() {
    let hold = false;
    try {
      hold = !disposed && hooks.holdOverSettle();
    } catch {
      hold = false;
    }
    if (!hold) originalSettled.call(this);
  };

  return {
    restart() {
      if (disposed || !last) return false;
      let current = false;
      try {
        current = last.isCurrent();
      } catch {
        current = false;
      }
      if (!current) return false;
      originalStart.call(warmer, last.request, last.isCurrent);
      return true;
    },
    lastRetention() {
      const options = last?.request.options as { cacheRetention?: unknown } | undefined;
      return typeof options?.cacheRetention === "string" ? options.cacheRetention : undefined;
    },
    dispose() {
      disposed = true;
      last = undefined;
      warmer.start = originalStart;
      warmer.onAgentSettled = originalSettled;
    },
  };
}
