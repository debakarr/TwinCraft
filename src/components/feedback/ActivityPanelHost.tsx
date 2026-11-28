import { Bell } from "lucide-react";
import { useMemo } from "react";
import { PanelSlot } from "@/components/layout";
import { activityStore, tf } from "@/lib/feedback";
import { BOTTOM_PANEL_DEFAULT, BOTTOM_PANEL_MIN, type PanelSlotConfig } from "@/lib/layout";
import { activeSessionOf, useAppStore } from "@/stores/appStore";
import { useLayoutStore, useViewLayout } from "@/stores/layoutStore";
import { ActivityCenter } from "./ActivityCenter";
import { useActivitySnapshot } from "./hooks";
import { useLocale } from "@/lib/i18n";

/**
 * Hosts the Activity Center inside a workspace `PanelSlot` (#37) at the root of `App`.
 *
 * - Resizable with persisted bottom-panel height via `layoutStore`.
 * - Works on both Home and every comparison view without unmounting the active view.
 * - Renders `null` when closed (zero layout impact).
 */
export function ActivityPanelHost() {
  useLocale(); // re-render translated text when the locale changes
  const { panelOpen, unread } = useActivitySnapshot();
  const navigation = useAppStore((s) => s.navigation);
  const activeSession = activeSessionOf(navigation);
  const effectiveView = activeSession?.view ?? "home";
  const layout = useViewLayout(effectiveView, activeSession?.id);
  const setRegionState = useLayoutStore((s) => s.setRegionState);

  const config = useMemo<PanelSlotConfig>(
    () => ({
      title: tf("feedback.panel.title"),
      ariaLabel: tf("feedback.panel.ariaLabel"),
      tabs: [
        {
          id: "activity",
          label: tf("feedback.panel.title"),
          icon: <Bell size={12} aria-hidden="true" />,
          badge: unread > 0 ? unread : undefined,
          content: <ActivityCenter />,
        },
      ],
      activeTabId: "activity",
      open: panelOpen,
      onClose: () => activityStore.setPanelOpen(false),
    }),
    [panelOpen, unread]
  );

  if (!panelOpen) return null;

  return (
    <PanelSlot
      side="bottom"
      config={config}
      visible={panelOpen}
      collapsed={false}
      size={Math.max(240, layout.regions.bottomPanel.size)}
      min={Math.max(160, BOTTOM_PANEL_MIN)}
      max={560}
      defaultSize={Math.max(260, BOTTOM_PANEL_DEFAULT)}
      onSizeChange={() => {}}
      onSizeCommit={(next) =>
        setRegionState(effectiveView, "bottomPanel", { size: next }, activeSession?.id)
      }
      onClose={() => activityStore.setPanelOpen(false)}
      onSelectTab={() => {}}
    />
  );
}
