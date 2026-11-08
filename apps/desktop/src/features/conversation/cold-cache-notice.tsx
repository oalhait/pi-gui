import { useEffect, useState } from "react";
import type { SessionUsageSnapshot } from "@pi-gui/session-driver";
import { COLD_REASON_LABELS } from "./context-meter";

/** Contexts at least this large are slow and costly to re-read, so a cold cache is pointed out. */
export const COLD_CACHE_NOTICE_TOKENS = 100_000;

/** Whether the next message re-reads a large chat because its prompt cache is cold. */
export function coldCacheNotice(
  usage: SessionUsageSnapshot | undefined,
  now: number,
): { readonly tokens: number; readonly reason: string } | undefined {
  const tokens = usage?.context?.tokens;
  if (typeof tokens !== "number" || tokens < COLD_CACHE_NOTICE_TOKENS) return undefined;
  const cache = usage?.cache;
  if (!cache || cache.idleCompactionAt) return undefined;
  const expired = cache.expiresAt !== undefined && Date.parse(cache.expiresAt) <= now;
  const reason = cache.coldReason ?? (expired ? "expired" : undefined);
  return reason ? { tokens, reason: COLD_REASON_LABELS[reason] } : undefined;
}

/**
 * Above the composer of a large chat whose cache is cold: the next message re-reads the whole
 * chat at full price. "Compact first" compacts like /compact and keeps the draft.
 */
export function ColdCacheNotice({
  usage,
  running,
}: {
  readonly usage: SessionUsageSnapshot | undefined;
  readonly running: boolean;
}) {
  const now = useMinuteClock(usage?.cache.expiresAt);
  const [compacting, setCompacting] = useState(false);
  const notice = running ? undefined : coldCacheNotice(usage, now);
  if (!notice) return null;
  const tokens = `${Math.round(notice.tokens / 1000)}k`;
  return (
    <div className="cold-cache-notice" role="status" data-testid="cold-cache-notice">
      <span className="cold-cache-notice__text">
        {notice.reason === "expired"
          ? `Cache expired — this message will re-read ${tokens} tokens (slower, and costs more).`
          : `Cache cold (${notice.reason}) — this message will re-read ${tokens} tokens (slower, and costs more).`}
      </span>
      <button
        className="button button--secondary cold-cache-notice__action"
        disabled={compacting}
        type="button"
        onClick={() => {
          const api = window.piApp;
          if (!api) return;
          setCompacting(true);
          api.compactSession().then(
            () => setCompacting(false),
            (error: unknown) => {
              console.error("[renderer] compactSession failed", error);
              setCompacting(false);
            },
          );
        }}
      >
        Compact first
      </button>
    </div>
  );
}

/** Current time, updated when the cache expires and then every 30 seconds. */
function useMinuteClock(expiresAt: string | undefined): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const expiry = expiresAt ? Date.parse(expiresAt) - Date.now() : undefined;
    const atExpiry =
      expiry !== undefined && expiry > 0
        ? window.setTimeout(() => setNow(Date.now()), expiry + 50)
        : undefined;
    const interval = window.setInterval(() => setNow(Date.now()), 30_000);
    return () => {
      if (atExpiry !== undefined) window.clearTimeout(atExpiry);
      window.clearInterval(interval);
    };
  }, [expiresAt]);
  return now;
}
