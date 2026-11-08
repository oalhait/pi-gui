import { mkdir, mkdtemp, realpath, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test, type Page } from "@playwright/test";
import type { SessionRef } from "@pi-gui/session-driver";
import type { WorkbenchAgentCommand, WorkbenchAgentState } from "../../contracts/workbench-agent";
import {
  createNamedThread,
  createSessionViaIpc,
  desktopShortcut,
  getDesktopState,
  launchDesktop,
  makeUserDataDir,
  makeWorkspace,
  selectSession,
  type DesktopHarness,
} from "../helpers/electron-app";

type Result = WorkbenchAgentState & { error?: string; tab_id?: string };

async function run(harness: DesktopHarness, target: SessionRef, params: WorkbenchAgentCommand) {
  const result = await harness.electronApp.evaluate(
    async (_electron, input) => {
      const hooks = (
        globalThis as typeof globalThis & {
          __PI_APP_TEST_HOOKS: {
            runWorkbenchRuntimeTool: (input: unknown) => Promise<{ details: Result }>;
          };
        }
      ).__PI_APP_TEST_HOOKS;
      return hooks.runWorkbenchRuntimeTool(input);
    },
    { sessionRef: target, params },
  );
  return result.details;
}

async function selectedTarget(window: Page): Promise<SessionRef> {
  const state = await getDesktopState(window);
  return { workspaceId: state.selectedWorkspaceId, sessionId: state.selectedSessionId };
}

async function outsideFolder(): Promise<string> {
  return realpath(await mkdtemp(join(tmpdir(), "pi-gui-outside-")));
}

test("the agent opens a file outside the project read-only; it follows the disk and its relative links", async () => {
  test.setTimeout(90_000);
  const workspace = await makeWorkspace("any-file");
  const outside = await outsideFolder();
  const doc = join(outside, "research", "harness.md");
  await mkdir(join(outside, "research"), { recursive: true });
  await writeFile(doc, "# Harness\n\nSee [caching](llm-prompt-caching.md).\n");
  await writeFile(join(outside, "research", "llm-prompt-caching.md"), "# Caching notes\n");
  const harness = await launchDesktop(await makeUserDataDir(), {
    initialWorkspaces: [workspace],
    testMode: "background",
  });
  try {
    const window = await harness.firstWindow();
    await createNamedThread(window, "Outside file");
    const target = await selectedTarget(window);

    const opened = await run(harness, target, { action: "open", tool: "files", path: doc });
    expect(opened.error).toBeUndefined();
    expect(opened.selectedTabId).toBe(`file:${doc}`);
    const editor = window.getByTestId("file-editor");
    await expect(editor).toHaveAttribute("data-outside", "");
    const badge = window.getByTestId("file-editor-outside");
    await expect(badge).toContainText("Outside this project");
    await expect(badge).toContainText(doc);
    await expect(window.getByTestId("file-workbench-preview")).toContainText("Harness");
    // Read-only: the pane has no editing surface, only View source, Copy and Open.
    await expect(editor.locator("textarea, [contenteditable='true']")).toHaveCount(0);

    // Live: an edit on disk shows without reopening.
    await writeFile(doc, "# Harness, revised on disk\n\nSee [caching](llm-prompt-caching.md).\n");
    await expect(window.getByTestId("file-workbench-preview")).toContainText("revised on disk");

    // A relative link resolves against the file's own folder.
    await window.getByTestId("file-markdown-file-link").click();
    await expect(window.getByTestId("file-workbench-preview")).toContainText("Caching notes");
    const linked = join(outside, "research", "llm-prompt-caching.md");
    await expect(window.getByTestId("file-editor")).toHaveAttribute("data-path", linked);

    // capture describes the tab by its absolute path.
    const captured = await run(harness, target, { action: "capture" });
    expect(captured.tab_id).toBe(`file:${linked}`);

    // An absolute path inside the project opens as the ordinary project tab.
    const inside = await run(harness, target, {
      action: "open",
      tool: "files",
      path: join(workspace, "README.md"),
    });
    expect(inside.selectedTabId).toBe("file:README.md");
    await expect(window.getByTestId("file-editor-outside")).toHaveCount(0);

    // The tabs persist with their absolute paths across a reload.
    await window.reload();
    await expect(window.locator(`[data-testid="workbench-tab-file:${doc}"]`)).toBeVisible({
      timeout: 15_000,
    });

    // The user can open any path from the file palette, too.
    await window.keyboard.press(desktopShortcut("P"));
    await window.keyboard.type(doc);
    await window
      .getByTestId("command-palette")
      .getByRole("group", { name: "Open path" })
      .getByRole("option")
      .click();
    await expect(window.getByTestId("file-editor")).toHaveAttribute("data-path", doc);
    await expect(window.getByTestId("file-editor-outside")).toBeVisible();
  } finally {
    await harness.close();
  }
});

test("sensitive locations are refused for the agent and the user, and nothing opens", async () => {
  test.setTimeout(60_000);
  const workspace = await makeWorkspace("sensitive");
  const outside = await outsideFolder();
  await writeFile(join(outside, ".env"), "TOKEN=secret\n");
  const harness = await launchDesktop(await makeUserDataDir(), {
    initialWorkspaces: [workspace],
    testMode: "background",
  });
  try {
    const window = await harness.firstWindow();
    await createNamedThread(window, "Sensitive paths");
    const target = await selectedTarget(window);
    const ssh = await run(harness, target, {
      action: "open",
      tool: "files",
      path: "~/.ssh/config",
    });
    expect(ssh.error).toContain("SSH keys");
    expect(ssh.error).toContain(join(homedir(), ".ssh", "config"));
    expect(ssh.error).toContain("always refused");
    const env = await run(harness, target, {
      action: "open",
      tool: "files",
      path: join(outside, ".env"),
    });
    expect(env.error).toContain("environment file");
    expect(env.error).not.toContain("Error invoking remote method");
    expect(
      (await run(harness, target, { action: "list" })).tabs.some((tab) =>
        tab.id.startsWith("file:"),
      ),
    ).toBe(false);

    // The user gets the same refusal, shown in the side pane instead of a silent no-op.
    await window.keyboard.press(desktopShortcut("P"));
    await window.keyboard.type("~/.aws/credentials");
    await window
      .getByTestId("command-palette")
      .getByRole("group", { name: "Open path" })
      .getByRole("option")
      .click();
    await expect(window.locator(".workbench__error")).toContainText("AWS credentials");
    await expect(window.getByTestId("file-editor")).toHaveCount(0);
  } finally {
    await harness.close();
  }
});

test("a top-level chat opens relative paths against its own folder, even with spaces in it", async () => {
  test.setTimeout(60_000);
  const userDataDir = join(await makeUserDataDir(), "Application Support", "pi");
  await mkdir(userDataDir, { recursive: true });
  const harness = await launchDesktop(userDataDir, { testMode: "background" });
  try {
    const window = await harness.firstWindow();
    const chatsDir = await realpath(join(userDataDir, "chats")).catch(() =>
      join(userDataDir, "chats"),
    );
    await expect
      .poll(async () =>
        (await getDesktopState(window)).workspaces.some((entry) => entry.kind === "chats"),
      )
      .toBe(true);
    const chats = (await getDesktopState(window)).workspaces.find(
      (entry) => entry.kind === "chats",
    )!;
    await createSessionViaIpc(window, chats.id, "Chat with a note");
    await selectSession(window, "Chat with a note");
    const target = await selectedTarget(window);
    expect(target.workspaceId).toBe(chats.id);
    await writeFile(join(chatsDir, "harness-engineering.md"), "# Copied into the chat folder\n");

    const opened = await run(harness, target, {
      action: "open",
      tool: "files",
      path: "harness-engineering.md",
    });
    expect(opened.error).toBeUndefined();
    expect(opened.selectedTabId).toBe("file:harness-engineering.md");
    await expect(window.getByTestId("file-workbench-preview")).toContainText(
      "Copied into the chat folder",
    );
    // The absolute path to the same file is the same tab.
    const again = await run(harness, target, {
      action: "open",
      tool: "files",
      path: join(chats.path, "harness-engineering.md"),
    });
    expect(again.selectedTabId).toBe("file:harness-engineering.md");
    expect(again.tabs.filter((tab) => tab.id.startsWith("file:"))).toHaveLength(1);

    // A missing file names the folder it was looked for in and what to do.
    const missing = await run(harness, target, { action: "open", tool: "files", path: "nope.md" });
    expect(missing.error).toContain(`resolved against ${chats.path}`);
    expect(missing.error).toContain("pass an absolute path");
    expect(missing.error).not.toContain("Error invoking remote method");
  } finally {
    await harness.close();
  }
});

test("a background chat's agent changes its own pane; the chat on screen is untouched", async () => {
  test.setTimeout(90_000);
  const workspace = await makeWorkspace("background-pane");
  await writeFile(join(workspace, "alpha.md"), "# Alpha's file\n");
  const outside = await outsideFolder();
  await writeFile(join(outside, "brief.md"), "# Background brief\n");
  const harness = await launchDesktop(await makeUserDataDir(), {
    initialWorkspaces: [workspace],
    testMode: "background",
  });
  try {
    const window = await harness.firstWindow();
    await createNamedThread(window, "Background Alpha");
    const alpha = await selectedTarget(window);
    // Alpha has been on screen, so this window holds its layout from before.
    await run(harness, alpha, { action: "open", tool: "files", path: "alpha.md" });
    await createNamedThread(window, "Foreground Bravo");
    const bravo = await selectedTarget(window);
    await expect(window.getByTestId("workbench")).toHaveCount(0);

    const opened = await run(harness, alpha, {
      action: "open",
      tool: "files",
      path: join(outside, "brief.md"),
    });
    expect(opened.error).toBeUndefined();
    expect(opened.note).toContain("not on screen");
    expect(opened.selectedTabId).toBe(`file:${join(outside, "brief.md")}`);
    expect(opened.tabs.map((tab) => tab.id)).toContain("file:alpha.md");
    const listed = await run(harness, alpha, { action: "list" });
    expect(listed.tabs.map((tab) => tab.id)).toContain(`file:${join(outside, "brief.md")}`);
    await run(harness, alpha, { action: "open", tool: "review" });
    await run(harness, alpha, { action: "select", tab_id: `file:${join(outside, "brief.md")}` });

    // Capturing a file tab's pixels needs the chat on screen; the error says what to do instead.
    const capture = await run(harness, alpha, { action: "capture" });
    expect(capture.error).toContain("not on screen");
    expect(capture.error).toContain("read tool");

    // The chat on screen kept its own (closed) pane.
    await expect(
      window.getByRole("heading", { name: "Foreground Bravo", exact: true }),
    ).toBeVisible();
    await expect(window.getByTestId("workbench")).toHaveCount(0);
    expect((await run(harness, bravo, { action: "list" })).tabs.map((tab) => tab.id)).toEqual([
      "changes",
    ]);

    // Opening Alpha shows what its agent did.
    await selectSession(window, "Background Alpha");
    await expect(window.getByTestId("file-editor")).toHaveAttribute(
      "data-path",
      join(outside, "brief.md"),
    );
    await expect(window.getByTestId("file-workbench-preview")).toContainText("Background brief");
    await expect(window.locator('[data-testid="workbench-tab-file:alpha.md"]')).toBeVisible();
    await expect(window.locator('[data-testid="workbench-tab-changes"]')).toBeVisible();
  } finally {
    await harness.close();
  }
});
