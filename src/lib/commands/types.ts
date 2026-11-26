/** Branded stable dotted command identifier, e.g. "session.save", "search.find". Never translated. */
export type CommandId = string & { readonly __commandId: unique symbol };

/** Create a typed CommandId from a stable dotted string literal. */
export function asCommandId(id: string): CommandId {
  return id as CommandId;
}

export type CommandCategory =
  | "file"
  | "session"
  | "edit"
  | "search"
  | "view"
  | "compare"
  | "folder"
  | "merge"
  | "tools"
  | "help";

export type CommandView =
  | "home"
  | "text"
  | "merge"
  | "folder"
  | "hex"
  | "picture"
  | "patch"
  | "archive"
  | "settings"
  | "palette"
  | (string & {});

export type CommandPlatform = "mac" | "win" | "linux" | "web";

export type CommandMutation = "none" | "session" | "disk";

export type FocusedPane = "left" | "right" | "base" | "output" | null;

export interface CommandContext {
  view: CommandView;
  sessionId?: string;
  readOnly: boolean;
  dirty: boolean;
  selectionCount: number;
  hasLeft: boolean;
  hasRight: boolean;
  hasBase: boolean;
  focusedPane: FocusedPane;
  job: { running: boolean; cancellable: boolean };
  platform: CommandPlatform;
  /** Optional shell/navigation state (never file contents or paths). */
  canGoBack?: boolean;
  canGoForward?: boolean;
  hasActiveTab?: boolean;
  tabCount?: number;
  closedTabCount?: number;
  hasTargetEntry?: boolean;
  targetEntryIsDirectory?: boolean;
  /** Ephemeral invocation arguments (e.g. target tab id or entry); never persisted or logged in audit events. */
  args?: Record<string, unknown>;
}

/** Declarative structured `when` clause — never evaluated via eval or arbitrary expressions. */
export interface KeybindingWhen {
  view?: readonly CommandView[];
  focusedPane?: readonly Exclude<FocusedPane, null>[];
  /**
   * When `false` (default behavior), shortcut does not fire while focus is in a text input.
   * Set to `true` to allow firing even while a text input has focus.
   */
  textInputFocused?: boolean;
  readOnly?: boolean;
  hasSelection?: boolean;
  dirty?: boolean;
  hasActiveTab?: boolean;
}

export type ContextMenuSurface = "folder" | "text" | "merge" | "tab";

export interface ContextMenuContribution {
  surface: ContextMenuSurface;
  when?: KeybindingWhen;
  group: string;
  order: number;
}

export type MenuBarSectionId =
  | "app"
  | "file"
  | "edit"
  | "session"
  | "actions"
  | "view"
  | "tools"
  | "window"
  | "help";

export interface MenuContribution {
  menuId: MenuBarSectionId;
  group?: string;
  order?: number;
}

export interface CommandDefinition {
  id: CommandId;
  /** Message key resolved through the localization layer (#33), not raw English. */
  titleKey: string;
  category: CommandCategory;
  descriptionKey?: string;
  /** Lucide icon name, resolved by the UI layer. */
  icon?: string;
  /** Message keys or search keywords for command palette matching. */
  keywords?: readonly string[];
  /** Optional #30 setting id that binds this command's primary shortcut. */
  shortcutSettingId?: string;
  /** Default shortcuts by platform (or "default" fallback). */
  defaultKeybindings?: Partial<Record<CommandPlatform | "default", readonly string[]>>;
  /** Declarative scope predicate for keybindings and conflict scope checks. */
  when?: KeybindingWhen;
  /** Allow shortcut dispatch while a text input/textarea/contenteditable has focus. */
  allowInTextInput?: boolean;
  /** Allow firing on keyboard auto-repeat (always false when mutates === "disk"). */
  allowRepeat?: boolean;
  /** Mutation scope so UI shows read-only badges / confirmations and blocks key repeat on disk mutations. */
  mutates?: CommandMutation;
  /** When false, the command is not shown at all. */
  visible?: (ctx: CommandContext) => boolean;
  /** When false, shown but disabled; return a message key or user-readable reason. */
  enabled?: (ctx: CommandContext) => true | string;
  /** Checked/radio state for menus and toolbar toggles. */
  checked?: (ctx: CommandContext) => boolean;
  /** Guard that may prompt (unsaved changes, confirmation). Return false to abort. */
  confirm?: (ctx: CommandContext) => Promise<boolean> | boolean;
  /** Optional context menu contribution(s). */
  contextMenu?: ContextMenuContribution | readonly ContextMenuContribution[];
  /** Optional application menu bar contribution. */
  menu?: MenuContribution;
  run: (ctx: CommandContext) => void | Promise<void>;
}

/**
 * Runtime handler attached by an active view to an already-registered shared command
 * (e.g. `search.find`, `compare.nextDiff`, `edit.undo`) without duplicating registration.
 */
export interface CommandHandlerBinding {
  run: (ctx: CommandContext) => void | Promise<void>;
  visible?: (ctx: CommandContext) => boolean;
  enabled?: (ctx: CommandContext) => true | string;
  checked?: (ctx: CommandContext) => boolean;
  confirm?: (ctx: CommandContext) => Promise<boolean> | boolean;
  /** Optional view filter so a handler only applies while that view is active. */
  view?: CommandView;
  /** Priority when multiple views/components bind the same command (higher wins). */
  priority?: number;
}

export type CommandResult =
  | { ok: true }
  | { ok: false; reason: "unknown" | "disabled" | "cancelled" | "failed"; message?: string };

/**
 * Diagnostics/audit event emitted for every command execution (#35 extension point).
 * Never contains file paths, file contents, selection text, or command arguments.
 */
export interface CommandAuditEvent {
  commandId: CommandId;
  timestamp: number;
  durationMs: number;
  result: CommandResult;
  view: CommandView;
  mutates: CommandMutation;
}

export interface KeyChord {
  ctrl: boolean;
  meta: boolean;
  alt: boolean;
  shift: boolean;
  /** Canonical key token, e.g. "P", "ArrowLeft", "F7", "Escape", ",". */
  key: string;
}

export interface KeyboardEventLike {
  key: string;
  code?: string;
  ctrlKey: boolean;
  metaKey: boolean;
  altKey: boolean;
  shiftKey: boolean;
  isComposing?: boolean;
  repeat?: boolean;
}

/**
 * Persisted user keybinding overrides keyed by stable CommandId.
 * `null` or `""` explicitly unbinds the command.
 * Never store file paths or session data here.
 */
export type KeybindingOverrideMap = Record<string, string | null>;

export interface KeybindingConflict {
  chord: string;
  normalizedChord: string;
  commandA: CommandId;
  commandB: CommandId;
  scopesOverlap: boolean;
}

export interface ToolbarItem {
  commandId: CommandId;
  showLabel?: "always" | "never" | "auto";
  separatorBefore?: boolean;
}

export interface ToolbarLayout {
  view: CommandView;
  items: readonly ToolbarItem[];
  overflow: "menu" | "scroll";
}

export interface ToolbarLayoutOverride {
  order?: readonly string[];
  hidden?: readonly string[];
  showLabel?: "always" | "never" | "auto";
}

export type MenuItemModel =
  | {
      kind: "command";
      id: string;
      commandId: CommandId;
      label: string;
      accelerator?: string;
      displayShortcut?: string;
      screenReaderShortcut?: string;
      enabled: boolean;
      disabledReason?: string;
      checked?: boolean;
      args?: Record<string, unknown>;
    }
  | {
      kind: "separator";
      id: string;
    }
  | {
      kind: "role";
      id: string;
      role: ElectronMenuRole;
      label: string;
    }
  | {
      kind: "submenu";
      id: string;
      label: string;
      items: MenuItemModel[];
    };

export type ElectronMenuRole =
  | "about"
  | "services"
  | "hide"
  | "hideOthers"
  | "unhide"
  | "quit"
  | "undo"
  | "redo"
  | "cut"
  | "copy"
  | "paste"
  | "selectAll"
  | "reload"
  | "forceReload"
  | "toggleDevTools"
  | "resetZoom"
  | "zoomIn"
  | "zoomOut"
  | "togglefullscreen"
  | "minimize"
  | "zoom"
  | "front"
  | "close";

export interface MenuSectionModel {
  id: MenuBarSectionId;
  label: string;
  items: MenuItemModel[];
}

export interface MenuBarModel {
  platform: CommandPlatform;
  menus: MenuSectionModel[];
}

export interface MatchRange {
  start: number;
  end: number;
}

export interface PaletteItem {
  command: CommandDefinition;
  title: string;
  description: string;
  categoryLabel: string;
  enabled: boolean;
  disabledReason?: string;
  checked?: boolean;
  shortcutDisplay?: string;
  shortcutScreenReader?: string;
  titleRanges: MatchRange[];
  score: number;
  isRecent: boolean;
}
