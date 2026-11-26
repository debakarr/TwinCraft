import { tc } from "./i18n";
import type {
  CommandAuditEvent,
  CommandCategory,
  CommandContext,
  CommandDefinition,
  CommandHandlerBinding,
  CommandId,
  CommandResult,
} from "./types";

const MAX_AUDIT_LOG = 200;

export interface CommandRegistryOptions {
  /** Throw on duplicate command id registration (default true; set false for production-style loud log). */
  throwOnDuplicate?: boolean;
  /** Optional logger override for tests. */
  logger?: Pick<Console, "error" | "warn">;
  /** Monotonic/clock source for audit timing. */
  now?: () => number;
}

export interface CommandListFilter {
  category?: CommandCategory;
  visibleIn?: CommandContext;
}

interface BoundEntry {
  token: symbol;
  binding: CommandHandlerBinding;
}

/**
 * Framework-agnostic typed command registry (no React, DOM, or Electron imports).
 *
 * - Duplicate registration throws in development and logs loudly in production.
 * - Supports late registration (e.g., lazy-loaded views) and notifies subscribers.
 * - Supports active-view handler binding via `bindHandler` so shared command ids
 *   (`search.find`, `compare.nextDiff`, `edit.undo`) stay single-source-of-truth.
 * - Serializes execution per command id to prevent double-click races.
 * - Emits structured audit events without ever recording file contents, paths, or args.
 */
export class CommandRegistry {
  private readonly defs = new Map<CommandId, CommandDefinition>();
  private readonly bindings = new Map<CommandId, BoundEntry[]>();
  private readonly listeners = new Set<() => void>();
  private readonly auditListeners = new Set<(event: CommandAuditEvent) => void>();
  private readonly auditLog: CommandAuditEvent[] = [];
  private readonly executionTails = new Map<CommandId, Promise<unknown>>();
  private readonly throwOnDuplicate: boolean;
  private readonly logger: Pick<Console, "error" | "warn">;
  private readonly now: () => number;

  constructor(options?: CommandRegistryOptions) {
    this.throwOnDuplicate = options?.throwOnDuplicate ?? true;
    this.logger = options?.logger ?? console;
    this.now = options?.now ?? (() => Date.now());
  }

  register(def: CommandDefinition): () => void {
    if (this.defs.has(def.id)) {
      const msg = `Duplicate command id registered: "${def.id}"`;
      if (this.throwOnDuplicate) {
        throw new Error(msg);
      }
      this.logger.error(msg);
      return () => {};
    }
    this.defs.set(def.id, def);
    this.notify();
    return () => {
      if (this.defs.get(def.id) === def) {
        this.defs.delete(def.id);
        this.notify();
      }
    };
  }

  registerAll(defs: readonly CommandDefinition[]): () => void {
    const disposers: Array<() => void> = [];
    for (const def of defs) {
      disposers.push(this.register(def));
    }
    return () => {
      for (const dispose of disposers) dispose();
    };
  }

  has(id: CommandId): boolean {
    return this.defs.has(id);
  }

  get(id: CommandId): CommandDefinition | undefined {
    return this.defs.get(id);
  }

  /**
   * Bind a view-scoped runtime implementation to an already-registered command id.
   * Multiple views can bind/unbind cleanly on mount/unmount without re-registering the command.
   */
  bindHandler(id: CommandId, binding: CommandHandlerBinding): () => void {
    const token = Symbol(id);
    const list = this.bindings.get(id) ?? [];
    list.push({ token, binding });
    this.bindings.set(id, list);
    this.notify();
    return () => {
      const cur = this.bindings.get(id);
      if (!cur) return;
      const next = cur.filter((entry) => entry.token !== token);
      if (next.length === 0) this.bindings.delete(id);
      else this.bindings.set(id, next);
      this.notify();
    };
  }

  private resolveBinding(id: CommandId, ctx: CommandContext): CommandHandlerBinding | undefined {
    const list = this.bindings.get(id);
    if (!list || list.length === 0) return undefined;
    let best: CommandHandlerBinding | undefined;
    let bestScore = -Infinity;
    for (let i = 0; i < list.length; i++) {
      const b = list[i].binding;
      if (b.view !== undefined && b.view !== ctx.view) continue;
      const score = (b.view !== undefined ? 100 : 0) + (b.priority ?? 0) + i * 0.001;
      if (score >= bestScore) {
        bestScore = score;
        best = b;
      }
    }
    return best;
  }

  isVisible(id: CommandId, ctx: CommandContext): boolean {
    const def = this.defs.get(id);
    if (!def) return false;
    const binding = this.resolveBinding(id, ctx);
    if (binding?.visible) return binding.visible(ctx);
    return def.visible ? def.visible(ctx) : true;
  }

  /**
   * Evaluate command enablement in `ctx`.
   * Returns `true` if enabled, or a resolved user-readable reason string explaining why it is disabled.
   */
  getEnabledState(id: CommandId, ctx: CommandContext): true | string {
    const def = this.defs.get(id);
    if (!def) return tc("commands.reason.noActiveView", "Unknown command");
    const binding = this.resolveBinding(id, ctx);
    if (binding?.enabled) {
      const res = binding.enabled(ctx);
      return res === true ? true : tc(res, res);
    }
    if (def.enabled) {
      const res = def.enabled(ctx);
      return res === true ? true : tc(res, res);
    }
    return true;
  }

  isChecked(id: CommandId, ctx: CommandContext): boolean | undefined {
    const def = this.defs.get(id);
    if (!def) return undefined;
    const binding = this.resolveBinding(id, ctx);
    if (binding?.checked) return binding.checked(ctx);
    return def.checked ? def.checked(ctx) : undefined;
  }

  list(filter?: CommandListFilter): CommandDefinition[] {
    const out: CommandDefinition[] = [];
    for (const def of this.defs.values()) {
      if (filter?.category && def.category !== filter.category) continue;
      if (filter?.visibleIn && !this.isVisible(def.id, filter.visibleIn)) continue;
      out.push(def);
    }
    return out;
  }

  /**
   * Execute a command by id.
   * - Serialized per command id to prevent double-click races.
   * - Re-checks visibility and enablement right before running (after any queued predecessor finishes).
   * - Runs optional confirmation guard before `run`.
   * - Emits an audit event containing only safe metadata (never file contents or paths).
   */
  execute(
    id: CommandId,
    ctxOrGetter: CommandContext | (() => CommandContext)
  ): Promise<CommandResult> {
    const prevTail = this.executionTails.get(id) ?? Promise.resolve();
    const runPromise = prevTail.then(() => this.executeNow(id, ctxOrGetter));

    // Store a settled tail so an error never blocks subsequent executions.
    const safeTail = runPromise.then(
      () => undefined,
      () => undefined
    );
    this.executionTails.set(id, safeTail);
    void safeTail.finally(() => {
      if (this.executionTails.get(id) === safeTail) {
        this.executionTails.delete(id);
      }
    });

    return runPromise;
  }

  private async executeNow(
    id: CommandId,
    ctxOrGetter: CommandContext | (() => CommandContext)
  ): Promise<CommandResult> {
    const startedAt = this.now();
    const ctx = typeof ctxOrGetter === "function" ? ctxOrGetter() : ctxOrGetter;
    const def = this.defs.get(id);

    const finalize = (result: CommandResult): CommandResult => {
      const durationMs = Math.max(0, this.now() - startedAt);
      const event: CommandAuditEvent = {
        commandId: id,
        timestamp: startedAt,
        durationMs,
        result,
        view: ctx.view,
        mutates: def?.mutates ?? "none",
      };
      this.auditLog.push(event);
      if (this.auditLog.length > MAX_AUDIT_LOG) {
        this.auditLog.splice(0, this.auditLog.length - MAX_AUDIT_LOG);
      }
      for (const listener of this.auditListeners) {
        try {
          listener(event);
        } catch {
          // Audit listener errors must never break command execution.
        }
      }
      return result;
    };

    if (!def) {
      return finalize({ ok: false, reason: "unknown", message: `Unknown command: ${id}` });
    }

    const enabledState = this.getEnabledState(id, ctx);
    if (enabledState !== true) {
      return finalize({ ok: false, reason: "disabled", message: enabledState });
    }

    const binding = this.resolveBinding(id, ctx);
    const confirmFn = binding?.confirm ?? def.confirm;
    if (confirmFn) {
      try {
        const confirmed = await confirmFn(ctx);
        if (!confirmed) {
          return finalize({ ok: false, reason: "cancelled" });
        }
      } catch (err) {
        return finalize({
          ok: false,
          reason: "failed",
          message: err instanceof Error ? err.message : String(err),
        });
      }
    }

    // Re-evaluate context & enablement after async confirm in case state changed while dialog was open.
    const freshCtx = typeof ctxOrGetter === "function" ? ctxOrGetter() : ctx;
    const freshEnabled = this.getEnabledState(id, freshCtx);
    if (freshEnabled !== true) {
      return finalize({ ok: false, reason: "disabled", message: freshEnabled });
    }

    const runner = binding?.run ?? def.run;
    try {
      await runner(freshCtx);
      return finalize({ ok: true });
    } catch (err) {
      return finalize({
        ok: false,
        reason: "failed",
        message: err instanceof Error ? err.message : String(err),
      });
    }
  }

  subscribe(fn: () => void): () => void {
    this.listeners.add(fn);
    return () => {
      this.listeners.delete(fn);
    };
  }

  onAudit(fn: (event: CommandAuditEvent) => void): () => void {
    this.auditListeners.add(fn);
    return () => {
      this.auditListeners.delete(fn);
    };
  }

  getAuditLog(): readonly CommandAuditEvent[] {
    return this.auditLog;
  }

  clearAuditLog(): void {
    this.auditLog.length = 0;
  }

  private notify(): void {
    for (const fn of this.listeners) {
      try {
        fn();
      } catch {
        // Subscriber errors must never disrupt registry updates.
      }
    }
  }
}

/** Shared application command registry singleton. */
export const commandRegistry = new CommandRegistry({
  throwOnDuplicate:
    typeof process === "undefined" || process.env?.NODE_ENV !== "production",
});
