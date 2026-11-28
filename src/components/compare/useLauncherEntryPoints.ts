import { useEffect } from "react";
import { asCommandId, commandRegistry } from "@/lib/commands";
import { parseCompareDeepLink, pathToInputRef } from "@/lib/compare";
import { activeSessionOf, useAppStore } from "@/stores/appStore";
import { createSession, makeSessionInput } from "@/lib/views";
import { ensureAppCommandsWired } from "@/stores/commandStore";
import { useLauncherStore } from "@/stores/launcherStore";
import { useSettingsStore } from "@/stores/settingsStore";

function parseLocationCompareQuery(search: string): ReturnType<typeof parseCompareDeepLink> {
  if (!search) return null;
  const params = new URLSearchParams(search);
  const hasCompare = params.get("compare") === "1" || params.get("compare") === "true";
  const left = params.get("left");
  const right = params.get("right");
  const base = params.get("base");
  if (!hasCompare && !left && !right) return null;
  const qs = new URLSearchParams();
  if (left) qs.set("left", left);
  if (right) qs.set("right", right);
  if (base) qs.set("base", base);
  const mode = params.get("mode");
  if (mode) qs.set("mode", mode);
  const format = params.get("format");
  if (format) qs.set("format", format);
  const openIn = params.get("openIn");
  if (openIn) qs.set("openIn", openIn);
  return parseCompareDeepLink(`twincraft://compare?${qs.toString()}`);
}

function openActiveSessionFileInfo(): void {
  const active = activeSessionOf(useAppStore.getState().navigation);
  if (!active) return;
  const left = active.inputs.left?.path ?? null;
  const right = active.inputs.right?.path ?? null;
  if (!left && !right) return;
  useLauncherStore.getState().openFileInfo(left, right);
}

function registerLauncherCommands(): () => void {
  ensureAppCommandsWired();
  const disposers: Array<() => void> = [];
  const registerIfMissing = (def: Parameters<typeof commandRegistry.register>[0]) => {
    if (!commandRegistry.get(def.id)) {
      disposers.push(commandRegistry.register(def));
    }
  };

  registerIfMissing({
    id: asCommandId("compare.new"),
    titleKey: "commands.compare.new.title",
    descriptionKey: "commands.compare.new.description",
    category: "file",
    icon: "FilePlus2",
    keywords: ["new", "compare", "launcher", "dialog"],
    defaultKeybindings: { default: ["Mod+N"] },
    allowInTextInput: true,
    menu: { menuId: "file", group: "0-new", order: 1 },
    run: () => {
      if (useSettingsStore.getState().dialogOpen) return;
      useLauncherStore.getState().openCompareDialog();
    },
  });

  registerIfMissing({
    id: asCommandId("compare.files"),
    titleKey: "commands.compare.files.title",
    descriptionKey: "commands.compare.files.description",
    category: "file",
    icon: "FileText",
    keywords: ["compare", "files", "diff"],
    menu: { menuId: "file", group: "0-new", order: 2 },
    run: () => useLauncherStore.getState().openCompareDialog({ mode: "files" }),
  });

  registerIfMissing({
    id: asCommandId("compare.folders"),
    titleKey: "commands.compare.folders.title",
    descriptionKey: "commands.compare.folders.description",
    category: "file",
    icon: "FolderOpen",
    keywords: ["compare", "folders", "directories"],
    menu: { menuId: "file", group: "0-new", order: 3 },
    run: () => useLauncherStore.getState().openCompareDialog({ mode: "folders" }),
  });

  registerIfMissing({
    id: asCommandId("compare.merge"),
    titleKey: "commands.compare.merge.title",
    descriptionKey: "commands.compare.merge.description",
    category: "file",
    icon: "GitMerge",
    keywords: ["merge", "three-way", "3-way"],
    menu: { menuId: "file", group: "0-new", order: 4 },
    run: () => useLauncherStore.getState().openCompareDialog({ mode: "merge" }),
  });

  registerIfMissing({
    id: asCommandId("fileInfo.inspect"),
    titleKey: "commands.fileInfo.inspect.title",
    descriptionKey: "commands.fileInfo.inspect.description",
    category: "file",
    icon: "Info",
    keywords: ["file", "info", "metadata", "properties", "hash", "checksum"],
    defaultKeybindings: { default: ["Mod+I"] },
    enabled: (ctx) =>
      ctx.hasLeft || ctx.hasRight ? true : "Open a comparison to inspect file info",
    menu: { menuId: "file", group: "0-new", order: 5 },
    run: () => {
      if (useSettingsStore.getState().dialogOpen || useLauncherStore.getState().compareOpen) {
        return;
      }
      openActiveSessionFileInfo();
    },
  });

  registerIfMissing({
    id: asCommandId("sync.open"),
    titleKey: "commands.sync.open.title",
    descriptionKey: "commands.sync.open.description",
    category: "folder",
    icon: "RefreshCw",
    keywords: ["sync", "mirror", "update", "workspace"],
    mutates: "none",
    run: () => {
      const app = useAppStore.getState();
      const active = activeSessionOf(app.navigation);
      const inputs: Parameters<typeof createSession>[0] = {};
      if (active && (active.view === "folder" || active.view === "sync")) {
        if (active.inputs.left) inputs.left = makeSessionInput("left", active.inputs.left.path, active.inputs.left.displayName, "folder");
        if (active.inputs.right) inputs.right = makeSessionInput("right", active.inputs.right.path, active.inputs.right.displayName, "folder");
      }
      app.openTab(createSession(inputs, { view: "sync" }));
    },
  });

  registerIfMissing({
    id: asCommandId("folderMerge.open"),
    titleKey: "commands.folderMerge.open.title",
    descriptionKey: "commands.folderMerge.open.description",
    category: "folder",
    icon: "FolderGit2",
    keywords: ["folder merge", "three-way", "3-way", "merge"],
    mutates: "none",
    run: () => {
      const app = useAppStore.getState();
      const active = activeSessionOf(app.navigation);
      const inputs: Parameters<typeof createSession>[0] = {};
      if (active && (active.view === "folder" || active.view === "sync" || active.view === "folder-merge")) {
        if (active.inputs.left) inputs.left = makeSessionInput("left", active.inputs.left.path, active.inputs.left.displayName, "folder");
        if (active.inputs.base) inputs.base = makeSessionInput("base", active.inputs.base.path, active.inputs.base.displayName, "folder");
        if (active.inputs.right) inputs.right = makeSessionInput("right", active.inputs.right.path, active.inputs.right.displayName, "folder");
      }
      app.openTab(createSession(inputs, { view: "folder-merge" }));
    },
  });

  return () => {
    for (const d of disposers) d();
  };
}

/**
 * Wires global Compare Dialog and File Info entry points:
 * - Command registry & Command Palette (#31): `compare.new` (`Mod+N`), `compare.files`,
 *   `compare.folders`, `compare.merge`, `fileInfo.inspect` (`Mod+I`)
 * - Desktop menu actions (`new-comparison`, `compare-with`, `file-info`)
 * - Deep links (`twincraft://compare?...` via `twincraft:deep-link` event or `?compare=1&...`)
 */
export function useLauncherEntryPoints(): void {
  useEffect(() => {
    const unregisterCommands = registerLauncherCommands();

    const handleDeepLinkUrl = (rawUrl: string) => {
      const req = parseCompareDeepLink(rawUrl);
      if (!req) return;
      useLauncherStore.getState().openCompareDialog(req);
    };

    const initialReq = parseLocationCompareQuery(window.location.search);
    if (initialReq) {
      useLauncherStore.getState().openCompareDialog(initialReq);
    }

    const onCustomDeepLink = (ev: Event) => {
      const detail = (ev as CustomEvent<{ url?: string }>).detail;
      if (typeof detail?.url === "string") {
        handleDeepLinkUrl(detail.url);
      }
    };

    const offMenu = window.twincraftDesktop?.onMenuAction?.((action) => {
      if (action === "new-comparison") {
        useLauncherStore.getState().openCompareDialog();
      } else if (action === "compare-with") {
        const active = activeSessionOf(useAppStore.getState().navigation);
        const leftPath = active?.inputs.left?.path;
        useLauncherStore.getState().openCompareDialog(
          leftPath ? { left: pathToInputRef(leftPath) } : undefined
        );
      } else if (action === "file-info") {
        openActiveSessionFileInfo();
      }
    });

    window.addEventListener("twincraft:deep-link", onCustomDeepLink);
    return () => {
      unregisterCommands();
      offMenu?.();
      window.removeEventListener("twincraft:deep-link", onCustomDeepLink);
    };
  }, []);
}
