import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { expect, test, type Page } from "@playwright/test";
import {
  desktopShortcut,
  getDesktopState,
  getSelectedTranscript,
  launchDesktop,
  makeUserDataDir,
  makeWorkspace,
  seedAgentDir,
  startThreadFromSurface,
} from "../helpers/electron-app";
import {
  cacheControls,
  startScriptedAnthropicServer,
  type ScriptedAnthropicRequest,
  type ScriptedAnthropicServer,
} from "../helpers/scripted-anthropic-server";

const PROVIDER = "scripted-anthropic";

/**
 * Two models on a local Anthropic Messages endpoint. "scripted" declares a 20 s / 40 s cache
 * lifetime, so pi's refresh point is at 10 s / 30 s and idle compaction at 5 s / 25 s;
 * "quick" lapses after 3 s, for the cold-cache notice.
 */
async function seedScriptedAnthropic(
  userDataDir: string,
  server: ScriptedAnthropicServer,
  options: {
    readonly model: "scripted" | "quick";
    readonly promptCache?: object;
    /** Catalog prices per million tokens; pi only warms when a refresh is worth it. */
    readonly cost?: object;
  },
): Promise<string> {
  const agentDir = join(userDataDir, "agent");
  await seedAgentDir(agentDir, { withOpenAiAuth: false, withDefaultModel: false });
  await writeFile(
    join(agentDir, "settings.json"),
    JSON.stringify({
      defaultProvider: PROVIDER,
      defaultModel: options.model,
      enabledModels: [`${PROVIDER}/scripted`, `${PROVIDER}/quick`],
      packages: [],
      cacheWarming: options.cost ? "streaming" : "off",
      // Small chats still have something to summarize.
      compaction: { keepRecentTokens: 1 },
    }),
  );
  const model = (id: string, promptCache: object) => ({
    id,
    name: id,
    reasoning: false,
    input: ["text"],
    contextWindow: 1_000_000,
    maxTokens: 4096,
    cost: options.cost ?? { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    promptCache,
  });
  await writeFile(
    join(agentDir, "models.json"),
    JSON.stringify({
      providers: {
        [PROVIDER]: {
          baseUrl: server.baseUrl,
          api: "anthropic-messages",
          apiKey: "LOCAL_TEST_CANARY",
          models: [
            model("scripted", { short: 20, long: 40 }),
            model("quick", { short: 3, long: 6 }),
          ],
        },
      },
    }),
  );
  if (options.promptCache) {
    await writeFile(
      join(userDataDir, "prompt-cache-settings.json"),
      JSON.stringify({ version: 1, ...options.promptCache }),
    );
  }
  return agentDir;
}

/** Usage by prompt: "big" chats report 250k cached tokens, others 50k. */
function reply(request: ScriptedAnthropicRequest, hold?: Promise<void>) {
  if (request.summary) return { text: "## Goal\nSummary of the chat so far." };
  const big = /\bbig\b/i.test(request.lastUserText);
  return {
    text: "Done.",
    cacheRead: big ? 250_000 : 50_000,
    cacheWrite: 100,
    ...(hold && request.lastUserText.includes("hold") ? { hold } : {}),
  };
}

function sessionRequests(server: ScriptedAnthropicServer, prompt: string) {
  return server.requests.filter((request) => !request.summary && request.lastUserText === prompt);
}

async function waitForIdle(window: Page) {
  await expect
    .poll(async () => {
      const state = await getDesktopState(window);
      return state.workspaces
        .flatMap((workspace) => workspace.sessions)
        .find((session) => session.id === state.selectedSessionId)?.status;
    })
    .toBe("idle");
}

/** Start a thread with `prompt` and wait for its reply. */
async function startThread(window: Page, server: ScriptedAnthropicServer, prompt: string) {
  await startThreadFromSurface(window, { prompt });
  await expect.poll(() => sessionRequests(server, prompt).length, { timeout: 20_000 }).toBe(1);
  await waitForIdle(window);
}

async function send(
  window: Page,
  server: ScriptedAnthropicServer,
  text: string,
  options: { readonly wait?: boolean } = {},
) {
  const composer = window.getByTestId("composer");
  await composer.fill(text);
  await window.getByTestId("send").click();
  await expect(composer).toHaveValue("");
  if (options.wait === false) return;
  await expect.poll(() => sessionRequests(server, text).length, { timeout: 20_000 }).toBe(1);
  await waitForIdle(window);
}

async function openModelsSettings(window: Page) {
  await window.keyboard.press(desktopShortcut(","));
  await expect(window.getByTestId("settings-surface")).toBeVisible();
  await window.getByRole("button", { name: "Models", exact: true }).click();
}

/** The thread shows the compaction like /compact: its summary and the finished note. */
async function showsCompaction(window: Page): Promise<boolean> {
  const transcript = JSON.stringify((await getSelectedTranscript(window))?.transcript ?? []);
  return transcript.includes("Compacted session context");
}

test("the cache lifetime setting persists and changes the outgoing request", async () => {
  test.setTimeout(120_000);
  const server = await startScriptedAnthropicServer(reply);
  const userDataDir = await makeUserDataDir();
  const workspacePath = await makeWorkspace("prompt-cache-lifetime");
  const agentDir = await seedScriptedAnthropic(userDataDir, server, { model: "scripted" });
  const launch = () =>
    launchDesktop(userDataDir, {
      agentDir,
      initialWorkspaces: [workspacePath],
      scrubProviderEnv: true,
      testMode: "background",
    });
  let harness = await launch();
  try {
    let window = await harness.firstWindow();
    // Standard by default: no ttl, so Anthropic's 5-minute lifetime.
    await startThread(window, server, "first message");
    const first = sessionRequests(server, "first message").at(-1);
    expect(cacheControls(first?.body).length).toBeGreaterThan(0);
    expect(cacheControls(first?.body).every((control) => control.ttl === undefined)).toBe(true);

    await openModelsSettings(window);
    const lifetime = window.getByLabel("Prompt cache lifetime", { exact: true });
    await expect(lifetime).toHaveValue("short");
    await lifetime.selectOption("long");
    await expect
      .poll(
        async () =>
          JSON.parse(
            await readFile(join(userDataDir, "prompt-cache-settings.json"), "utf8").catch(
              () => "{}",
            ),
          ) as unknown,
      )
      .toMatchObject({ version: 1, retention: "long" });
    // The next request asks for the 1-hour tier, without a restart.
    await window.getByRole("button", { name: "Back to app", exact: true }).click();
    await send(window, server, "second message");
    const second = sessionRequests(server, "second message").at(-1);
    expect(cacheControls(second?.body).length).toBeGreaterThan(0);
    expect(cacheControls(second?.body).every((control) => control.ttl === "1h")).toBe(true);

    await harness.close();
    harness = await launch();
    window = await harness.firstWindow();
    await openModelsSettings(window);
    await expect(window.getByLabel("Prompt cache lifetime", { exact: true })).toHaveValue("long");
  } finally {
    await harness.close();
    await server.close();
  }
});

test("an idle chat is compacted before its cache expires, only above the threshold", async () => {
  test.setTimeout(120_000);
  const server = await startScriptedAnthropicServer(reply);
  const userDataDir = await makeUserDataDir();
  const workspacePath = await makeWorkspace("prompt-cache-idle-compaction");
  const agentDir = await seedScriptedAnthropic(userDataDir, server, {
    model: "scripted",
    promptCache: {
      retention: "short",
      keepAliveMinutes: 0,
      idleCompaction: true,
      idleCompactionTokens: 200_000,
    },
  });
  const harness = await launchDesktop(userDataDir, {
    agentDir,
    initialWorkspaces: [workspacePath],
    scrubProviderEnv: true,
    testMode: "background",
  });
  try {
    const window = await harness.firstWindow();
    // A small chat (50k tokens) is left alone.
    await startThread(window, server, "small chat");
    await send(window, server, "still small");
    const smallTouch = sessionRequests(server, "still small").at(-1)?.receivedAt ?? 0;

    // A big chat (250k tokens) compacts 5 s before pi's refresh point at 10 s.
    await startThread(window, server, "a big chat");
    await send(window, server, "big again");
    const bigTouch = sessionRequests(server, "big again").at(-1)?.receivedAt ?? 0;
    const summaries = () => server.requests.filter((request) => request.summary);
    await expect.poll(() => summaries().length, { timeout: 30_000 }).toBeGreaterThan(0);
    // pi's summary request uses its own system prompt and no cache breakpoints, so it does not
    // read the warm prefix (see the upstream proposal for cache-safe compaction).
    expect(cacheControls(summaries()[0]?.body)).toEqual([]);
    const after = (summaries()[0]?.receivedAt ?? 0) - bigTouch;
    expect(after).toBeGreaterThan(3_000);
    // Before the 20 s cache expiry.
    expect(after).toBeLessThan(20_000);
    await waitForIdle(window);
    await expect.poll(() => showsCompaction(window)).toBe(true);

    // The small chat's cache has expired by now and it was never compacted. (One compaction
    // can send two summary requests: the history and the start of a long last turn.)
    await expect.poll(() => Date.now() - smallTouch, { timeout: 30_000 }).toBeGreaterThan(21_000);
    const summarized = summaries().map((request) => JSON.stringify(request.body));
    expect(
      summarized.every((body) => body.includes("big again") || body.includes("a big chat")),
    ).toBe(true);
    expect(summarized.some((body) => body.includes("small"))).toBe(false);
  } finally {
    await harness.close();
    await server.close();
  }
});

test("a running chat, or one with queued messages, is never compacted", async () => {
  test.setTimeout(120_000);
  let release = () => undefined as void;
  const hold = new Promise<void>((resolve) => {
    release = resolve;
  });
  const server = await startScriptedAnthropicServer((request) => reply(request, hold));
  const userDataDir = await makeUserDataDir();
  const workspacePath = await makeWorkspace("prompt-cache-busy");
  const agentDir = await seedScriptedAnthropic(userDataDir, server, {
    model: "scripted",
    promptCache: {
      retention: "short",
      keepAliveMinutes: 0,
      idleCompaction: true,
      idleCompactionTokens: 200_000,
    },
  });
  const harness = await launchDesktop(userDataDir, {
    agentDir,
    initialWorkspaces: [workspacePath],
    scrubProviderEnv: true,
    testMode: "background",
  });
  try {
    const window = await harness.firstWindow();
    // Above the threshold: idle compaction would run 5 s after this reply.
    await startThread(window, server, "a big chat");
    const touch = sessionRequests(server, "a big chat").at(-1)?.receivedAt ?? 0;
    expect(touch).toBeGreaterThan(0);
    // A reply that keeps running, and a message queued behind it.
    await send(window, server, "big, hold on", { wait: false });
    await expect.poll(() => sessionRequests(server, "big, hold on").length).toBe(1);
    await send(window, server, "queued after the big one", { wait: false });
    await expect
      .poll(async () => (await getDesktopState(window)).queuedComposerMessages.length)
      .toBe(1);
    // Past the planned compaction and pi's refresh point: still nothing compacted.
    await expect.poll(() => Date.now() - touch, { timeout: 20_000 }).toBeGreaterThan(12_000);
    expect(server.requests.filter((request) => request.summary)).toHaveLength(0);
    release();
    await expect
      .poll(() => sessionRequests(server, "queued after the big one").length, { timeout: 20_000 })
      .toBe(1);
  } finally {
    release();
    await harness.close();
    await server.close();
  }
});

test("a large chat with a cold cache offers Compact first and keeps the draft", async () => {
  test.setTimeout(120_000);
  const server = await startScriptedAnthropicServer((request) => reply(request));
  const userDataDir = await makeUserDataDir();
  const workspacePath = await makeWorkspace("prompt-cache-cold-notice");
  const agentDir = await seedScriptedAnthropic(userDataDir, server, {
    model: "quick",
    promptCache: {
      retention: "short",
      keepAliveMinutes: 0,
      idleCompaction: false,
      idleCompactionTokens: 200_000,
    },
  });
  const harness = await launchDesktop(userDataDir, {
    agentDir,
    initialWorkspaces: [workspacePath],
    scrubProviderEnv: true,
    testMode: "background",
  });
  try {
    const window = await harness.firstWindow();
    await startThread(window, server, "a big chat");
    const notice = window.getByTestId("cold-cache-notice");
    // The 3-second cache lapses; nothing compacts on its own (idle compaction is off).
    await expect(notice).toBeVisible({ timeout: 15_000 });
    await expect(notice).toContainText("Cache expired");
    await expect(notice).toContainText("250k tokens");
    const composer = window.getByTestId("composer");
    await composer.fill("my next question");
    await notice.getByRole("button", { name: "Compact first" }).click();
    await expect
      .poll(() => server.requests.filter((request) => request.summary).length)
      .toBeGreaterThan(0);
    await expect.poll(() => showsCompaction(window)).toBe(true);
    await expect(notice).toBeHidden();
    await expect(composer).toHaveValue("my next question");
  } finally {
    await harness.close();
    await server.close();
  }
});

test("an open idle chat is kept warm until its keep-alive window ends", async () => {
  test.setTimeout(150_000);
  const server = await startScriptedAnthropicServer((request) => reply(request));
  const userDataDir = await makeUserDataDir();
  const workspacePath = await makeWorkspace("prompt-cache-keep-alive");
  const agentDir = await seedScriptedAnthropic(userDataDir, server, {
    model: "scripted",
    // Opus 5.5 prices: a 250k miss costs far more than a refresh, so pi's economics warm.
    cost: { input: 4, output: 20, cacheRead: 0.2, cacheWrite: 5 },
    promptCache: {
      retention: "long",
      keepAliveMinutes: 1,
      idleCompaction: false,
      idleCompactionTokens: 200_000,
    },
  });
  const harness = await launchDesktop(userDataDir, {
    agentDir,
    initialWorkspaces: [workspacePath],
    scrubProviderEnv: true,
    testMode: "background",
  });
  try {
    const window = await harness.firstWindow();
    await startThread(window, server, "a big chat");
    const touch = sessionRequests(server, "a big chat").at(-1)?.receivedAt ?? 0;
    const warms = () => server.requests.filter((request) => request.body.max_tokens === 1);
    // pi's 40 s entry is refreshed at 30 s although the run has ended: pi's default
    // ("streaming") stops warming when a run settles, and its idle mode would stop a real
    // 1-hour entry at once (its 54-minute refresh is past pi's 30-minute idle cap).
    await expect.poll(() => warms().length, { timeout: 45_000 }).toBe(1);
    const firstWarm = warms()[0];
    expect((firstWarm?.receivedAt ?? 0) - touch).toBeGreaterThan(25_000);
    expect(cacheControls(firstWarm?.body).every((control) => control.ttl === "1h")).toBe(true);
    // The refresh counts in the thread's usage, as pi records it.
    await expect
      .poll(async () => {
        const usage = Object.values((await getDesktopState(window)).sessionUsageBySession)[0];
        return usage?.totals.cacheRead ?? 0;
      })
      .toBeGreaterThanOrEqual(500_000);
    // The next refresh point (60 s) is at the end of the 1-minute window: no more refreshes.
    await expect.poll(() => Date.now() - touch, { timeout: 60_000 }).toBeGreaterThan(70_000);
    expect(warms()).toHaveLength(1);
  } finally {
    await harness.close();
    await server.close();
  }
});

test("with the default Standard lifetime, an open idle chat is refreshed every 0.9 lifetimes until the window ends", async () => {
  test.setTimeout(150_000);
  const server = await startScriptedAnthropicServer((request) => reply(request));
  const userDataDir = await makeUserDataDir();
  const workspacePath = await makeWorkspace("prompt-cache-keep-alive-standard");
  const agentDir = await seedScriptedAnthropic(userDataDir, server, {
    model: "scripted",
    cost: { input: 4, output: 20, cacheRead: 0.2, cacheWrite: 5 },
    promptCache: {
      retention: "short",
      keepAliveMinutes: 1,
      idleCompaction: false,
      idleCompactionTokens: 200_000,
    },
  });
  const harness = await launchDesktop(userDataDir, {
    agentDir,
    initialWorkspaces: [workspacePath],
    scrubProviderEnv: true,
    testMode: "background",
  });
  try {
    const window = await harness.firstWindow();
    await startThread(window, server, "a big chat");
    const touch = sessionRequests(server, "a big chat").at(-1)?.receivedAt ?? 0;
    const warms = () => server.requests.filter((request) => request.body.max_tokens === 1);
    // The 20 s entry is refreshed every 10 s while inside the 1-minute window, then no more.
    await expect.poll(() => Date.now() - touch, { timeout: 90_000 }).toBeGreaterThan(75_000);
    expect(warms().length).toBeGreaterThanOrEqual(4);
    expect(warms().length).toBeLessThanOrEqual(6);
    expect(warms().every((request) => request.receivedAt - touch < 62_000)).toBe(true);
    expect(
      warms().every((request) =>
        cacheControls(request.body).every((control) => control.ttl === undefined),
      ),
    ).toBe(true);
  } finally {
    await harness.close();
    await server.close();
  }
});
