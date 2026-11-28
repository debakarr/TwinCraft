import { useCallback, useEffect, useState } from "react";
import { FilePlus2 } from "lucide-react";
import { activityStore } from "@/lib/feedback";
import { desktopFsProvider } from "@/lib/fs";
import { storeFile } from "@/lib/fileStore";
import { useT } from "@/lib/i18n";
import { topicForView } from "@/lib/help";
import { useHelpStore } from "@/stores/helpStore";
import { toLaunchRequest, routeLaunch, type LaunchDeps, type LaunchPayload } from "@/lib/launch";
import { useAppStore } from "@/stores/appStore";
import { useLauncherStore } from "@/stores/launcherStore";
import { useSettingsStore } from "@/stores/settingsStore";

const MAX_DROP_ITEMS = 4;

function report(detail: string): void {
  activityStore.push({
    severity: "warning",
    category: "session",
    titleKey: "feedback.launch.error.title",
    messageKey: "feedback.launch.error.message",
    values: { detail },
    dedupeKey: `launch:${detail}`,
    toast: true,
  });
}

function deps(): LaunchDeps {
  const app = useAppStore.getState();
  return {
    openTab: (descriptor) => void app.openTab(descriptor),
    openCompareDialog: (prefill) => useLauncherStore.getState().openCompareDialog(prefill),
    openSavedSession: (id) => app.openSavedSession(id),
    openHelp: (topicId, view) =>
      useHelpStore.getState().openHelp(topicId ?? (view ? topicForView(view).id : null)),
    report,
  };
}

function handlePayload(payload: LaunchPayload): void {
  routeLaunch(toLaunchRequest(payload, (pick) => desktopFsProvider.registerPick(pick)), deps());
}

/** True for drags that carry OS files (not in-app drags such as tabs or folder rows). */
function hasFiles(e: DragEvent): boolean {
  return Array.from(e.dataTransfer?.types ?? []).includes("Files");
}

/**
 * Receives OS launch requests (argv, Finder open, `twincraft://`, second
 * instance) and file drops (#28). Renders a drop overlay while files are dragged
 * over the window.
 */
export function LaunchHost() {
  const tr = useT();
  const [dragging, setDragging] = useState(false);

  useEffect(() => {
    const launch = window.twincraftDesktop?.launch;
    if (!launch) return;
    void launch.drain().then((pending) => pending.forEach(handlePayload));
    return launch.onRequest(handlePayload);
  }, []);

  const onDrop = useCallback(
    async (files: File[], hasFolder: boolean) => {
      const launch = window.twincraftDesktop?.launch;
      if (files.length === 0) return;
      if (files.length > MAX_DROP_ITEMS) {
        report(tr("launch.drop.tooMany"));
        return;
      }
      if (launch) {
        const payload = await launch.resolveDrop(files);
        if (payload) handlePayload(payload);
        else report(tr("launch.drop.unreadable"));
        return;
      }
      // Browser: dropped File objects only; folders need the directory picker.
      if (hasFolder) {
        report(tr("launch.drop.browserFolders"));
        return;
      }
      const inputs = files.map((f) => ({ path: storeFile(f), name: f.name, kind: "file" as const }));
      const kind = inputs.length === 1 ? "open" : inputs.length === 2 ? "compare" : "merge";
      routeLaunch(
        { kind, source: "drop", inputs, readOnly: false, errors: [] },
        deps()
      );
    },
    [tr]
  );

  useEffect(() => {
    let depth = 0;
    const enabled = () => useSettingsStore.getState().get("startup.quickCompareOnDrop") !== false;
    const onEnter = (e: DragEvent) => {
      if (!enabled() || !hasFiles(e)) return;
      depth += 1;
      setDragging(true);
    };
    const onOver = (e: DragEvent) => {
      if (!enabled() || !hasFiles(e)) return;
      e.preventDefault();
      if (e.dataTransfer) e.dataTransfer.dropEffect = "copy";
    };
    const onLeave = (e: DragEvent) => {
      if (!hasFiles(e)) return;
      depth = Math.max(0, depth - 1);
      if (depth === 0) setDragging(false);
    };
    const onWindowDrop = (e: DragEvent) => {
      depth = 0;
      setDragging(false);
      if (!hasFiles(e)) return;
      // A control that already handled the drop (for example a path slot) wins.
      if (e.defaultPrevented) return;
      // Always stop the browser from navigating to a dropped file.
      e.preventDefault();
      if (!enabled()) return;
      const items = Array.from(e.dataTransfer?.items ?? []);
      const hasFolder = items.some((i) => i.webkitGetAsEntry?.()?.isDirectory);
      void onDrop(Array.from(e.dataTransfer?.files ?? []), hasFolder);
    };
    window.addEventListener("dragenter", onEnter);
    window.addEventListener("dragover", onOver);
    window.addEventListener("dragleave", onLeave);
    window.addEventListener("drop", onWindowDrop);
    return () => {
      window.removeEventListener("dragenter", onEnter);
      window.removeEventListener("dragover", onOver);
      window.removeEventListener("dragleave", onLeave);
      window.removeEventListener("drop", onWindowDrop);
    };
  }, [onDrop]);

  if (!dragging) return null;
  return (
    <div
      data-testid="launch-drop-overlay"
      role="presentation"
      className="pointer-events-none fixed inset-0 z-[60] flex items-center justify-center bg-tc-blue/10 backdrop-blur-[1px]"
    >
      <div className="flex max-w-md flex-col items-center gap-2 rounded-xl border-2 border-dashed border-tc-blue bg-tc-panel px-8 py-6 text-center shadow-2xl">
        <FilePlus2 size={28} className="text-tc-blue" />
        <p className="text-sm font-semibold">{tr("launch.drop.title")}</p>
        <p className="text-xs text-tc-text-muted">{tr("launch.drop.hint")}</p>
      </div>
    </div>
  );
}
