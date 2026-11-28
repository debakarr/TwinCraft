import { useEffect } from "react";
import type {
  AppThemeSetting,
  DensitySetting,
  ReducedMotionSetting,
  FocusRingSetting,
} from "@/lib/settings";
import { useSetting } from "@/stores/settingsStore";

function resolveEffectiveTheme(
  theme: AppThemeSetting
): "light" | "dark" | "high-contrast" {
  if (theme === "high-contrast") return "high-contrast";
  if (theme !== "system") return theme;
  if (typeof window !== "undefined" && typeof window.matchMedia === "function") {
    return window.matchMedia("(prefers-color-scheme: dark)").matches ? "dark" : "light";
  }
  return "light";
}

export function ThemeProvider({ children }: { children: React.ReactNode }) {
  const theme = useSetting<AppThemeSetting>("appearance.theme");
  const accentColor = useSetting<string>("appearance.accentColor");
  const density = useSetting<DensitySetting>("appearance.density");
  const uiScale = useSetting<number>("appearance.uiScale");
  const reducedMotion = useSetting<ReducedMotionSetting>("appearance.reducedMotion");
  const diffColor = useSetting<string>("appearance.diffHighlightColor");
  const focusRing = useSetting<FocusRingSetting>("appearance.focusRing");
  const underlineLinks = useSetting<boolean>("appearance.underlineLinks");

  useEffect(() => {
    const apply = () => {
      const effective = resolveEffectiveTheme(theme);
      const root = document.documentElement;
      if (effective === "dark" || effective === "high-contrast") {
        root.classList.add("dark");
        root.style.colorScheme = "dark";
      } else {
        root.classList.remove("dark");
        root.style.colorScheme = "light";
      }
      if (effective === "high-contrast") {
        root.classList.add("high-contrast");
      } else {
        root.classList.remove("high-contrast");
      }
      root.dataset.theme = effective;
    };
    apply();
    if (theme !== "system" || typeof window.matchMedia !== "function") return;
    const mq = window.matchMedia("(prefers-color-scheme: dark)");
    mq.addEventListener?.("change", apply);
    return () => mq.removeEventListener?.("change", apply);
  }, [theme]);

  useEffect(() => {
    const root = document.documentElement;
    if (accentColor && accentColor !== "#3b82f6" && accentColor !== "auto") {
      root.style.setProperty("--color-bc-blue", accentColor);
    } else {
      root.style.removeProperty("--color-bc-blue");
    }
    if (diffColor && diffColor !== "#ef4444" && diffColor !== "auto") {
      root.style.setProperty("--color-bc-diff", diffColor);
    } else {
      root.style.removeProperty("--color-bc-diff");
    }
    root.dataset.density = density;
    root.dataset.reducedMotion = reducedMotion;
    root.dataset.focusRing = focusRing;
    root.dataset.underlineLinks = underlineLinks ? "true" : "false";
    if (uiScale !== 100) {
      root.style.fontSize = `${uiScale}%`;
    } else {
      root.style.removeProperty("font-size");
    }
  }, [accentColor, diffColor, density, reducedMotion, uiScale, focusRing, underlineLinks]);

  return <>{children}</>;
}
