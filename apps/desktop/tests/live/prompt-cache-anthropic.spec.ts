import { readdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { expect, test, type Page } from "@playwright/test";
import {
  getDesktopState,
  getRealAuthConfig,
  launchDesktop,
  makeUserDataDir,
  makeWorkspace,
  startThreadFromSurface,
} from "../helpers/electron-app";

/**
 * Real Anthropic check for the prompt cache lifetime: with Extended chosen, requests write
 * 1-hour cache entries, and a message sent more than 5 minutes later still reads the cache.
 * Uses a tiny chat; takes about 7 minutes.
 *
 * PI_APP_REAL_AUTH=1 PI_APP_REAL_AUTH_SOURCE_DIR=<agent dir with Anthropic OAuth> \
 * PI_GUI_ANTHROPIC_MODEL=claude-sonnet-5-5 (default)
 */
const MODEL = process.env.PI_GUI_ANTHROPIC_MODEL ?? "claude-sonnet-5-5";
const GAP_MS = 6 * 60_000;

interface AssistantUsage {
  readonly input: number;
  readonly cacheRead: number;
  readonly cacheWrite: number;
  readonly cacheWrite1h?: number;
  readonly timestamp: number;
}

async function assistantUsages(agentDir: string): Promise<AssistantUsage[]> {
  const files: string[] = [];
  const walk = async (dir: string) => {
    for (const entry of await readdir(dir, { withFileTypes: true }).catch(() => [])) {
      const path = join(dir, entry.name);
      if (entry.isDirectory()) await walk(path);
      else if (entry.name.endsWith(".jsonl")) files.push(path);
    }
  };
  await walk(join(agentDir, "sessions"));
  const usages: AssistantUsage[] = [];
  for (const file of files) {
    for (const line of (await readFile(file, "utf8")).split("\n")) {
      if (!line.trim()) continue;
      const entry = JSON.parse(line) as {
        type?: string;
        message?: { role?: string; usage?: AssistantUsage; timestamp?: number };
      };
      if (entry.type !== "message" || entry.message?.role !== "assistant") continue;
      const usage = entry.message.usage;
      if (usage) usages.push({ ...usage, timestamp: entry.message.timestamp ?? 0 });
    }
  }
  return usages.sort((a, b) => a.timestamp - b.timestamp);
}

async function waitForIdle(window: Page) {
  await expect
    .poll(
      async () => {
        const state = await getDesktopState(window);
        return state.workspaces
          .flatMap((workspace) => workspace.sessions)
          .find((session) => session.id === state.selectedSessionId)?.status;
      },
      { timeout: 120_000 },
    )
    .toBe("idle");
}

test("Extended cache writes 1-hour entries and survives a gap over 5 minutes", async () => {
  test.setTimeout(15 * 60_000);
  const realAuth = getRealAuthConfig();
  test.skip(!realAuth.enabled, realAuth.skipReason);

  const userDataDir = await makeUserDataDir();
  const agentDir = join(userDataDir, "agent");
  const workspacePath = await makeWorkspace("prompt-cache-anthropic");
  // Settings → Models → Prompt cache lifetime: Extended (the default is Standard).
  await writeFile(
    join(userDataDir, "prompt-cache-settings.json"),
    JSON.stringify({
      version: 1,
      retention: "long",
      keepAliveMinutes: 120,
      idleCompaction: true,
      idleCompactionTokens: 200_000,
    }),
  );
  const harness = await launchDesktop(userDataDir, {
    initialWorkspaces: [workspacePath],
    testMode: "background",
    realAuthSourceDir: realAuth.sourceDir,
    enabledModels: [`anthropic/${MODEL}`],
  });

  try {
    const window = await harness.firstWindow();
    await startThreadFromSurface(window, { prompt: "Reply with just the word OK." });
    await expect
      .poll(async () => (await assistantUsages(agentDir)).length, { timeout: 120_000 })
      .toBe(1);
    await waitForIdle(window);
    const [first] = await assistantUsages(agentDir);
    console.log("first reply usage", JSON.stringify(first));
    // Extended: the entry is written with the 1-hour lifetime.
    expect(first?.cacheWrite ?? 0).toBeGreaterThan(0);
    expect(first?.cacheWrite1h ?? 0).toBe(first?.cacheWrite);

    const state = await getDesktopState(window);
    const usage = Object.values(state.sessionUsageBySession)[0];
    console.log("cache state", JSON.stringify(usage?.cache), usage?.lastTurnFirstOutputMs);
    expect(usage?.cache.tier).toBe("long");
    expect(usage?.cache.lifetimeSeconds).toBe(3600);
    expect(usage?.lastTurnFirstOutputMs).toBeGreaterThan(0);

    // Wait out the 5-minute lifetime. Keep-alive cannot refresh in this window (its first
    // refresh of a 1-hour entry is at 54 minutes), so a hit can only come from the 1h entry.
    await window.waitForTimeout(GAP_MS);
    await window
      .locator(".context-meter__ring")
      .first()
      .hover()
      .catch(() => undefined);
    const card = window.locator(".context-meter__card");
    if (await card.isVisible()) {
      console.log("meter", (await card.innerText()).replace(/\n/g, " | "));
      await expect(card).toContainText("1h cache");
      await expect(card).toContainText("Warm");
    }

    const composer = window.getByTestId("composer");
    await composer.fill("Reply with just the word OK again.");
    await window.getByTestId("send").click();
    await expect
      .poll(async () => (await assistantUsages(agentDir)).length, { timeout: 120_000 })
      .toBe(2);
    await waitForIdle(window);
    const [, second] = await assistantUsages(agentDir);
    console.log("second reply usage", JSON.stringify(second));
    const gap = (second?.timestamp ?? 0) - (first?.timestamp ?? 0);
    console.log("gap seconds", Math.round(gap / 1000));
    expect(gap).toBeGreaterThan(5 * 60_000);
    const firstPrompt = (first?.input ?? 0) + (first?.cacheRead ?? 0) + (first?.cacheWrite ?? 0);
    // The second request re-read the first request's prefix from cache.
    expect(second?.cacheRead ?? 0).toBeGreaterThanOrEqual(firstPrompt * 0.9);
  } finally {
    await harness.close();
  }
});
