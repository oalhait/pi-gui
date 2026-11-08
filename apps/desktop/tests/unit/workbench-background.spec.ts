import { expect, test } from "@playwright/test";
import type { SessionRef } from "@pi-gui/session-driver/types";
import type { TaskWorkbenchTemplate } from "../../contracts/workbench";
import { WorkbenchRequests, type WorkbenchOwner } from "../../electron/ipc/workbench-requests";
import { BackgroundWorkbench } from "../../electron/platform/workbench-background";
import { WorkbenchAgentOwner } from "../../electron/platform/workbench-agent";

const background = { workspaceId: "repo", sessionId: "background" };
const shown = { workspaceId: "repo", sessionId: "shown" };

function fixture() {
  const saved = new Map<string, TaskWorkbenchTemplate>();
  const changed: SessionRef[] = [];
  const owner: WorkbenchOwner = {
    async getTaskWorkbenchTemplate(target) {
      return structuredClone(saved.get(JSON.stringify(target)) ?? null);
    },
    async saveTaskWorkbenchTemplate(target, value) {
      saved.set(JSON.stringify(target), structuredClone(value));
    },
  };
  const requests = new WorkbenchRequests(owner, (target) => changed.push(target));
  const browserActions: unknown[] = [];
  const workbench = new BackgroundWorkbench({
    update: (target, change) => requests.update(target, change),
    browser: () =>
      ({
        backgroundPages: () => undefined,
        backgroundAction: (_target: SessionRef, action: unknown) => {
          browserActions.push(action);
          return { activeTabId: "", loaded: false };
        },
      }) as never,
    extensionViews: () => [],
  });
  const sent: string[] = [];
  const window = {
    isDestroyed: () => false,
    webContents: { isDestroyed: () => false, send: (channel: string) => sent.push(channel) },
  };
  const view = { activeView: "threads", selectedWorkspaceId: "repo", selectedSessionId: "shown" };
  const agent = new WorkbenchAgentOwner(
    () => ({ allWindows: () => [window], viewForWindow: () => view }) as never,
    undefined,
    { background: workbench, resolveFile: async (_target, _cwd, path) => path },
  );
  return { agent, saved, changed, sent, browserActions };
}

test("a background chat's agent changes only that chat's saved layout, never the pane on screen", async () => {
  const { agent, saved, changed, sent } = fixture();
  const opened = await agent.execute(
    background,
    { action: "open", tool: "files", path: "/Users/me/notes.md" },
    undefined,
    "/repo",
  );
  expect(opened.state).toMatchObject({
    visible: true,
    selectedTabId: "file:/Users/me/notes.md",
    tabs: [{ id: "changes" }, { id: "file:/Users/me/notes.md", title: "/Users/me/notes.md" }],
  });
  expect(opened.state.note).toContain("not on screen");
  // Nothing was sent to the window, which shows another chat.
  expect(sent).toEqual([]);
  expect(changed).toEqual([background]);
  expect(saved.has(JSON.stringify(shown))).toBe(false);
  expect(saved.get(JSON.stringify(background))?.tools).toContainEqual({
    kind: "file",
    path: "/Users/me/notes.md",
  });

  await agent.execute(background, { action: "select", tab_id: "changes" });
  await agent.execute(background, { action: "close", tab_id: "file:/Users/me/notes.md" });
  const listed = await agent.execute(background, { action: "list" });
  expect(listed.state.tabs.map((tab) => tab.id)).toEqual(["changes"]);
  expect(listed.state.selectedTabId).toBe("changes");
  await agent.execute(background, { action: "hide" });
  expect(saved.get(JSON.stringify(background))?.visibility).toBe("hidden");
  // list does not write.
  const writes = changed.length;
  await agent.execute(background, { action: "list" });
  expect(changed).toHaveLength(writes);
});

test("background capture and read explain what needs the chat on screen", async () => {
  const { agent, browserActions } = fixture();
  await agent.execute(background, { action: "open", tool: "review" });
  await expect(agent.execute(background, { action: "capture" })).rejects.toThrow(
    /not on screen.*Use read for a browser tab.*read tool/,
  );
  await expect(agent.execute(background, { action: "read", tab_id: "changes" })).rejects.toThrow(
    "read works on browser tabs only",
  );
  await expect(
    agent.execute(background, { action: "select", tab_id: "terminal:one" }),
  ).rejects.toThrow("on screen");
  await expect(agent.execute(background, { action: "select", tab_id: "nope" })).rejects.toThrow(
    "Unknown tab_id",
  );
  // A browser page opened in the background is saved for when the chat loads.
  const opened = await agent.execute(background, {
    action: "open",
    tool: "browser",
    url: "https://example.com/",
  });
  expect(browserActions).toEqual([{ kind: "new-tab", url: "https://example.com/" }]);
  expect(opened.state.selectedTabId).toBe("browser");
});
