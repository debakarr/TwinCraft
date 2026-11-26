import type {
  CommandContext,
  CommandDefinition,
  CommandId,
  CommandPlatform,
  KeyChord,
  KeybindingConflict,
  KeybindingOverrideMap,
  KeybindingWhen,
  KeyboardEventLike,
} from "./types";

const SPECIAL_KEY_CANONICAL: Record<string, string> = {
  arrowup: "ArrowUp",
  up: "ArrowUp",
  arrowdown: "ArrowDown",
  down: "ArrowDown",
  arrowleft: "ArrowLeft",
  left: "ArrowLeft",
  arrowright: "ArrowRight",
  right: "ArrowRight",
  enter: "Enter",
  return: "Enter",
  escape: "Escape",
  esc: "Escape",
  tab: "Tab",
  space: "Space",
  " ": "Space",
  backspace: "Backspace",
  delete: "Delete",
  del: "Delete",
  home: "Home",
  end: "End",
  pageup: "PageUp",
  pagedown: "PageDown",
  comma: ",",
  period: ".",
  slash: "/",
  semicolon: ";",
  quote: "'",
  bracketleft: "[",
  bracketright: "]",
  backslash: "\\",
  backquote: "`",
  minus: "-",
  equal: "=",
  plus: "+",
};

const CODE_TO_CANONICAL: Record<string, string> = {
  ArrowUp: "ArrowUp",
  ArrowDown: "ArrowDown",
  ArrowLeft: "ArrowLeft",
  ArrowRight: "ArrowRight",
  Enter: "Enter",
  NumpadEnter: "Enter",
  Escape: "Escape",
  Tab: "Tab",
  Space: "Space",
  Backspace: "Backspace",
  Delete: "Delete",
  Home: "Home",
  End: "End",
  PageUp: "PageUp",
  PageDown: "PageDown",
  Comma: ",",
  Period: ".",
  Slash: "/",
  Semicolon: ";",
  Quote: "'",
  BracketLeft: "[",
  BracketRight: "]",
  Backslash: "\\",
  Backquote: "`",
  Minus: "-",
  Equal: "=",
};

const VALID_KEY_RE =
  /^([A-Z0-9]|F([1-9]|1[0-2])|Arrow(Up|Down|Left|Right)|Enter|Escape|Tab|Space|Backspace|Delete|Home|End|PageUp|PageDown|[,.;/'[\]\\`\-=+])$/;

function canonicalizeKeyToken(raw: string): string | null {
  if (!raw) return null;
  if (raw.length === 1) {
    if (raw === " ") return "Space";
    const upper = raw.toUpperCase();
    return VALID_KEY_RE.test(upper) ? upper : null;
  }
  const lower = raw.toLowerCase();
  if (lower in SPECIAL_KEY_CANONICAL) {
    return SPECIAL_KEY_CANONICAL[lower];
  }
  const fMatch = /^f([1-9]|1[0-2])$/i.exec(raw);
  if (fMatch) {
    return `F${fMatch[1]}`;
  }
  return VALID_KEY_RE.test(raw) ? raw : null;
}

export function codeToCanonicalKey(code: string | undefined): string | null {
  if (!code) return null;
  if (code in CODE_TO_CANONICAL) {
    return CODE_TO_CANONICAL[code];
  }
  if (code.startsWith("Key") && code.length === 4) {
    const ch = code.slice(3).toUpperCase();
    return ch >= "A" && ch <= "Z" ? ch : null;
  }
  if (code.startsWith("Digit") && code.length === 6) {
    const ch = code.slice(5);
    return ch >= "0" && ch <= "9" ? ch : null;
  }
  if (/^F([1-9]|1[0-2])$/.test(code)) {
    return code;
  }
  return null;
}

/**
 * Parse a chord string like `"Mod+Shift+P"`, `"Alt+ArrowLeft"`, `"F7"`, `"Escape"`
 * into a platform-resolved `KeyChord`.
 * `Mod` maps to `meta` on macOS and `ctrl` on Windows/Linux/Web.
 */
export function parseChord(raw: string, platform: CommandPlatform): KeyChord | null {
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > 64) return null;
  // Support trailing "+" key like "Mod++"
  const parts: string[] = [];
  if (trimmed === "+") {
    parts.push("+");
  } else if (trimmed.endsWith("++")) {
    const prefix = trimmed.slice(0, -2);
    if (prefix) parts.push(...prefix.split("+").filter(Boolean));
    parts.push("+");
  } else {
    parts.push(...trimmed.split("+").filter(Boolean));
  }
  if (parts.length === 0 || parts.length > 5) return null;

  const keyToken = canonicalizeKeyToken(parts[parts.length - 1]);
  if (!keyToken) return null;

  let ctrl = false;
  let meta = false;
  let alt = false;
  let shift = false;

  for (let i = 0; i < parts.length - 1; i++) {
    const mod = parts[i].toLowerCase();
    switch (mod) {
      case "mod":
      case "cmdorctrl":
        if (platform === "mac") meta = true;
        else ctrl = true;
        break;
      case "ctrl":
      case "control":
        ctrl = true;
        break;
      case "cmd":
      case "meta":
      case "command":
        meta = true;
        break;
      case "alt":
      case "option":
      case "opt":
        alt = true;
        break;
      case "shift":
        shift = true;
        break;
      default:
        return null;
    }
  }

  return { ctrl, meta, alt, shift, key: keyToken };
}

/** Serialize a resolved KeyChord to a deterministic canonical string for comparison or storage. */
export function serializeChord(chord: KeyChord, useModForPlatform?: CommandPlatform): string {
  const parts: string[] = [];
  if (useModForPlatform === "mac" && chord.meta && !chord.ctrl) {
    parts.push("Mod");
  } else if (useModForPlatform && useModForPlatform !== "mac" && chord.ctrl && !chord.meta) {
    parts.push("Mod");
  } else {
    if (chord.ctrl) parts.push("Ctrl");
    if (chord.meta) parts.push("Cmd");
  }
  if (chord.alt) parts.push("Alt");
  if (chord.shift) parts.push("Shift");
  parts.push(chord.key);
  return parts.join("+");
}

/** Normalize a raw chord string on a given platform for equality comparison. */
export function normalizeChord(raw: string, platform: CommandPlatform): string | null {
  const parsed = parseChord(raw, platform);
  if (!parsed) return null;
  return serializeChord(parsed);
}

/** Convert a keyboard event into a portable canonical chord string (using `Mod` for primary modifier). */
export function eventToCanonicalChord(
  event: KeyboardEventLike,
  platform: CommandPlatform
): string | null {
  const ignoreMods = new Set(["Control", "Meta", "Alt", "Shift", "OS", "Dead", "Process"]);
  if (ignoreMods.has(event.key)) return null;

  let key: string | null = null;
  // Prefer ASCII key if printable letter/digit/punctuation, else fall back to physical code
  if (event.key && event.key.length === 1 && /^[\x20-\x7e]$/.test(event.key)) {
    key = canonicalizeKeyToken(event.key);
  }
  if (!key) {
    key = codeToCanonicalKey(event.code) ?? canonicalizeKeyToken(event.key);
  }
  if (!key) return null;

  const chord: KeyChord = {
    ctrl: event.ctrlKey,
    meta: event.metaKey,
    alt: event.altKey,
    shift: event.shiftKey,
    key,
  };
  return serializeChord(chord, platform);
}

const MAC_KEY_GLYPHS: Record<string, string> = {
  ArrowUp: "↑",
  ArrowDown: "↓",
  ArrowLeft: "←",
  ArrowRight: "→",
  Enter: "↩",
  Escape: "⎋",
  Tab: "⇥",
  Backspace: "⌫",
  Delete: "⌦",
  Space: "Space",
};

const NON_MAC_KEY_LABELS: Record<string, string> = {
  ArrowUp: "Up",
  ArrowDown: "Down",
  ArrowLeft: "Left",
  ArrowRight: "Right",
  Escape: "Esc",
  Delete: "Del",
};

const SR_KEY_LABELS: Record<string, string> = {
  ArrowUp: "Up Arrow",
  ArrowDown: "Down Arrow",
  ArrowLeft: "Left Arrow",
  ArrowRight: "Right Arrow",
  ",": "Comma",
  ".": "Period",
  "/": "Slash",
  ";": "Semicolon",
  "'": "Quote",
  "[": "Left Bracket",
  "]": "Right Bracket",
  "\\": "Backslash",
  "`": "Backquote",
  "-": "Minus",
  "=": "Equals",
  "+": "Plus",
};

/** Format a chord for visual display: `⌘⇧P` on macOS, `Ctrl+Shift+P` elsewhere. */
export function formatChordForDisplay(
  rawOrChord: string | KeyChord,
  platform: CommandPlatform
): string {
  const chord =
    typeof rawOrChord === "string" ? parseChord(rawOrChord, platform) : rawOrChord;
  if (!chord) return typeof rawOrChord === "string" ? rawOrChord : "";

  if (platform === "mac") {
    let out = "";
    if (chord.ctrl) out += "⌃";
    if (chord.alt) out += "⌥";
    if (chord.meta) out += "⌘";
    if (chord.shift) out += "⇧";
    out += MAC_KEY_GLYPHS[chord.key] ?? chord.key;
    return out;
  }

  const parts: string[] = [];
  if (chord.ctrl) parts.push("Ctrl");
  if (chord.alt) parts.push("Alt");
  if (chord.shift) parts.push("Shift");
  if (chord.meta) parts.push("Meta");
  parts.push(NON_MAC_KEY_LABELS[chord.key] ?? chord.key);
  return parts.join("+");
}

/** Format a chord for screen readers (`aria-label` / accessible description). */
export function formatChordForScreenReader(
  rawOrChord: string | KeyChord,
  platform: CommandPlatform
): string {
  const chord =
    typeof rawOrChord === "string" ? parseChord(rawOrChord, platform) : rawOrChord;
  if (!chord) return typeof rawOrChord === "string" ? rawOrChord : "";

  const parts: string[] = [];
  if (platform === "mac") {
    if (chord.ctrl) parts.push("Control");
    if (chord.alt) parts.push("Option");
    if (chord.meta) parts.push("Command");
    if (chord.shift) parts.push("Shift");
  } else {
    if (chord.ctrl) parts.push("Control");
    if (chord.alt) parts.push("Alt");
    if (chord.shift) parts.push("Shift");
    if (chord.meta) parts.push("Meta");
  }
  parts.push(SR_KEY_LABELS[chord.key] ?? chord.key);
  return parts.join(" ");
}

const ELECTRON_KEY_MAP: Record<string, string> = {
  ArrowUp: "Up",
  ArrowDown: "Down",
  ArrowLeft: "Left",
  ArrowRight: "Right",
  Escape: "Esc",
  "+": "Plus",
};

/** Format a chord string into an Electron Menu accelerator (`CmdOrCtrl+Shift+P`). */
export function formatChordForElectronAccelerator(raw: string): string | undefined {
  const trimmed = raw.trim();
  if (!trimmed) return undefined;
  const parts = trimmed.endsWith("++")
    ? [...trimmed.slice(0, -2).split("+").filter(Boolean), "+"]
    : trimmed.split("+").filter(Boolean);
  if (parts.length === 0) return undefined;
  const keyToken = canonicalizeKeyToken(parts[parts.length - 1]);
  if (!keyToken) return undefined;

  const mods: string[] = [];
  for (let i = 0; i < parts.length - 1; i++) {
    const m = parts[i].toLowerCase();
    if (m === "mod" || m === "cmdorctrl") mods.push("CmdOrCtrl");
    else if (m === "ctrl" || m === "control") mods.push("Ctrl");
    else if (m === "cmd" || m === "meta" || m === "command") mods.push("Cmd");
    else if (m === "alt" || m === "option" || m === "opt") mods.push("Alt");
    else if (m === "shift") mods.push("Shift");
    else return undefined;
  }
  mods.push(ELECTRON_KEY_MAP[keyToken] ?? keyToken);
  return mods.join("+");
}

/**
 * Match a normalized `KeyChord` against a keyboard event.
 * Uses `event.code` so non-US layouts and macOS Option+letter chords work reliably,
 * falling back to `event.key` for printable characters or synthetic events without `code`.
 */
export function matchesKeyEvent(chord: KeyChord, event: KeyboardEventLike): boolean {
  if (event.ctrlKey !== chord.ctrl) return false;
  if (event.metaKey !== chord.meta) return false;
  if (event.altKey !== chord.alt) return false;
  if (event.shiftKey !== chord.shift) return false;

  const fromKey = canonicalizeKeyToken(event.key);
  const fromCode = codeToCanonicalKey(event.code);

  // If event.key is an ASCII printable letter/digit/symbol or named key, compare directly first,
  // and also check physical event.code when event.key is non-ASCII (non-US layout or macOS Option dead/accent char).
  if (fromKey && fromKey === chord.key) {
    return true;
  }
  if (fromCode && fromCode === chord.key) {
    // Prefer physical code match when event.key did not produce a conflicting ASCII letter/digit
    // (e.g. Cyrillic 'з' with KeyP, or macOS Option+B producing '∫' with KeyB).
    if (!fromKey || !/^[A-Z0-9]$/.test(fromKey)) {
      return true;
    }
  }
  return false;
}

export interface ReservedShortcutCheck {
  reserved: boolean;
  reasonKey?: string;
}

/**
 * Check whether a chord is reserved by the OS or browser shell.
 * Warns on Cmd+Q, Cmd+W, Cmd+Tab, Cmd+Space, Alt+F4, F11, and F12 in production.
 */
export function isReservedShortcut(
  rawChord: string,
  platform: CommandPlatform,
  options?: { isProduction?: boolean }
): ReservedShortcutCheck {
  const chord = parseChord(rawChord, platform);
  if (!chord) return { reserved: false };

  if (platform === "mac") {
    if (chord.meta && !chord.ctrl && !chord.alt && !chord.shift) {
      if (chord.key === "Q" || chord.key === "Tab" || chord.key === "Space") {
        return { reserved: true, reasonKey: "commands.keybinding.reservedOs" };
      }
      if (chord.key === "W") {
        return { reserved: true, reasonKey: "commands.keybinding.reservedBrowser" };
      }
    }
  } else {
    if (chord.alt && !chord.ctrl && !chord.meta && !chord.shift && chord.key === "F4") {
      return { reserved: true, reasonKey: "commands.keybinding.reservedOs" };
    }
    if (chord.ctrl && !chord.alt && !chord.meta && !chord.shift && chord.key === "W") {
      return { reserved: true, reasonKey: "commands.keybinding.reservedBrowser" };
    }
  }

  if (!chord.ctrl && !chord.meta && !chord.alt && !chord.shift) {
    if (chord.key === "F11") {
      return { reserved: true, reasonKey: "commands.keybinding.reservedBrowser" };
    }
    if (chord.key === "F12" && options?.isProduction) {
      return { reserved: true, reasonKey: "commands.keybinding.reservedDevTools" };
    }
  }

  return { reserved: false };
}

/** Declarative `when` predicate evaluation — never uses eval or string expressions. */
export function matchesWhen(
  when: KeybindingWhen | undefined,
  ctx: CommandContext,
  runtime?: { textInputFocused?: boolean }
): boolean {
  if (!when) return true;
  if (when.view && when.view.length > 0 && !when.view.includes(ctx.view)) {
    return false;
  }
  if (when.focusedPane && when.focusedPane.length > 0) {
    if (!ctx.focusedPane || !when.focusedPane.includes(ctx.focusedPane)) {
      return false;
    }
  }
  if (when.readOnly !== undefined && ctx.readOnly !== when.readOnly) {
    return false;
  }
  if (when.hasSelection !== undefined && (ctx.selectionCount > 0) !== when.hasSelection) {
    return false;
  }
  if (when.dirty !== undefined && ctx.dirty !== when.dirty) {
    return false;
  }
  if (when.hasActiveTab !== undefined && Boolean(ctx.hasActiveTab) !== when.hasActiveTab) {
    return false;
  }
  if (when.textInputFocused === false && runtime?.textInputFocused) {
    return false;
  }
  return true;
}

/** True if two declarative `when` clauses can match the same CommandContext simultaneously. */
export function whenScopesOverlap(a?: KeybindingWhen, b?: KeybindingWhen): boolean {
  if (!a || !b) return true;
  if (a.view && a.view.length > 0 && b.view && b.view.length > 0) {
    if (!a.view.some((v) => b.view!.includes(v))) return false;
  }
  if (a.focusedPane && a.focusedPane.length > 0 && b.focusedPane && b.focusedPane.length > 0) {
    if (!a.focusedPane.some((p) => b.focusedPane!.includes(p))) return false;
  }
  if (a.readOnly !== undefined && b.readOnly !== undefined && a.readOnly !== b.readOnly) {
    return false;
  }
  if (
    a.hasSelection !== undefined &&
    b.hasSelection !== undefined &&
    a.hasSelection !== b.hasSelection
  ) {
    return false;
  }
  if (a.dirty !== undefined && b.dirty !== undefined && a.dirty !== b.dirty) {
    return false;
  }
  if (
    a.hasActiveTab !== undefined &&
    b.hasActiveTab !== undefined &&
    a.hasActiveTab !== b.hasActiveTab
  ) {
    return false;
  }
  return true;
}

/** Specificity score so view/pane-scoped shortcuts beat global shortcuts on the same chord. */
export function whenSpecificity(when?: KeybindingWhen): number {
  if (!when) return 0;
  let score = 0;
  if (when.view && when.view.length > 0) score += 10;
  if (when.focusedPane && when.focusedPane.length > 0) score += 5;
  if (when.readOnly !== undefined) score += 2;
  if (when.hasSelection !== undefined) score += 2;
  if (when.dirty !== undefined) score += 1;
  if (when.hasActiveTab !== undefined) score += 1;
  return score;
}

/**
 * Resolve effective shortcuts for a command on `platform`.
 * Order: user override (`null` or `""` unbinds) -> command default for platform -> command `"default"` fallback.
 */
export function resolveCommandKeybindings(
  def: Pick<CommandDefinition, "id" | "defaultKeybindings">,
  overrides: KeybindingOverrideMap | undefined,
  platform: CommandPlatform
): string[] {
  if (overrides && Object.prototype.hasOwnProperty.call(overrides, def.id)) {
    const ov = overrides[def.id];
    if (ov === null || ov === "") return [];
    return [ov];
  }
  const byPlatform = def.defaultKeybindings?.[platform];
  if (byPlatform && byPlatform.length > 0) return [...byPlatform];
  const fallback = def.defaultKeybindings?.default;
  if (fallback && fallback.length > 0) return [...fallback];
  return [];
}

/** Detect keybinding conflicts across a set of registered commands on `platform`. */
export function detectKeybindingConflicts(
  commands: readonly CommandDefinition[],
  overrides: KeybindingOverrideMap | undefined,
  platform: CommandPlatform
): KeybindingConflict[] {
  const byNorm = new Map<string, Array<{ cmd: CommandDefinition; raw: string }>>();
  for (const cmd of commands) {
    const chords = resolveCommandKeybindings(cmd, overrides, platform);
    for (const raw of chords) {
      const norm = normalizeChord(raw, platform);
      if (!norm) continue;
      const list = byNorm.get(norm);
      if (list) list.push({ cmd, raw });
      else byNorm.set(norm, [{ cmd, raw }]);
    }
  }

  const conflicts: KeybindingConflict[] = [];
  for (const [norm, entries] of byNorm.entries()) {
    if (entries.length < 2) continue;
    for (let i = 0; i < entries.length; i++) {
      for (let j = i + 1; j < entries.length; j++) {
        const a = entries[i];
        const b = entries[j];
        if (a.cmd.id === b.cmd.id) continue;
        conflicts.push({
          chord: a.raw,
          normalizedChord: norm,
          commandA: a.cmd.id,
          commandB: b.cmd.id,
          scopesOverlap: whenScopesOverlap(a.cmd.when, b.cmd.when),
        });
      }
    }
  }
  return conflicts;
}

export interface ShortcutCandidateCheck {
  valid: boolean;
  reserved: ReservedShortcutCheck;
  conflicts: Array<{
    commandId: CommandId;
    titleKey: string;
    scopesOverlap: boolean;
  }>;
  /** "Keep both" is only allowed when every conflicting command has a disjoint scope. */
  canKeepBoth: boolean;
}

/** Evaluate a candidate shortcut for a command before applying in the keybinding editor. */
export function checkShortcutCandidate(
  targetId: CommandId,
  candidateChord: string,
  commands: readonly CommandDefinition[],
  overrides: KeybindingOverrideMap | undefined,
  platform: CommandPlatform,
  options?: { isProduction?: boolean }
): ShortcutCandidateCheck {
  const target = commands.find((c) => c.id === targetId);
  const norm = normalizeChord(candidateChord, platform);
  if (!norm) {
    return { valid: false, reserved: { reserved: false }, conflicts: [], canKeepBoth: false };
  }

  const reserved = isReservedShortcut(candidateChord, platform, options);
  const conflicts: ShortcutCandidateCheck["conflicts"] = [];
  for (const cmd of commands) {
    if (cmd.id === targetId) continue;
    const chords = resolveCommandKeybindings(cmd, overrides, platform);
    if (chords.some((c) => normalizeChord(c, platform) === norm)) {
      conflicts.push({
        commandId: cmd.id,
        titleKey: cmd.titleKey,
        scopesOverlap: whenScopesOverlap(target?.when, cmd.when),
      });
    }
  }

  const canKeepBoth = conflicts.length > 0 && conflicts.every((c) => !c.scopesOverlap);
  return { valid: true, reserved, conflicts, canKeepBoth };
}

export interface KeybindingDispatchOptions {
  textInputFocused?: boolean;
  isVisible?: (cmd: CommandDefinition, ctx: CommandContext) => boolean;
  isEnabled?: (cmd: CommandDefinition, ctx: CommandContext) => boolean;
}

/**
 * Find the highest-priority command matching a keyboard event in the current context.
 * - Never fires during IME composition (`event.isComposing`).
 * - Never fires while a text input has focus unless the command opts in (`allowInTextInput` or `when.textInputFocused === true`).
 * - Never fires on key repeat for destructive (`mutates === "disk"`) or `allowRepeat === false` commands.
 */
export function resolveKeybindingDispatch(
  event: KeyboardEventLike,
  ctx: CommandContext,
  commands: readonly CommandDefinition[],
  overrides: KeybindingOverrideMap | undefined,
  options?: KeybindingDispatchOptions
): CommandDefinition | null {
  if (event.isComposing) return null;

  const textInputFocused = Boolean(options?.textInputFocused);
  const candidates: Array<{ cmd: CommandDefinition; specificity: number; enabled: boolean }> = [];

  for (const cmd of commands) {
    if (textInputFocused && !cmd.allowInTextInput && cmd.when?.textInputFocused !== true) {
      continue;
    }
    if (event.repeat && (cmd.mutates === "disk" || cmd.allowRepeat === false)) {
      continue;
    }
    if (!matchesWhen(cmd.when, ctx, { textInputFocused })) {
      continue;
    }

    const chords = resolveCommandKeybindings(cmd, overrides, ctx.platform);
    if (chords.length === 0) continue;

    let matched = false;
    for (const raw of chords) {
      const parsed = parseChord(raw, ctx.platform);
      if (parsed && matchesKeyEvent(parsed, event)) {
        matched = true;
        break;
      }
    }
    if (!matched) continue;

    const visible = options?.isVisible
      ? options.isVisible(cmd, ctx)
      : cmd.visible
        ? cmd.visible(ctx)
        : true;
    if (!visible) continue;

    const enabled = options?.isEnabled
      ? options.isEnabled(cmd, ctx)
      : cmd.enabled
        ? cmd.enabled(ctx) === true
        : true;

    candidates.push({
      cmd,
      specificity: whenSpecificity(cmd.when),
      enabled,
    });
  }

  if (candidates.length === 0) return null;

  candidates.sort((a, b) => {
    // Higher specificity first, then enabled over disabled so a view-specific enabled shortcut wins over a global fallback.
    if (b.specificity !== a.specificity) return b.specificity - a.specificity;
    if (a.enabled !== b.enabled) return a.enabled ? -1 : 1;
    return 0;
  });

  // If the highest-specificity candidate is disabled and there is an enabled fallback with lower specificity
  // (e.g. merge.takeLeft disabled when no segment active, falling back to nav.back), pick the first enabled candidate.
  const firstEnabled = candidates.find((c) => c.enabled);
  return firstEnabled ? firstEnabled.cmd : null;
}
