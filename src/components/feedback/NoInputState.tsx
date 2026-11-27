import { useT } from "@/lib/i18n";
import { createSample } from "@/lib/samples";
import { useAppStore } from "@/stores/appStore";
import { useLauncherStore } from "@/stores/launcherStore";
import { EmptyState } from "./EmptyState";

const SAMPLE_FOR = { files: "text", folders: "folder", merge: "merge" } as const;

/** The "no input yet" empty state shared by Text, Folder and Merge views (#34). */
export function NoInputState({ mode }: { mode: "files" | "folders" | "merge" }) {
  const tr = useT();
  const key = mode === "merge" ? "merge" : mode === "files" ? "files" : "folders";
  return (
    <EmptyState
      kind="no-input"
      title={tr(`empty.noInput.${key}.title`)}
      description={tr(`empty.noInput.${key}.description`)}
      primaryAction={{
        label: tr("empty.noInput.choose"),
        onClick: () => useLauncherStore.getState().openCompareDialog({ mode }),
      }}
      secondaryAction={{
        label: tr("empty.noInput.sample"),
        onClick: () => {
          const sample = createSample(SAMPLE_FOR[mode]);
          useAppStore.getState().openTab(sample.descriptor, { title: sample.descriptor.title });
        },
      }}
      helpTopicId="getting-started"
    />
  );
}
