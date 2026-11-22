import { expect, test } from "@playwright/test";
import {
  createNamedThread,
  launchDesktop,
  makeUserDataDir,
  makeWorkspace,
  waitForWorkspaceByPath,
  type DesktopHarness,
} from "../helpers/electron-app";

/** Sends Control+` through the main process, the path a real key press takes. */
async function pressNewTerminalShortcut(harness: DesktopHarness): Promise<void> {
  await harness.electronApp.evaluate(({ BrowserWindow }) => {
    BrowserWindow.getAllWindows()[0]?.webContents.sendInputEvent({
      type: "keyDown",
      keyCode: "`",
      modifiers: ["control"],
    });
  });
}

test("Control+` opens a new terminal in the side panel from anywhere", async () => {
  test.setTimeout(60_000);
  const userDataDir = await makeUserDataDir();
  const workspacePath = await makeWorkspace("new-terminal-shortcut");
  const harness = await launchDesktop(userDataDir, {
    initialWorkspaces: [workspacePath],
    testMode: "background",
  });

  try {
    const window = await harness.firstWindow();
    await waitForWorkspaceByPath(window, workspacePath);
    await createNamedThread(window, "New terminal shortcut thread");

    const terminalTabs = window.locator(
      '#task-workbench [role="tab"][data-testid^="workbench-tab-terminal"]',
    );
    await expect(window.getByTestId("integrated-terminal")).toHaveCount(0);

    // From the composer with the side panel closed: the panel opens with a terminal.
    await pressNewTerminalShortcut(harness);
    await expect(window.getByTestId("integrated-terminal")).toBeVisible();
    await expect(terminalTabs).toHaveCount(1);

    // From inside the terminal: the shell does not get the key, another terminal opens.
    await window.getByTestId("integrated-terminal").locator(".xterm").click();
    await pressNewTerminalShortcut(harness);
    await expect(terminalTabs).toHaveCount(2);

    // A keydown that reaches the page directly is handled the same way.
    await window.keyboard.press("Control+Backquote");
    await expect(terminalTabs).toHaveCount(3);
  } finally {
    await harness.close();
  }
});
