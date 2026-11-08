import { toolRefId, type TaskWorkbenchTemplate, type ToolRef } from "../../../contracts/workbench";
import type { TerminalPanelSnapshot } from "../../../contracts/ipc";
export {
  activeWorkbenchTool,
  applyWorkbenchActions,
  initialWorkbenchView,
  openFilePaths,
  reduceWorkbench,
  restoreWorkbenchView,
  type WorkbenchAction,
  type WorkspaceFileReference,
} from "../../../contracts/workbench-layout";

/** Replaces a saved terminal slot with one tab per live terminal of this chat. */
export function projectTerminalWorkbench(
  view: TaskWorkbenchTemplate,
  terminals: Pick<TerminalPanelSnapshot, "activeSessionId" | "sessions"> | undefined,
): TaskWorkbenchTemplate {
  if (!terminals?.sessions.length) return view;
  return {
    ...view,
    tools: view.tools.flatMap((tool): ToolRef[] =>
      tool.kind === "terminal"
        ? terminals.sessions.map((session) => ({ kind: "terminal", sessionId: session.id }))
        : [tool],
    ),
    selection:
      view.selection.kind === "tool" &&
      view.selection.toolId === "terminal" &&
      terminals.activeSessionId
        ? { kind: "tool", toolId: `terminal:${terminals.activeSessionId}` }
        : view.selection,
  };
}

export function projectBrowserWorkbench(
  view: TaskWorkbenchTemplate,
  browser: import("../../../contracts/browser").BrowserPanelState | undefined,
): TaskWorkbenchTemplate {
  return {
    ...view,
    tools: view.tools.flatMap((tool): ToolRef[] =>
      tool.kind === "browser" && browser?.tabs.length
        ? browser.tabs.map((tab) => ({ kind: "browser", pageId: tab.id }))
        : [tool],
    ),
    selection:
      view.selection.kind === "tool" && view.selection.toolId === "browser" && browser?.activeTabId
        ? { kind: "tool", toolId: `browser:${browser.activeTabId}` }
        : view.selection,
  };
}

export function workbenchCloseNeighbor(
  view: TaskWorkbenchTemplate,
  toolId: string,
): string | undefined {
  if (view.selection.kind !== "tool") return undefined;
  if (view.selection.toolId !== toolId) return view.selection.toolId;
  const index = view.tools.findIndex((tool) => toolRefId(tool) === toolId);
  const tools = view.tools.filter((tool) => toolRefId(tool) !== toolId);
  const neighbor = tools[Math.min(index, tools.length - 1)];
  return neighbor ? toolRefId(neighbor) : undefined;
}
