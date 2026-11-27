// @ts-check

const ALLOWED_ROLES = new Set([
  "about",
  "services",
  "hide",
  "hideOthers",
  "unhide",
  "quit",
  "undo",
  "redo",
  "cut",
  "copy",
  "paste",
  "selectAll",
  "reload",
  "forceReload",
  "toggleDevTools",
  "resetZoom",
  "zoomIn",
  "zoomOut",
  "togglefullscreen",
  "minimize",
  "zoom",
  "front",
  "close",
]);

const MAX_DEPTH = 4;
const MAX_ITEMS_PER_MENU = 100;
const MAX_MENUS = 16;

/**
 * @typedef {{
 *   kind: "command";
 *   id?: string;
 *   commandId: string;
 *   label: string;
 *   accelerator?: string;
 *   enabled?: boolean;
 *   checked?: boolean;
 *   args?: Record<string, unknown>;
 * } | {
 *   kind: "separator";
 *   id?: string;
 * } | {
 *   kind: "role";
 *   id?: string;
 *   role: string;
 *   label?: string;
 * } | {
 *   kind: "submenu";
 *   id?: string;
 *   label: string;
 *   items: SerializedMenuItem[];
 * }} SerializedMenuItem
 *
 * @typedef {{ id: string; label: string; items: SerializedMenuItem[] }} SerializedMenuSection
 * @typedef {{ platform?: string; menus: SerializedMenuSection[] }} SerializedMenuBarModel
 */

/**
 * Validate and convert a renderer-provided `MenuBarModel` into an Electron
 * `MenuItemConstructorOptions[]` template. The renderer stays the single source
 * of truth; Electron main only validates and renders.
 *
 * @param {unknown} rawModel
 * @param {{
 *   appName: string;
 *   isPackaged: boolean;
 *   onCommand: (commandId: string, args?: Record<string, unknown>) => void;
 * }} opts
 * @returns {Array<Record<string, unknown>> | null}
 */
export function buildElectronMenuTemplate(rawModel, opts) {
  if (!rawModel || typeof rawModel !== "object" || Array.isArray(rawModel)) {
    return null;
  }
  const model = /** @type {{ menus?: unknown }} */ (rawModel);
  if (!Array.isArray(model.menus) || model.menus.length === 0) {
    return null;
  }

  /**
   * @param {unknown} items
   * @param {number} depth
   * @returns {Array<Record<string, unknown>>}
   */
  const convertItems = (items, depth) => {
    if (!Array.isArray(items) || depth > MAX_DEPTH) return [];
    /** @type {Array<Record<string, unknown>>} */
    const out = [];
    const limit = Math.min(items.length, MAX_ITEMS_PER_MENU);

    for (let i = 0; i < limit; i++) {
      const entry = items[i];
      if (!entry || typeof entry !== "object" || Array.isArray(entry)) continue;
      const item = /** @type {Record<string, unknown>} */ (entry);

      if (item.kind === "separator") {
        out.push({ type: "separator" });
        continue;
      }

      if (item.kind === "role" && typeof item.role === "string") {
        if (!ALLOWED_ROLES.has(item.role)) continue;
        if (item.role === "toggleDevTools" && opts.isPackaged) continue;
        /** @type {Record<string, unknown>} */
        const roleOption = { role: item.role };
        if (typeof item.label === "string" && item.label.trim().length > 0) {
          roleOption.label = item.label.slice(0, 128);
        }
        out.push(roleOption);
        continue;
      }

      if (item.kind === "submenu" && typeof item.label === "string") {
        const sub = convertItems(item.items, depth + 1);
        out.push({
          label: item.label.slice(0, 128),
          submenu: sub,
        });
        continue;
      }

      if (
        item.kind === "command" &&
        typeof item.commandId === "string" &&
        typeof item.label === "string"
      ) {
        const commandId = item.commandId.slice(0, 128);
        const rawArgs =
          item.args && typeof item.args === "object" && !Array.isArray(item.args)
            ? /** @type {Record<string, unknown>} */ (item.args)
            : undefined;

        /** @type {Record<string, unknown>} */
        const option = {
          label: item.label.slice(0, 128),
          enabled: item.enabled !== false,
          click: () => opts.onCommand(commandId, rawArgs),
        };
        if (typeof item.accelerator === "string" && item.accelerator.length <= 64) {
          option.accelerator = item.accelerator;
        }
        if (typeof item.checked === "boolean") {
          option.type = "checkbox";
          option.checked = item.checked;
        }
        out.push(option);
      }
    }
    return out;
  };

  /** @type {Array<Record<string, unknown>>} */
  const template = [];
  const menuLimit = Math.min(model.menus.length, MAX_MENUS);
  for (let i = 0; i < menuLimit; i++) {
    const rawSec = model.menus[i];
    if (!rawSec || typeof rawSec !== "object" || Array.isArray(rawSec)) continue;
    const sec = /** @type {Record<string, unknown>} */ (rawSec);
    if (typeof sec.label !== "string" || !Array.isArray(sec.items)) continue;
    const submenu = convertItems(sec.items, 0);
    if (submenu.length === 0) continue;
    template.push({
      label: sec.id === "app" ? opts.appName : sec.label.slice(0, 64),
      submenu,
    });
  }

  return template.length > 0 ? template : null;
}
