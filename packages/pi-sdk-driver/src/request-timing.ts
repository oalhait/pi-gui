/** The custom entry that records how long each reply took to start streaming. */
export const REQUEST_TIMING_CUSTOM_TYPE = "pi-gui.request-timing";

export interface RequestTimingData {
  /** The assistant message entry the timing belongs to. */
  readonly messageEntryId: string;
  /** Milliseconds from sending the request to its first streamed output. */
  readonly firstOutputMs: number;
}

/** The latest reply's saved time to first output, from the timing entries on a branch. */
export function latestFirstOutputMs(
  entries: readonly {
    readonly type: string;
    readonly customType?: string;
    readonly data?: unknown;
  }[],
): number | undefined {
  for (let index = entries.length - 1; index >= 0; index -= 1) {
    const entry = entries[index];
    if (entry?.type !== "custom" || entry.customType !== REQUEST_TIMING_CUSTOM_TYPE) continue;
    const data = entry.data as Partial<RequestTimingData> | undefined;
    if (typeof data?.firstOutputMs === "number" && Number.isFinite(data.firstOutputMs)) {
      return data.firstOutputMs;
    }
  }
  return undefined;
}
