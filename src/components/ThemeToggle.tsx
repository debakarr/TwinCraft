import { useAppStore } from "@/stores/appStore";
import { Moon, Sun } from "lucide-react";
import { clsx } from "clsx";

export function ThemeToggle({ size = 16, className }: { size?: number; className?: string }) {
  const { theme, toggleTheme } = useAppStore();
  return (
    <button
      onClick={toggleTheme}
      title="Toggle theme"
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
            theme === "dark" ? "theme-icon-visible" : "theme-icon-hidden"
          )}
        />
        <Moon
          size={size}
          className={clsx(
            "theme-icon absolute inset-0",
            theme === "light" ? "theme-icon-visible" : "theme-icon-hidden"
          )}
        />
      </span>
    </button>
  );
}
