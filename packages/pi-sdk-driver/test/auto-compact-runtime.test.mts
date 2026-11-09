import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import type { AutoCompactSettings } from "@pi-gui/session-driver";
import { RuntimeSupervisor } from "../dist/runtime-supervisor.js";

async function setup() {
  const root = await mkdtemp(join(tmpdir(), "pi-gui-auto-compact-"));
  const agentDir = join(root, "agent");
  const workspacePath = join(root, "workspace");
  await mkdir(agentDir, { recursive: true });
  await mkdir(join(workspacePath, ".pi"), { recursive: true });
  await writeFile(join(agentDir, "auth.json"), "{}");
  await writeFile(
    join(agentDir, "settings.json"),
    JSON.stringify({
      packages: [],
      enabledModels: ["local/big", "local/small"],
      compaction: {
        keepRecentTokens: 30000,
        modelOverrides: { "someone/else": { reserveTokens: 1234 } },
      },
    }),
  );
  const model = (id: string, contextWindow: number) => ({ id, contextWindow, maxTokens: 4096 });
  await writeFile(
    join(agentDir, "models.json"),
    JSON.stringify({
      providers: {
        local: {
          baseUrl: "http://127.0.0.1:9/never",
          api: "openai-completions",
          apiKey: "LOCAL_TEST_CANARY",
          models: [model("big", 1_000_000), model("small", 200_000), model("off", 100_000)],
        },
      },
    }),
  );
  return { agentDir, workspace: { workspaceId: "w", path: workspacePath } };
}

const settingsOf = async (agentDir: string) =>
  JSON.parse(await readFile(join(agentDir, "settings.json"), "utf8")) as {
    compaction: Record<string, unknown>;
  };

await test("snapshots keep pi's per-model reserve at the chosen percentage", async () => {
  const { agentDir, workspace } = await setup();
  let policy: AutoCompactSettings = { percent: 80, modelPercents: {} };
  const runtime = new RuntimeSupervisor({ agentDir, autoCompact: () => policy });

  const snapshot = await runtime.getRuntimeSnapshot(workspace);
  assert.deepEqual((await settingsOf(agentDir)).compaction, {
    keepRecentTokens: 30000,
    modelOverrides: {
      "someone/else": { reserveTokens: 1234 },
      "local/big": { reserveTokens: 200_000 },
      "local/small": { reserveTokens: 40_000 },
    },
  });
  const byId = new Map(snapshot.models.map((model) => [model.modelId, model]));
  assert.equal(byId.get("big")?.contextWindow, 1_000_000);
  assert.equal(byId.get("big")?.compactAtTokens, 800_000);
  assert.equal(byId.get("small")?.compactAtTokens, 160_000);

  // A percentage change applies on the next snapshot; a per-model one beats it.
  policy = { percent: 70, modelPercents: { "local/small": 90 } };
  const changed = await runtime.refreshRuntime(workspace);
  const after = new Map(changed.models.map((model) => [model.modelId, model]));
  assert.equal(after.get("big")?.compactAtTokens, 700_000);
  assert.equal(after.get("small")?.compactAtTokens, 180_000);

  // Enabling another model adds its entry.
  await runtime.setScopedModelPatterns(workspace, ["local/big", "local/small", "local/off"]);
  const overrides = (await settingsOf(agentDir)).compaction.modelOverrides as Record<
    string,
    { reserveTokens: number }
  >;
  assert.equal(overrides["local/off"]?.reserveTokens, 30_000);
});

await test("a project's own model entry wins and is shown as the effective threshold", async () => {
  const { agentDir, workspace } = await setup();
  await writeFile(
    join(workspace.path, ".pi", "settings.json"),
    JSON.stringify({ compaction: { modelOverrides: { "local/big": { reserveTokens: 500_000 } } } }),
  );
  const runtime = new RuntimeSupervisor({
    agentDir,
    autoCompact: () => ({ percent: 80, modelPercents: {} }),
  });
  const snapshot = await runtime.getRuntimeSnapshot(workspace);
  // The global entry is still written, but pi reads the project's.
  assert.equal(
    ((await settingsOf(agentDir)).compaction.modelOverrides as Record<string, unknown>)["local/big"]
      ? true
      : false,
    true,
  );
  assert.equal(snapshot.models.find((model) => model.modelId === "big")?.compactAtTokens, 500_000);
});
