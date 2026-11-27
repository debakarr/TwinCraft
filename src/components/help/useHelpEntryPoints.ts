import { useEffect } from "react";
import { asCommandId, commandRegistry, type CommandDefinition } from "@/lib/commands";
import { topicForView } from "@/lib/help";
import { ensureAppCommandsWired } from "@/stores/commandStore";
import { activeSessionOf, useAppStore } from "@/stores/appStore";
import { useHelpStore } from "@/stores/helpStore";
import { useOnboardingStore } from "@/stores/onboardingStore";
import { REPO_URL } from "./AboutDialog";

const WIKI = `${REPO_URL}/tree/main/docs`;

function open(url: string): void {
  window.open(url, "_blank", "noopener,noreferrer");
}

function isEditableTarget(t: EventTarget | null): boolean {
  if (!(t instanceof HTMLElement)) return false;
  return (
    t.isContentEditable ||
    t.tagName === "INPUT" ||
    t.tagName === "TEXTAREA" ||
    t.tagName === "SELECT" ||
    t.closest(".cm-editor, [role='textbox']") !== null
  );
}

function def(
  id: string,
  icon: string,
  order: number,
  run: () => void,
  extra: Partial<CommandDefinition> = {}
): CommandDefinition {
  return {
    id: asCommandId(id),
    titleKey: `commands.${id}.title`,
    descriptionKey: `commands.${id}.description`,
    category: "help",
    icon,
    keywords: ["help", "docs", "guide"],
    menu: { menuId: "help", group: "1-help", order },
    mutates: "none",
    run,
    ...extra,
  };
}

function registerHelpCommands(): () => void {
  ensureAppCommandsWired();
  const help = useHelpStore.getState;
  const defs: CommandDefinition[] = [
    def(
      "help.center",
      "LifeBuoy",
      1,
      () => {
        const view = activeSessionOf(useAppStore.getState().navigation)?.view ?? "home";
        help().openHelp(topicForView(view).id);
      },
      { defaultKeybindings: { default: ["F1"] }, allowInTextInput: true }
    ),
    def("help.whatsNew", "Sparkles", 3, () => help().openHelp("whats-new")),
    def("help.documentation", "BookOpen", 4, () => open(WIKI)),
    def("help.reportProblem", "Bug", 5, () => open(`${REPO_URL}/issues/new`)),
    def("help.about", "Info", 6, () => help().openAbout()),
    def("help.showWelcome", "PartyPopper", 7, () => {
      useOnboardingStore.getState().showWelcomeAgain();
      useOnboardingStore.getState().resetTips();
    }),
  ];
  const disposers = defs.filter((d) => !commandRegistry.has(d.id)).map((d) => commandRegistry.register(d));
  // The built-in `help.shortcuts` command used to open Settings; it now opens the sheet.
  disposers.push(
    commandRegistry.bindHandler(asCommandId("help.shortcuts"), {
      run: () => help().openShortcuts(),
      priority: 10,
    })
  );
  return () => disposers.forEach((d) => d());
}

/** Help menu commands, `F1`, and the `?` / `Mod+/` shortcut sheet keys (#34). */
export function useHelpEntryPoints(): void {
  useEffect(() => {
    const dispose = registerHelpCommands();
    const onKey = (e: KeyboardEvent) => {
      if (e.defaultPrevented || e.altKey) return;
      const slash = (e.metaKey || e.ctrlKey) && e.key === "/";
      const question = e.key === "?" && !e.metaKey && !e.ctrlKey && !isEditableTarget(e.target);
      if (slash || question) {
        e.preventDefault();
        useHelpStore.getState().openShortcuts();
      }
    };
    window.addEventListener("keydown", onKey);
    return () => {
      window.removeEventListener("keydown", onKey);
      dispose();
    };
  }, []);
}
