import { ThemeProvider } from "@/components/ThemeProvider";
import { useAppStore } from "@/stores/appStore";
import { Home } from "@/views/Home";
import { TextCompareView } from "@/views/TextCompareView";
import { TextMergeView } from "@/views/TextMergeView";
import { FolderCompareView } from "@/views/FolderCompareView";
import { FolderSyncView } from "@/views/FolderSyncView";
import { TableView } from "@/views/TableView";
import { HexCompareView } from "@/views/HexCompareView";
import { PictureCompareView } from "@/views/PictureCompareView";
import { MediaCompareView } from "@/views/MediaCompareView";
import { VersionCompareView } from "@/views/VersionCompareView";
import { RegistryCompareView } from "@/views/RegistryCompareView";
import { PatchView } from "@/views/PatchView";

export default function App() {
  const activeComparison = useAppStore((s) => s.activeComparison);

  return (
    <ThemeProvider>
      <div className="h-full w-full">
        {activeComparison === null ? (
          <Home />
        ) : activeComparison === "text" ? (
          <TextCompareView />
        ) : activeComparison === "merge" ? (
          <TextMergeView />
        ) : activeComparison === "folder" ? (
          <FolderCompareView />
        ) : activeComparison === "sync" ? (
          <FolderSyncView />
        ) : activeComparison === "table" ? (
          <TableView />
        ) : activeComparison === "hex" ? (
          <HexCompareView />
        ) : activeComparison === "picture" ? (
          <PictureCompareView />
        ) : activeComparison === "media" ? (
          <MediaCompareView />
        ) : activeComparison === "version" ? (
          <VersionCompareView />
        ) : activeComparison === "registry" ? (
          <RegistryCompareView />
        ) : activeComparison === "patch" ? (
          <PatchView />
        ) : (
          <Home />
        )}
      </div>
    </ThemeProvider>
  );
}
