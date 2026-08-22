import { ThemeProvider } from "@/components/ThemeProvider";
import { useAppStore } from "@/stores/appStore";
import { Home } from "@/views/Home";
import { TextCompareView } from "@/views/TextCompareView";
import { TextMergeView } from "@/views/TextMergeView";
import { FolderCompareView } from "@/views/FolderCompareView";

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
        ) : (
          <Home />
        )}
      </div>
    </ThemeProvider>
  );
}
