import { useEffect, useMemo, useRef } from "react";
import {
  asCommandId,
  buildKeybindingOverrideMapFromSettings,
  commandRegistry,
  type CommandContext,
  type CommandHandlerBinding,
  type CommandId,
  type KeybindingOverrideMap,
} from "@/lib/commands";
import { settingsRegistry } from "@/lib/settings";
import { ensureAppCommandsWired, useCommandStore } from "@/stores/commandStore";
import { useSettingsStore } from "@/stores/settingsStore";

/**
 * Bind a view's runtime command handler to the shared CommandRegistry.
 * Uses a ref internally so re-renders never churn registry subscriptions.
 */
export function useCommandHandler(
  id: CommandId | string,
  binding: CommandHandlerBinding | null
): void {
  const ref = useRef<CommandHandlerBinding | null>(binding);
  ref.current = binding;

  const active = binding !== null;
  const view = binding?.view;
  const priority = binding?.priority;

  useEffect(() => {
    if (!active) return;
    ensureAppCommandsWired();
    const commandId = typeof id === "string" ? asCommandId(id) : id;
    return commandRegistry.bindHandler(commandId, {
      view,
      priority,
      run: (ctx) => ref.current?.run(ctx),
      visible: (ctx) => (ref.current?.visible ? ref.current.visible(ctx) : true),
      enabled: (ctx) => (ref.current?.enabled ? ref.current.enabled(ctx) : true),
      checked: (ctx) => (ref.current?.checked ? ref.current.checked(ctx) : false),
      confirm: (ctx) => (ref.current?.confirm ? ref.current.confirm(ctx) : true),
    });
  }, [id, active, view, priority]);
}

/**
 * Bind multiple view handlers at once using stable refs (no registry churn on render).
 * Predicates that are omitted on a handler fall back to the CommandDefinition's own predicates.
 */
export function useCommandHandlers(
  handlers: Readonly<Record<string, CommandHandlerBinding | undefined>>,
  options?: { view?: CommandContext["view"]; priority?: number }
): void {
  const ref = useRef(handlers);
  ref.current = handlers;

  const keysSignature = Object.keys(handlers)
    .filter((k) => handlers[k] !== undefined)
    .sort()
    .join("|");
  const view = options?.view;
  const priority = options?.priority;

  useEffect(() => {
    if (!keysSignature) return;
    ensureAppCommandsWired();
    const ids = keysSignature.split("|");
    const disposers: Array<() => void> = [];

    for (const rawId of ids) {
      const commandId = asCommandId(rawId);
      const initial = ref.current[rawId];
      if (!initial) continue;
      disposers.push(
        commandRegistry.bindHandler(commandId, {
          view: initial.view ?? view,
          priority: initial.priority ?? priority,
          run: (ctx) => ref.current[rawId]?.run(ctx),
          ...(initial.visible
            ? { visible: (ctx) => ref.current[rawId]?.visible?.(ctx) ?? true }
            : {}),
          ...(initial.enabled
            ? { enabled: (ctx) => ref.current[rawId]?.enabled?.(ctx) ?? true }
            : {}),
          ...(initial.checked
            ? { checked: (ctx) => ref.current[rawId]?.checked?.(ctx) ?? false }
            : {}),
          ...(initial.confirm
            ? { confirm: (ctx) => ref.current[rawId]?.confirm?.(ctx) ?? true }
            : {}),
        })
      );
    }

    return () => {
      for (const dispose of disposers) dispose();
    };
  }, [keysSignature, view, priority]);
}

/** Subscribe reactively to the persisted keybinding override map from #30 settingsStore. */
export function useKeybindingOverrides(): KeybindingOverrideMap {
  const globalSettings = useSettingsStore((s) => s.global);
  return useMemo(() => {
    const st = useSettingsStore.getState();
    return buildKeybindingOverrideMapFromSettings(
      (id) => st.get(id),
      (id) => settingsRegistry.get(id)?.defaultValue
    );
  }, [globalSettings]);
}

/** Subscribe reactively to command registry revisions. */
export function useCommandRegistryRevision(): number {
  return useCommandStore((s) => s.registryRevision);
}
