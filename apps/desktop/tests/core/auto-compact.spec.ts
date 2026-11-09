import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { expect, test, type Page } from "@playwright/test";
import {
  desktopShortcut,
  launchDesktop,
  makeUserDataDir,
  makeWorkspace,
  seedAgentDir,
} from "../helpers/electron-app";

const PROVIDER = "local-models";

interface PiSettings {
  readonly compaction?: {
    readonly keepRecentTokens?: number;
    readonly modelOverrides?: Record<string, Record<string, number>>;
  };
}

/** Three local models: two enabled (1M and 200k windows), one not. */
async function seed(userDataDir: string, workspacePath: string): Promise<string> {
  const agentDir = join(userDataDir, "agent");
  await seedAgentDir(agentDir, { withOpenAiAuth: false, withDefaultModel: false });
  await writeFile(
    join(agentDir, "settings.json"),
    JSON.stringify({
      defaultProvider: PROVIDER,
      defaultModel: "big",
      enabledModels: [`${PROVIDER}/big`, `${PROVIDER}/small`],
      packages: [],
      // Kept as they are: another compaction key, a hand-tuned model and a model's other key.
      compaction: {
        keepRecentTokens: 30000,
        modelOverrides: {
          "anthropic/claude-opus-5-5": { reserveTokens: 200000 },
          [`${PROVIDER}/big`]: { reserveTokens: 16384, keepRecentTokens: 40000 },
        },
      },
    }),
  );
  const model = (id: string, name: string, contextWindow: number) => ({
    id,
    name,
    contextWindow,
    maxTokens: 4096,
  });
  await writeFile(
    join(agentDir, "models.json"),
    JSON.stringify({
      providers: {
        [PROVIDER]: {
          baseUrl: "http://127.0.0.1:9/never",
          api: "openai-completions",
          apiKey: "LOCAL_TEST_CANARY",
          models: [
            model("big", "Big Model", 1_000_000),
            model("small", "Small Model", 200_000),
            model("unused", "Unused Model", 100_000),
          ],
        },
      },
    }),
  );
  // The project sets its own threshold for the small model; pi reads it over the global one.
  await mkdir(join(workspacePath, ".pi"), { recursive: true });
  await writeFile(
    join(workspacePath, ".pi", "settings.json"),
    JSON.stringify({
      compaction: { modelOverrides: { [`${PROVIDER}/small`]: { reserveTokens: 100000 } } },
    }),
  );
  return agentDir;
}

async function piSettings(agentDir: string): Promise<PiSettings> {
  return JSON.parse(await readFile(join(agentDir, "settings.json"), "utf8")) as PiSettings;
}

function autoCompactGroup(window: Page) {
  return window.locator(".settings-section", {
    has: window.locator(".settings-section__title", { hasText: "Automatic compaction" }),
  });
}

test("auto-compaction writes pi's per-model threshold at a share of each context window", async () => {
  test.setTimeout(90_000);
  const userDataDir = await makeUserDataDir();
  const workspacePath = await makeWorkspace("auto-compact");
  const agentDir = await seed(userDataDir, workspacePath);
  const harness = await launchDesktop(userDataDir, {
    agentDir,
    initialWorkspaces: [workspacePath],
    scrubProviderEnv: true,
    testMode: "background",
  });
  try {
    const window = await harness.firstWindow();
    // Default 80%: written for each enabled model, everything else kept.
    await expect
      .poll(async () => (await piSettings(agentDir)).compaction, { timeout: 30_000 })
      .toEqual({
        keepRecentTokens: 30000,
        modelOverrides: {
          "anthropic/claude-opus-5-5": { reserveTokens: 200000 },
          [`${PROVIDER}/big`]: { reserveTokens: 200000, keepRecentTokens: 40000 },
          [`${PROVIDER}/small`]: { reserveTokens: 40000 },
        },
      });

    await window.keyboard.press(desktopShortcut(","));
    await expect(window.getByTestId("settings-surface")).toBeVisible();
    await window.getByRole("button", { name: "Models", exact: true }).click();
    const group = autoCompactGroup(window);
    await expect(group).toContainText("Big Model: compacts at 800k of 1M");
    // The project's own value wins, and the row says so.
    await expect(group).toContainText(
      "Small Model: compacts at 100k of 200k, set by this project's pi settings",
    );
    await expect(group).not.toContainText("Unused Model");

    await group.getByLabel("Auto-compact at", { exact: true }).selectOption("70");
    await expect(group).toContainText("Big Model: compacts at 700k of 1M");
    expect((await piSettings(agentDir)).compaction?.modelOverrides?.[`${PROVIDER}/big`]).toEqual({
      reserveTokens: 300000,
      keepRecentTokens: 40000,
    });

    // A per-model percentage beats the global one.
    await group.getByLabel("Auto-compact Big Model at", { exact: true }).selectOption("90");
    await expect(group).toContainText("Big Model: compacts at 900k of 1M");
    expect(
      (await piSettings(agentDir)).compaction?.modelOverrides?.[`${PROVIDER}/big`]?.reserveTokens,
    ).toBe(100000);
    expect(
      JSON.parse(await readFile(join(userDataDir, "auto-compact-settings.json"), "utf8")),
    ).toEqual({ version: 1, percent: 70, modelPercents: { [`${PROVIDER}/big`]: 90 } });
  } finally {
    await harness.close();
  }
});
