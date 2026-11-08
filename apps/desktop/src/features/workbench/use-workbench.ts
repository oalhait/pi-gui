import { useWorkbenchAgent } from "./use-workbench-agent";
import { useBrowserWorkbench } from "./use-browser-workbench";
import { useTerminalWorkbench } from "./use-terminal-workbench";
import { useCallback, useEffect, useRef, useState, type SetStateAction } from "react";
import type { SessionRef } from "@pi-gui/session-driver/types";
import type { PiDesktopApi } from "../../../contracts/ipc";
import type { TaskWorkbenchTemplate, ToolRef } from "../../../contracts/workbench";
import {
  activeWorkbenchTool,
  applyWorkbenchActions,
  initialWorkbenchView,
  openFilePaths,
  restoreWorkbenchView,
  type WorkbenchAction,
  type WorkspaceFileReference,
} from "./workbench-state";

interface WorkbenchEntry {
  view: TaskWorkbenchTemplate;
  readonly initialView: TaskWorkbenchTemplate;
  restore: "loading" | "ready" | "failed";
  pendingActions: WorkbenchAction[];
  latestSave: number;
  error: string;
  /** The file tab shown most recently; this window only, so the tree can reveal it. */
  lastFile: string | null;
  /** Bumped when a file is opened, so an already open tab re-reads its file. */
  fileRefresh: number;
}

interface UseWorkbenchOptions {
  readonly api: PiDesktopApi | undefined;
  readonly target: SessionRef | null;
}

let saveSequence = 0;
const SAVE_ERROR = "Couldn't save tool tabs. They are kept in this window.";

function targetKey(target: SessionRef): string {
  return JSON.stringify([target.workspaceId, target.sessionId]);
}

/** Each window owns this map. Host templates are read once, never subscribed to as live state. */
function useWorkbenchLayout({ api, target }: UseWorkbenchOptions) {
  const entries = useRef(new Map<string, WorkbenchEntry>());
  const pendingRestores = useRef(new Set<string>());
  /** Restores that may have read a layout main changed meanwhile; re-read once they finish. */
  const staleRestores = useRef(new Set<string>());
  const mounted = useRef(true);
  const [, setRevision] = useState(0);
  const current = useRef({ api, target });
  current.current = { api, target };

  const publish = useCallback(() => {
    if (mounted.current) setRevision((revision) => revision + 1);
  }, []);

  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);

  const ensureEntry = useCallback((ref: SessionRef): WorkbenchEntry => {
    const key = targetKey(ref);
    const existing = entries.current.get(key);
    if (existing) return existing;
    const initialView = initialWorkbenchView(ref.workspaceId);
    const entry: WorkbenchEntry = {
      view: initialView,
      initialView,
      restore: "loading",
      pendingActions: [],
      latestSave: 0,
      error: "",
      lastFile: null,
      fileRefresh: 0,
    };
    entries.current.set(key, entry);
    return entry;
  }, []);

  const persist = useCallback(
    (ref: SessionRef, entry: WorkbenchEntry) => {
      const desktopApi = current.current.api;
      if (!desktopApi) return;
      const sequence = ++saveSequence;
      const template = entry.view;
      entry.latestSave = sequence;
      // Capture the target and value now. A task switch cannot redirect a delayed save.
      // Main serializes disk writes. Dispatch immediately so a slow write cannot delay this
      // window's next gesture until after a newer gesture made in another window.
      void desktopApi.saveTaskWorkbenchTemplate({ target: ref, template, sequence }).then(
        () => {
          if (entry.latestSave === sequence && entry.error === SAVE_ERROR) {
            entry.error = "";
            publish();
          }
        },
        () => {
          if (entry.latestSave === sequence) {
            entry.error = SAVE_ERROR;
            publish();
          }
        },
      );
    },
    [publish],
  );

  const reloadRef = useRef<(ref: SessionRef) => void>(() => {});
  const restore = useCallback(
    (ref: SessionRef) => {
      const desktopApi = current.current.api;
      if (!desktopApi) return;
      const key = targetKey(ref);
      const entry = ensureEntry(ref);
      if (entry.restore === "ready" || pendingRestores.current.has(key)) return;
      pendingRestores.current.add(key);
      entry.restore = "loading";
      entry.error = "";
      publish();
      void desktopApi.getTaskWorkbenchTemplate(ref).then(
        (saved) => {
          const hasPendingActions = entry.pendingActions.length > 0;
          const restored = restoreWorkbenchView(entry.initialView, saved, entry.pendingActions);
          entry.view = restored.view;
          entry.error = restored.error;
          entry.pendingActions = [];
          entry.restore = "ready";
          pendingRestores.current.delete(key);
          if (staleRestores.current.delete(key)) reloadRef.current(ref);
          // Restoring alone never writes. Only explicit actions waiting for this read may save.
          if (hasPendingActions) persist(ref, entry);
          publish();
        },
        () => {
          entry.restore = "failed";
          entry.error = "Couldn't restore saved tool tabs. Your current tabs are still available.";
          pendingRestores.current.delete(key);
          publish();
        },
      );
    },
    [ensureEntry, persist, publish],
  );

  const workspaceId = target?.workspaceId;
  const sessionId = target?.sessionId;
  useEffect(() => {
    if (workspaceId && sessionId) restore({ workspaceId, sessionId });
  }, [api, restore, sessionId, workspaceId]);

  const apply = useCallback(
    (ref: SessionRef, actions: readonly WorkbenchAction[]) => {
      const entry = ensureEntry(ref);
      const result = applyWorkbenchActions(entry.view, actions);
      const next = result.view;
      if (result.error) {
        entry.error = result.error;
        publish();
      }
      if (next === entry.view && entry.restore === "ready") return;
      entry.view = next;
      const selected = activeWorkbenchTool(next);
      if (selected?.kind === "file") entry.lastFile = selected.path;
      if (entry.restore !== "ready") {
        entry.pendingActions.push(...actions);
        publish();
        return;
      }
      entry.error = result.error;
      publish();
      persist(ref, entry);
    },
    [ensureEntry, persist, publish],
  );

  const dispatch = useCallback(
    (action: WorkbenchAction) => {
      const ref = current.current.target;
      if (ref) apply(ref, [action]);
    },
    [apply],
  );
  const openTool = useCallback(
    (tool: ToolRef) => dispatch({ type: "open-tool", tool }),
    [dispatch],
  );
  const activateTool = useCallback(
    (toolId: string) => dispatch({ type: "activate-tool", toolId }),
    [dispatch],
  );
  const closeTool = useCallback(
    (toolId: string) => dispatch({ type: "close-tool", toolId }),
    [dispatch],
  );
  const setVisibility = useCallback(
    (visibility: "visible" | "hidden") => dispatch({ type: "set-visibility", visibility }),
    [dispatch],
  );
  const toggleVisibility = useCallback(() => {
    const ref = current.current.target;
    if (!ref) return;
    const entry = ensureEntry(ref);
    dispatch({
      type: "set-visibility",
      visibility: entry.view.visibility === "visible" ? "hidden" : "visible",
    });
  }, [dispatch, ensureEntry]);

  /** Opens a file listed in this layout's checkout, such as a click in the file tree. */
  const openFileTab = useCallback(
    (path: string) => {
      const ref = current.current.target;
      if (!ref) return;
      const entry = ensureEntry(ref);
      entry.fileRefresh += 1;
      apply(ref, [
        { type: "open-file", file: { workspaceId: entry.view.files.workspaceId, path } },
      ]);
      publish();
    },
    [apply, ensureEntry, publish],
  );

  /** Shows another file of this checkout in an open file's tab, such as the next image. */
  const replaceFileTab = useCallback(
    (from: string, to: string) => {
      const ref = current.current.target;
      if (ref) apply(ref, [{ type: "replace-file", from, to }]);
    },
    [apply],
  );

  const setChanges = useCallback(
    (update: SetStateAction<TaskWorkbenchTemplate["changes"]>) => {
      const ref = current.current.target;
      if (!ref) return;
      const changes = ensureEntry(ref).view.changes;
      const next = typeof update === "function" ? update(changes) : update;
      if (
        next.workspaceId === changes.workspaceId &&
        next.selectedPath === changes.selectedPath &&
        JSON.stringify(next.scope) === JSON.stringify(changes.scope)
      )
        return;
      apply(ref, [{ type: "set-changes", changes: next }]);
    },
    [apply, ensureEntry],
  );

  /**
   * Opens a file by workspace-relative or absolute path. Main checks it and names the tab path:
   * relative inside the workspace, absolute (read-only) outside. Returns that path once opened.
   */
  const openFile = useCallback(
    async (file: WorkspaceFileReference, beforeApply?: () => void): Promise<string | undefined> => {
      const { target: ref, api: desktopApi } = current.current;
      if (!ref || !desktopApi) return undefined;
      // Host validation must succeed before a transcript link changes any tab state.
      const preview = await desktopApi.readWorkspaceFile(file.workspaceId, file.path);
      beforeApply?.();
      // The link belongs to the task shown when it was opened; a task switch during the read cancels it.
      const latest = current.current.target;
      if (!latest || targetKey(latest) !== targetKey(ref)) return undefined;
      ensureEntry(ref).fileRefresh += 1;
      apply(ref, [{ type: "open-file", file: { ...file, path: preview.path } }]);
      publish();
      return preview.path;
    },
    [apply, ensureEntry, publish],
  );

  /**
   * A file the user asked for (palette, transcript or Markdown link). A refusal, such as a
   * sensitive location outside the project, shows in the side pane instead of failing silently.
   */
  const openFileForUser = useCallback(
    (file: WorkspaceFileReference): void => {
      const ref = current.current.target;
      void openFile(file).catch((error: unknown) => {
        const latest = current.current.target;
        if (!ref || !latest || targetKey(latest) !== targetKey(ref)) return;
        const entry = ensureEntry(ref);
        apply(ref, [{ type: "set-visibility", visibility: "visible" }]);
        entry.error = (error instanceof Error ? error.message : String(error)).replace(
          /^Error invoking remote method '[^']+': (?:Error: )?/,
          "",
        );
        publish();
      });
    },
    [apply, ensureEntry, openFile, publish],
  );

  // Main changed a chat's saved layout for an agent while no window showed that chat. Re-read it,
  // unless this window changed the layout since (its own save then came later and wins).
  const reload = useCallback(
    (ref: SessionRef) => {
      const desktopApi = current.current.api;
      const entry = entries.current.get(targetKey(ref));
      if (!desktopApi || !entry) return;
      if (entry.restore !== "ready") {
        // A restore in flight may have read the layout before the change.
        staleRestores.current.add(targetKey(ref));
        return;
      }
      const save = entry.latestSave;
      void desktopApi.getTaskWorkbenchTemplate(ref).then(
        (saved) => {
          if (!saved || entry.latestSave !== save || entry.restore !== "ready") return;
          entry.view = saved;
          publish();
        },
        (error: unknown) => console.error("[renderer] reloading the side pane failed", error),
      );
    },
    [publish],
  );
  reloadRef.current = reload;
  useEffect(() => {
    if (!api) return undefined;
    return api.onWorkbenchTemplateChanged((ref) => reload(ref));
  }, [api, reload]);

  const retryRestore = useCallback(() => {
    const ref = current.current.target;
    if (ref) restore(ref);
  }, [restore]);

  const entry = target ? entries.current.get(targetKey(target)) : undefined;
  const view = entry?.view ?? initialWorkbenchView(target?.workspaceId ?? "");
  const files = openFilePaths(view);
  const filesWorkspaceId = view.files.workspaceId;
  const watchedFiles = files.join("\0");
  // Main watches only the files open as tabs here, so each tab follows its file on disk.
  useEffect(() => {
    if (!api || !filesWorkspaceId) return;
    api
      .watchWorkspaceFiles(filesWorkspaceId, watchedFiles ? watchedFiles.split("\0") : [])
      .catch((error: unknown) => console.error("[renderer] watchWorkspaceFiles failed", error));
  }, [api, filesWorkspaceId, watchedFiles]);
  return {
    view,
    /** Paths of the open file tabs, in tab order. */
    openFiles: files,
    lastOpenedFile:
      entry?.lastFile && files.includes(entry.lastFile) ? entry.lastFile : (files.at(-1) ?? null),
    /** Changes each time a file is opened, including one whose tab is already open. */
    fileRefresh: entry?.fileRefresh ?? 0,
    activeTool: activeWorkbenchTool(view),
    ready: entry?.restore === "ready",
    error: entry?.error ?? "",
    openTool,
    activateTool,
    closeTool,
    setVisibility,
    toggleVisibility,
    openFileTab,
    replaceFileTab,
    setChanges,
    openFile,
    openFileForUser,
    retryRestore,
  };
}

export type WorkbenchLayout = ReturnType<typeof useWorkbenchLayout>;
export function useWorkbench(options: UseWorkbenchOptions) {
  const layout = useWorkbenchLayout(options);
  const browser = useBrowserWorkbench(options.api, options.target, layout);
  const workbench = useTerminalWorkbench(options.api, options.target, browser);
  useWorkbenchAgent(options.api, options.target, workbench);
  return workbench;
}
