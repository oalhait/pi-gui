import { randomUUID } from "node:crypto";
import type { BrowserWindow, WebContents } from "electron";
import type { SessionRef } from "@pi-gui/session-driver";
import type {
  AgentToolResult,
  ExtensionContext,
  ExtensionFactory,
  ToolDefinition,
} from "@earendil-works/pi-coding-agent";
import { desktopIpc } from "../../contracts/ipc";
import {
  decodeWorkbenchAgentCommand,
  decodeWorkbenchAgentResponse,
  type WorkbenchAgentCommand,
  type WorkbenchAgentState,
  type WorkbenchCaptureTarget,
} from "../../contracts/workbench-agent";
import type { WorkbenchCaptureResult, WorkbenchCapturer } from "./workbench-capture";
import type { BackgroundWorkbench } from "./workbench-background";
import type { WindowOwner } from "../windows/window-owner";
import type { MainFrameHandler } from "../ipc/main-frame-ipc";

export interface WorkbenchAgentResult {
  readonly state: WorkbenchAgentState;
  readonly capture?: WorkbenchCaptureResult;
}
interface Pending {
  readonly window: BrowserWindow;
  readonly target: SessionRef;
  readonly resolve: (reply: {
    state: WorkbenchAgentState;
    capture?: WorkbenchCaptureTarget;
  }) => void;
  readonly reject: (error: Error) => void;
}
const rendering = new WeakMap<WebContents, number>();
/**
 * Keeps a window's page painting while a capture of it is in progress. A throttled window in the
 * background or behind others produces no frames, so a capture would show the last frame it drew,
 * such as a previously selected tab, or wait for one forever. Returns the release.
 */
function keepRendering(contents: WebContents): () => void {
  const count = rendering.get(contents) ?? 0;
  if (count === 0 && !contents.getBackgroundThrottling()) return () => {};
  rendering.set(contents, count + 1);
  // Also shows a page Chromium had hidden, so the renderer paints and its frames fire.
  if (count === 0) contents.setBackgroundThrottling(false);
  return () => {
    const remaining = (rendering.get(contents) ?? 1) - 1;
    if (remaining > 0) {
      rendering.set(contents, remaining);
      return;
    }
    rendering.delete(contents);
    if (!contents.isDestroyed()) contents.setBackgroundThrottling(true);
  };
}

export interface WorkbenchAgentOptions {
  /**
   * Resolves an agent's file path against the session's working directory and checks it can be
   * shown (see viewable-files.ts). Returns the tab path: workspace-relative or absolute.
   */
  readonly resolveFile?: (target: SessionRef, cwd: string, filePath: string) => Promise<string>;
  /** Runs commands for a chat no window is showing, on its saved layout. */
  readonly background?: BackgroundWorkbench;
}

export class WorkbenchAgentOwner {
  private readonly pending = new Map<string, Pending>();
  constructor(
    private readonly windows: () => WindowOwner,
    private readonly capturer?: WorkbenchCapturer,
    private readonly options: WorkbenchAgentOptions = {},
  ) {}
  private matches(window: BrowserWindow, target: SessionRef): boolean {
    if (window.isDestroyed() || window.webContents.isDestroyed()) return false;
    const view = this.windows().viewForWindow(window);
    return (
      view.activeView === "threads" &&
      view.selectedWorkspaceId === target.workspaceId &&
      view.selectedSessionId === target.sessionId
    );
  }
  /**
   * Runs a command on the requesting chat's pane: live in the window showing it, or on its saved
   * layout when no window shows it. Never on another chat's pane.
   */
  async execute(
    target: SessionRef,
    command: WorkbenchAgentCommand,
    signal?: AbortSignal,
    cwd?: string,
  ): Promise<WorkbenchAgentResult> {
    if (
      command.action === "open" &&
      command.tool === "files" &&
      command.path &&
      cwd &&
      this.options.resolveFile
    )
      command = { ...command, path: await this.options.resolveFile(target, cwd, command.path) };
    if (signal?.aborted) throw new Error("Workbench action cancelled.");
    const window = this.windows()
      .allWindows()
      .find((candidate) => this.matches(candidate, target));
    if (!window) {
      if (!this.options.background)
        throw new Error(
          "Open this chat in pi-gui before changing its side pane. Another chat's pane was not changed.",
        );
      return this.options.background.execute(target, command);
    }
    const release = command.action === "capture" ? keepRendering(window.webContents) : () => {};
    try {
      return await this.run(window, target, command, signal);
    } finally {
      release();
    }
  }
  private async run(
    window: BrowserWindow,
    target: SessionRef,
    command: WorkbenchAgentCommand,
    signal?: AbortSignal,
  ): Promise<WorkbenchAgentResult> {
    const id = randomUUID();
    let cancel = () => {};
    let timer: ReturnType<typeof setTimeout> | undefined;
    let reply: { state: WorkbenchAgentState; capture?: WorkbenchCaptureTarget };
    try {
      reply = await new Promise((resolve, reject) => {
        this.pending.set(id, { window, target, resolve, reject });
        cancel = () => reject(new Error("Workbench action cancelled."));
        signal?.addEventListener("abort", cancel, { once: true });
        timer = setTimeout(
          () =>
            reject(
              new Error(
                "The side pane did not acknowledge the action. Inspect it before retrying.",
              ),
            ),
          20_000,
        );
        window.webContents.send(desktopIpc.workbenchAgentRequest, {
          id,
          target,
          command,
          expiresAt: Date.now() + 20_000,
        });
      });
    } finally {
      if (timer) clearTimeout(timer);
      signal?.removeEventListener("abort", cancel);
      this.pending.delete(id);
      if (!window.isDestroyed() && !window.webContents.isDestroyed())
        window.webContents.send(desktopIpc.workbenchAgentCancel, id);
    }
    if (command.action !== "capture" && command.action !== "read") return { state: reply.state };
    if (!reply.capture || !this.capturer) throw new Error("Side pane capture is unavailable.");
    if (signal?.aborted) throw new Error("Workbench action cancelled.");
    if (!this.matches(window, target))
      throw new Error("The selected chat changed before the side pane was read.");
    return {
      state: reply.state,
      capture: await this.capturer(window, target, reply.capture, command),
    };
  }
  register(handle: MainFrameHandler): void {
    handle(desktopIpc.workbenchAgentResponse, decodeWorkbenchAgentResponse, (input, request) => {
      const pending = this.pending.get(input.id);
      if (!pending || pending.window !== request.window) return;
      if (!this.matches(request.window, pending.target))
        pending.reject(
          new Error("The selected chat changed before the workbench action finished."),
        );
      else if (input.error)
        pending.reject(
          new Error(
            String(input.error)
              // The renderer relays main's own errors; the IPC wrapper adds nothing for a model.
              .replace(/^Error invoking remote method '[^']+': (?:Error: )?/, "")
              .slice(0, 2000),
          ),
        );
      else if (input.state && Array.isArray(input.state.tabs) && input.state.tabs.length <= 100)
        pending.resolve({
          state: input.state,
          ...(input.capture ? { capture: input.capture } : {}),
        });
      else pending.reject(new Error("Invalid workbench state response."));
    });
  }
}

export function createWorkbenchAgentTool(
  run: (
    ctx: ExtensionContext,
    command: WorkbenchAgentCommand,
    signal?: AbortSignal,
  ) => Promise<WorkbenchAgentResult>,
): ToolDefinition<any, unknown> {
  return {
    name: "workbench",
    label: "Manage side pane",
    // Always declared to the model from session start; never left for tool_search to load.
    exposure: "direct",
    // Runs after the other tool calls of the same reply, so a file written by a parallel bash or
    // write call exists before open reads it.
    executionMode: "sequential",
    description:
      "Control and see this chat's pi-gui side pane (sidebar, browser view) directly: list tabs; show/hide the pane; open Browser, Files, Review, Terminal or extension tabs; open any readable file in its own tab, by relative or absolute path; select/close exact tab IDs; navigate/back/forward/reload/stop browser pages; capture a screenshot of the browser page or side pane tab the user is looking at; read a browser page's text, headings, links and form fields. Works whether or not this chat is on screen. No macOS desktop permissions are needed.",
    promptSnippet:
      "workbench: see (capture) and control pi-gui's side pane: the built-in browser view, Files, Review, Terminal and extension tabs.",
    promptGuidelines: [
      'When the user refers to what is in the browser, browser view, preview, side pane or sidebar ("what\'s in my browser", "look at this page"), call workbench action=capture. It returns a screenshot of just that page with its url and title. Do not take full-window or desktop screenshots, or use OS/desktop automation, to see pi-gui\'s side pane.',
      "Use workbench action=read for a browser page's exact text, links or form fields (long pages, copying text, finding a URL); add format=html only when the markup itself matters. Use capture when layout or visuals matter.",
      "Use workbench action=open tool=browser url=... when asked to show a page or preview in pi-gui. Do not ask the user to paste a URL or use OS automation for the side pane.",
      "Use list to obtain exact tab_id values before selecting, closing, navigating, capturing or reading a tab other than the selected one. capture and read are read-only: it never changes tabs or visibility. Each tab is one thing: one browser page, one file (tab_id file:<path>) or one terminal (terminal:<id>). Browser opens create a new top-level page; navigate changes an existing browser page. open tool=files path=... opens or focuses that file's tab; open tool=terminal focuses the most recent terminal (starting one if none) and new=true always starts another.",
      "open tool=files path=... accepts a path relative to this session's working directory, an absolute path or ~/...; files outside the project open read-only. Sensitive locations (~/.ssh, ~/.aws, keychains, browser profiles, .env files outside the project and similar) are always refused; do not copy such files elsewhere to get around it.",
      "Only this chat's pane is ever changed. When this chat is not on screen (a background or child thread), list/open/select/close/show/hide apply to its saved pane and the user sees them on opening the chat; browser tabs can still be read and captured. Capturing a Files, Review, Terminal or extension tab needs the chat on screen: use read for browser pages, or the read tool for a file's contents.",
    ],
    parameters: {
      type: "object",
      properties: {
        action: {
          type: "string",
          enum: [
            "list",
            "capture",
            "read",
            "open",
            "select",
            "close",
            "show",
            "hide",
            "navigate",
            "back",
            "forward",
            "reload",
            "stop",
          ],
        },
        tool: { type: "string", enum: ["browser", "files", "review", "terminal", "extension"] },
        tab_id: {
          type: "string",
          description:
            "Exact top-level tab ID returned by list. capture and read default to the selected tab.",
        },
        url: { type: "string", description: "HTTP/HTTPS URL or localhost address." },
        path: {
          type: "string",
          description:
            "open tool=files only: file to open in its own tab; relative to this session's working directory, absolute, or ~/...",
        },
        new: {
          type: "boolean",
          description: "open tool=terminal only: start another terminal tab.",
        },
        extension_id: { type: "string" },
        view_id: { type: "string" },
        format: {
          type: "string",
          enum: ["text", "html"],
          description: "read only: html also returns the page's raw HTML, capped.",
        },
      },
      required: ["action"],
      additionalProperties: false,
    },
    async execute(_id, params, signal, _update, ctx): Promise<AgentToolResult<unknown>> {
      try {
        const result = await run(ctx, decodeWorkbenchAgentCommand(params), signal);
        if (result.capture) {
          const { summary, image } = result.capture;
          return {
            content: [
              { type: "text", text: JSON.stringify(summary) },
              ...(image
                ? [{ type: "image" as const, data: image.data, mimeType: image.mimeType }]
                : []),
            ],
            // Details are kept in the transcript; they never include image bytes.
            details: summary,
          };
        }
        return {
          content: [{ type: "text", text: JSON.stringify(result.state) }],
          details: result.state,
        };
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        return {
          content: [{ type: "text", text: message }],
          details: { error: message },
          isError: true,
        };
      }
    },
  };
}
export function createWorkbenchAgentExtension(
  run: Parameters<typeof createWorkbenchAgentTool>[0],
): ExtensionFactory {
  return (pi) => {
    pi.registerTool(createWorkbenchAgentTool(run));
  };
}
