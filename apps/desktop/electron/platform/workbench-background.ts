import type { SessionRef } from "@pi-gui/session-driver";
import type { BrowserAction } from "../../contracts/browser";
import { toolRefId, type TaskWorkbenchTemplate, type ToolRef } from "../../contracts/workbench";
import {
  applyWorkbenchActions,
  initialWorkbenchView,
  type WorkbenchAction,
} from "../../contracts/workbench-layout";
import type { WorkbenchAgentCommand, WorkbenchAgentState } from "../../contracts/workbench-agent";
import type { BrowserOwner } from "./browser-owner";
import type { WorkbenchCaptureResult, WorkbenchCapturer } from "./workbench-capture";

export interface BackgroundWorkbenchHost {
  /** Reads and saves the chat's layout in the template queue, then tells windows it changed. */
  readonly update: (
    target: SessionRef,
    change: (template: TaskWorkbenchTemplate | null) => Promise<TaskWorkbenchTemplate | null>,
  ) => Promise<TaskWorkbenchTemplate | null>;
  readonly browser: () => Pick<BrowserOwner, "backgroundPages" | "backgroundAction">;
  readonly extensionViews: (
    target: SessionRef,
  ) => readonly { readonly extensionId: string; readonly id: string; readonly state: string }[];
  readonly capturer?: WorkbenchCapturer;
}

const LABELS = { files: "Files", changes: "Review", terminal: "Terminal", browser: "Browser" };

/** Why a command needs the chat on screen, with what to do instead. */
const NOT_ON_SCREEN =
  "This chat is not on screen, so its side pane can't be captured as pixels. Use read for a browser tab, or read an open file with your read tool. Ask the user to open this chat if you need a screenshot of it.";

/**
 * Runs workbench commands for a chat no window is showing, on its saved layout. The user sees the
 * result when they open the chat; no visible pane changes. Browser pages live per window, so
 * page actions apply to the chat's loaded pages in a window showing another chat.
 */
export class BackgroundWorkbench {
  constructor(private readonly host: BackgroundWorkbenchHost) {}

  async execute(
    target: SessionRef,
    command: WorkbenchAgentCommand,
  ): Promise<{ state: WorkbenchAgentState; capture?: WorkbenchCaptureResult }> {
    let capture: WorkbenchCaptureResult | undefined;
    const template = await this.host.update(target, async (saved) => {
      const view = saved ?? initialWorkbenchView(target.workspaceId);
      const apply = (...actions: WorkbenchAction[]) => {
        const result = applyWorkbenchActions(view, actions);
        if (result.error) throw new Error(result.error);
        return result.view === view ? saved : result.view;
      };
      switch (command.action) {
        case "list":
          return saved;
        case "show":
        case "hide":
          return apply({
            type: "set-visibility",
            visibility: command.action === "show" ? "visible" : "hidden",
          });
        case "open":
          return this.open(target, command, apply);
        case "select":
        case "close": {
          const id = command.tab_id!;
          if (id.startsWith("browser:")) {
            this.browserAction(target, {
              kind: command.action === "select" ? "select-tab" : "close-tab",
              tabId: id.slice("browser:".length),
            });
            return command.action === "select"
              ? apply({ type: "open-tool", tool: { kind: "browser" } })
              : saved;
          }
          if (id.startsWith("terminal:"))
            throw new Error(
              "Terminal tabs can only be selected or closed while this chat is on screen.",
            );
          if (!view.tools.some((tool) => toolRefId(tool) === id))
            throw new Error("Unknown tab_id. Use list to inspect this chat's current tabs.");
          return apply(
            command.action === "select"
              ? { type: "activate-tool", toolId: id }
              : { type: "close-tool", toolId: id },
          );
        }
        case "capture":
        case "read": {
          const id = command.tab_id ?? this.selectedTabId(target, view);
          if (!id) throw new Error("No side pane tab is selected. Use list to choose a tab_id.");
          const pages = this.host.browser().backgroundPages(target);
          const page = id.startsWith("browser:")
            ? pages?.tabs.find((tab) => `browser:${tab.id}` === id)
            : undefined;
          if (!page || !pages) {
            if (id.startsWith("browser"))
              throw new Error(
                "This browser page is not loaded in this app session. Ask the user to open this chat, or use list for loaded tab IDs.",
              );
            if (command.action === "read")
              throw new Error(
                "read works on browser tabs only. To see a file tab's contents, read the file with your read tool.",
              );
            throw new Error(NOT_ON_SCREEN);
          }
          if (!this.host.capturer) throw new Error("Side pane capture is unavailable.");
          capture = await this.host.capturer(
            pages.window,
            target,
            { kind: "browser", tabId: id, pageId: page.id, selected: false },
            command,
          );
          return saved;
        }
        default: {
          const id = command.tab_id ?? this.selectedTabId(target, view) ?? "";
          if (!id.startsWith("browser:"))
            throw new Error("Select a browser tab first, or pass its tab_id from list.");
          this.browserAction(target, {
            kind: command.action as BrowserAction["kind"],
            tabId: id.slice("browser:".length),
            url: command.url,
          });
          return apply({ type: "open-tool", tool: { kind: "browser" } });
        }
      }
    });
    const state = this.state(target, template ?? initialWorkbenchView(target.workspaceId));
    return capture ? { state, capture } : { state };
  }

  private async open(
    target: SessionRef,
    command: WorkbenchAgentCommand,
    apply: (...actions: WorkbenchAction[]) => TaskWorkbenchTemplate | null,
  ): Promise<TaskWorkbenchTemplate | null> {
    switch (command.tool) {
      case "files":
        // The path was resolved and checked in main before this runs.
        return command.path
          ? apply({
              type: "open-file",
              file: { workspaceId: target.workspaceId, path: command.path },
            })
          : apply({ type: "open-tool", tool: { kind: "files" } });
      case "review":
        return apply({ type: "open-tool", tool: { kind: "changes" } });
      case "terminal":
        // Terminals belong to a window; the chat's first one starts when the user opens it.
        return apply({ type: "open-tool", tool: { kind: "terminal" } });
      case "extension": {
        const ready = this.host
          .extensionViews(target)
          .some(
            (view) =>
              view.extensionId === command.extension_id &&
              view.id === command.view_id &&
              view.state === "ready",
          );
        if (!ready) throw new Error("This extension view is unavailable in this chat.");
        return apply({
          type: "open-tool",
          tool: { kind: "extension", extensionId: command.extension_id!, viewId: command.view_id! },
        });
      }
      case "browser":
        this.browserAction(target, { kind: "new-tab", url: command.url });
        return apply({ type: "open-tool", tool: { kind: "browser" } });
      default:
        throw new Error("open requires a tool.");
    }
  }

  private browserAction(target: SessionRef, action: Omit<BrowserAction, "mountId">) {
    return this.host.browser().backgroundAction(target, action);
  }

  private selectedTabId(target: SessionRef, view: TaskWorkbenchTemplate): string | undefined {
    if (view.selection.kind !== "tool") return undefined;
    if (view.selection.toolId !== "browser") return view.selection.toolId;
    const pages = this.host.browser().backgroundPages(target);
    return pages?.activeTabId ? `browser:${pages.activeTabId}` : "browser";
  }

  private state(target: SessionRef, view: TaskWorkbenchTemplate): WorkbenchAgentState {
    const pages = this.host.browser().backgroundPages(target);
    const tabs = view.tools.flatMap((tool: ToolRef) => {
      if (tool.kind === "browser" && pages?.tabs.length)
        return pages.tabs.map((page) => ({
          id: `browser:${page.id}`,
          title: page.title.slice(0, 200) || "New tab",
          url: page.url,
        }));
      const title =
        tool.kind === "file"
          ? tool.path
          : tool.kind === "extension"
            ? tool.viewId
            : LABELS[tool.kind];
      return [{ id: toolRefId(tool), title: title.slice(0, 200) }];
    });
    const selected = this.selectedTabId(target, view) ?? null;
    return {
      visible: view.visibility === "visible",
      selectedTabId: selected && tabs.some((tab) => tab.id === selected) ? selected : null,
      tabs,
      note: "This chat is not on screen. These are its saved tabs; changes appear when the user opens the chat.",
    };
  }
}
