import { useSetting, useSettingsStore } from "@/stores/settingsStore";
import type { AppThemeSetting } from "@/lib/settings";
import { useT } from "@/lib/i18n";
import { Moon, Sun } from "lucide-react";
import { clsx } from "clsx";

export function ThemeToggle({ size = 16, className }: { size?: number; className?: string }) {
  const tr = useT();
  const theme = useSetting<AppThemeSetting>("appearance.theme");
  const isDark = theme === "dark" || theme === "high-contrast";

  const handleToggle = () => {
    useSettingsStore
      .getState()
      .set("appearance.theme", isDark ? "light" : "dark");
  };

  return (
    <button
      onClick={handleToggle}
      title={tr("common.theme.toggle")}
      aria-label={tr("common.theme.toggle")}
      className={clsx(
        "app-no-drag toolbar-btn relative rounded-md p-1.5 text-bc-text-muted transition-colors hover:text-bc-text",
        className
      )}
    >
      <span className="relative block" style={{ width: size, height: size }}>
        <Sun
          size={size}
          className={clsx(
            "theme-icon absolute inset-0",
            isDark ? "theme-icon-visible" : "theme-icon-hidden"
          )}
        />
        <Moon
          size={size}
          className={clsx(
            "theme-icon absolute inset-0",
            !isDark ? "theme-icon-visible" : "theme-icon-hidden"
          )}
        />
      </span>
    </button>
  );
}
