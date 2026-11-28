// @ts-check
import { app, BrowserWindow, clipboard, dialog, ipcMain, Menu, nativeTheme, screen, session, shell } from "electron";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import {
  assertAuthorizedIpcSender,
  createAppUrlMatcher,
  createDesktopFsHandler,
} from "./fsIpc.mjs";
import {
  clampWindowBounds,
  readWindowState,
  WINDOW_STATE_VERSION,
  writeWindowState,
} from "./windowState.mjs";
import { buildElectronMenuTemplate } from "./menuBuilder.mjs";
import { buildLaunchPayload, MAX_LAUNCH_INPUTS, parseLaunchArgv, PROTOCOL } from "./launch.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));

// Only honoured in unpackaged (development) runs, so a packaged app can
// never be pointed at a remote page through the environment.
const DEV_SERVER_URL = app.isPackaged ? undefined : process.env.VITE_DEV_SERVER_URL;
const INDEX_HTML = path.join(__dirname, "..", "dist", "index.html");
const INDEX_URL = pathToFileURL(INDEX_HTML).href;

/**
 * Renderer permissions the app actually uses. Electron grants every
 * permission (camera, mic, geolocation, notifications…) by default.
 * "fileSystem" backs the File System Access API pickers and write grants.
 */
const ALLOWED_PERMISSIONS = new Set([
  "fileSystem",
  "clipboard-read",
  "clipboard-sanitized-write",
]);

/**
 * In-memory two-entry clipboard history (Electron only; never persisted to disk).
 * Sampled only on explicit user gestures (`Compare with Clipboard` menu action or
 * `clipboard:history` IPC call) — never polled in the background.
 */
/** @type {string[]} */
const clipboardHistory = [];

function sampleClipboardHistory() {
  try {
    const text = clipboard.readText();
    if (!text) return;
    if (clipboardHistory[0] === text) return;
    clipboardHistory.unshift(text);
    if (clipboardHistory.length > 2) clipboardHistory.length = 2;
  } catch {
    // Ignore clipboard read errors in headless/locked environments.
  }
}

/** @param {"find" | "goto" | "compare-clipboard" | "open-settings" | "toggle-focus-mode" | "reset-layout" | "new-comparison" | "compare-with" | "file-info"} action */
function sendMenuAction(action) {
  const target = BrowserWindow.getFocusedWindow() ?? mainWindow;
  if (target && !target.isDestroyed()) {
    target.webContents.send("menu:action", action);
  }
}

/**
 * Dispatch a menu command back to the renderer.
 * Preserves clipboard sampling on `file.compareClipboard` and maintains compatibility
 * with the legacy `menu:action` channel for core actions.
 *
 * @param {string} commandId
 * @param {Record<string, unknown>=} args
 */
function sendMenuCommand(commandId, args) {
  if (commandId === "file.compareClipboard") {
    sampleClipboardHistory();
  }
  const target = BrowserWindow.getFocusedWindow() ?? mainWindow;
  if (!target || target.isDestroyed()) return;
  target.webContents.send("menu:command", { commandId, ...(args ? { args } : {}) });
}

/**
 * True when `url` is the app itself — same dev-server origin, or our own index.html.
 */
const isAppUrl = createAppUrlMatcher({
  devServerUrl: DEV_SERVER_URL,
  indexUrl: INDEX_URL,
});

/** @param {string} url */
function openExternalSafely(url) {
  try {
    const { protocol } = new URL(url);
    if (protocol === "https:" || protocol === "http:") void shell.openExternal(url);
  } catch {
    // Malformed URL: ignore.
  }
}

/** File extensions the report exporter writes; the only ones `tc:report:openSaved` may open. */
const REPORT_OPEN_EXTENSIONS = new Set([".html", ".htm", ".txt", ".md", ".csv", ".json"]);

/** @type {BrowserWindow | null} */
let mainWindow = null;
const desktopFs = createDesktopFsHandler({
  trashItem: (absPath) => shell.trashItem(absPath),
});

/**
 * Launch requests (argv, `open-file`, `twincraft://`, second instance) wait here
 * until the renderer has mounted and drained them (#28).
 * @type {Array<import("./launch.mjs").LaunchPayload>}
 */
const pendingLaunches = [];
let launchReady = false;
const MAX_PENDING_LAUNCHES = 20;

/** @param {import("./launch.mjs").LaunchPayload} payload */
function deliverLaunch(payload) {
  const win = mainWindow;
  if (win && !win.isDestroyed()) {
    if (win.isMinimized()) win.restore();
    win.focus();
    if (launchReady) {
      win.webContents.send("launch:request", payload);
      return;
    }
  }
  if (pendingLaunches.length < MAX_PENDING_LAUNCHES) pendingLaunches.push(payload);
}

/**
 * @param {{ source: "argv" | "open-file" | "url"; paths?: string[]; urls?: string[]; options?: object; errors?: string[]; cwd?: string }} args
 */
async function handleLaunch(args) {
  try {
    const payload = await buildLaunchPayload({
      ...args,
      cwd: args.cwd || process.cwd(),
      registerRoot: desktopFs.registerRoot,
    });
    if (payload) deliverLaunch(payload);
  } catch {
    // A bad launch request must never crash the app.
  }
}

/**
 * @param {readonly string[]} argv
 * @param {string} cwd
 */
function handleArgv(argv, cwd) {
  const parsed = parseLaunchArgv(argv, { defaultApp: Boolean(process.defaultApp) });
  if (parsed.paths.length === 0 && parsed.urls.length === 0 && parsed.errors.length === 0) return;
  void handleLaunch({ source: "argv", ...parsed, cwd });
}

function registerLaunchIpc() {
  ipcMain.handle("launch:drain", (event) => {
    assertAuthorizedIpcSender(event, isAppUrl);
    launchReady = true;
    return pendingLaunches.splice(0, pendingLaunches.length);
  });

  // Paths come from the preload's `webUtils.getPathForFile`, which only resolves real OS-backed files.
  ipcMain.handle("launch:drop", async (event, paths) => {
    assertAuthorizedIpcSender(event, isAppUrl);
    if (!Array.isArray(paths) || paths.length === 0 || paths.length > MAX_LAUNCH_INPUTS) return null;
    const clean = paths.filter((p) => typeof p === "string" && p.length > 0 && path.isAbsolute(p));
    return buildLaunchPayload({
      source: "drop",
      paths: clean,
      cwd: process.cwd(),
      registerRoot: desktopFs.registerRoot,
    });
  });

  ipcMain.handle("os:getProtocolHandler", (event) => {
    assertAuthorizedIpcSender(event, isAppUrl);
    return app.isDefaultProtocolClient(PROTOCOL);
  });

  ipcMain.handle("os:setProtocolHandler", (event, enabled) => {
    assertAuthorizedIpcSender(event, isAppUrl);
    if (enabled === true) {
      if (process.defaultApp && process.argv[1]) {
        app.setAsDefaultProtocolClient(PROTOCOL, process.execPath, [path.resolve(process.argv[1])]);
      } else {
        app.setAsDefaultProtocolClient(PROTOCOL);
      }
    } else {
      app.removeAsDefaultProtocolClient(PROTOCOL);
    }
    return app.isDefaultProtocolClient(PROTOCOL);
  });
}

function registerFsIpc() {
  ipcMain.handle("tc:fs:pickFile", async (event, opts) => {
    assertAuthorizedIpcSender(event, isAppUrl);
    const title = typeof opts?.title === "string" ? opts.title : "Select file";
    const res = mainWindow
      ? await dialog.showOpenDialog(mainWindow, { title, properties: ["openFile"] })
      : await dialog.showOpenDialog({ title, properties: ["openFile"] });
    if (res.canceled || res.filePaths.length === 0) return null;
    return desktopFs.registerRoot(res.filePaths[0], "file");
  });

  ipcMain.handle("tc:fs:pickFolder", async (event, opts) => {
    assertAuthorizedIpcSender(event, isAppUrl);
    const title = typeof opts?.title === "string" ? opts.title : "Select folder";
    const res = mainWindow
      ? await dialog.showOpenDialog(mainWindow, { title, properties: ["openDirectory"] })
      : await dialog.showOpenDialog({ title, properties: ["openDirectory"] });
    if (res.canceled || res.filePaths.length === 0) return null;
    return desktopFs.registerRoot(res.filePaths[0], "dir");
  });

  ipcMain.handle("tc:fs:pickSave", async (event, opts) => {
    assertAuthorizedIpcSender(event, isAppUrl);
    const title = typeof opts?.title === "string" ? opts.title : "Save file";
    const defaultPath =
      typeof opts?.defaultPath === "string" ? path.basename(opts.defaultPath) : undefined;
    const filters = Array.isArray(opts?.filters)
      ? /** @type {Array<{ name: string; extensions: string[] }>} */ (
          opts.filters.filter(
            (/** @type {unknown} */ f) =>
              Boolean(f) &&
              typeof f === "object" &&
              typeof (/** @type {{ name?: unknown }} */ (f)).name === "string" &&
              Array.isArray((/** @type {{ extensions?: unknown }} */ (f)).extensions) &&
              /** @type {unknown[]} */ ((/** @type {{ extensions: unknown[] }} */ (f)).extensions).every(
                (ext) => typeof ext === "string"
              )
          )
        ).slice(0, 8)
      : undefined;
    const dialogOpts = {
      title,
      ...(defaultPath ? { defaultPath } : {}),
      ...(filters && filters.length > 0 ? { filters } : {}),
    };
    const res = mainWindow
      ? await dialog.showSaveDialog(mainWindow, dialogOpts)
      : await dialog.showSaveDialog(dialogOpts);
    if (res.canceled || !res.filePath) return null;
    return desktopFs.registerSaveDirectory(res.filePath);
  });

  ipcMain.handle("tc:fs:request", async (event, req) => {
    assertAuthorizedIpcSender(event, isAppUrl);
    return desktopFs.handleRequest(req);
  });

  ipcMain.handle("tc:report:openSaved", async (event, payload) => {
    assertAuthorizedIpcSender(event, isAppUrl);
    const rootId = typeof payload?.rootId === "string" ? payload.rootId : "";
    const fileName = typeof payload?.fileName === "string" ? payload.fileName : "";
    if (!rootId || !fileName) return { ok: false, error: "Invalid file reference" };
    // Never hand arbitrary files (scripts, apps, executables) to the OS opener: report formats only.
    if (!REPORT_OPEN_EXTENSIONS.has(path.extname(fileName).toLowerCase())) {
      return { ok: false, error: "Only report files can be opened" };
    }
    const absPath = await desktopFs.resolveExistingFilePath(rootId, fileName);
    const errMsg = await shell.openPath(absPath);
    return errMsg ? { ok: false, error: errMsg } : { ok: true };
  });

  ipcMain.handle("tc:report:printHtml", async (event, payload) => {
    assertAuthorizedIpcSender(event, isAppUrl);
    const html = typeof payload?.html === "string" ? payload.html : "";
    if (!html || html.length > 10 * 1024 * 1024) {
      return { ok: false, error: "Invalid report HTML payload" };
    }
    const printWin = new BrowserWindow({
      show: false,
      webPreferences: {
        sandbox: true,
        contextIsolation: true,
        nodeIntegration: false,
        javascript: false,
      },
    });
    printWin.webContents.setWindowOpenHandler(() => ({ action: "deny" }));
    printWin.webContents.on("will-navigate", (navEvent, url) => {
      if (!url.startsWith("data:text/html")) navEvent.preventDefault();
    });
    try {
      await printWin.loadURL(`data:text/html;charset=utf-8,${encodeURIComponent(html)}`);
      return await new Promise((resolve) => {
        printWin.webContents.print({}, (success, failureReason) => {
          if (!printWin.isDestroyed()) printWin.close();
          resolve(success ? { ok: true } : { ok: false, error: failureReason || "Print cancelled" });
        });
      });
    } catch (err) {
      if (!printWin.isDestroyed()) printWin.close();
      return { ok: false, error: err instanceof Error ? err.message : String(err) };
    }
  });
}

function themeBackground() {
  return nativeTheme.shouldUseDarkColors ? "#1e1e2e" : "#ffffff";
}

function windowStateFilePath() {
  return path.join(app.getPath("userData"), "window-state.json");
}

function listDisplayInfo() {
  const primaryId = screen.getPrimaryDisplay().id;
  return screen.getAllDisplays().map((d) => ({
    id: d.id,
    workArea: d.workArea,
    isPrimary: d.id === primaryId,
  }));
}

function createWindow() {
  const stateFile = windowStateFilePath();
  const saved = readWindowState(stateFile);
  const resolved = clampWindowBounds(saved, listDisplayInfo(), {
    minWidth: 940,
    minHeight: 600,
  });

  const win = new BrowserWindow({
    x: resolved.x,
    y: resolved.y,
    width: resolved.width,
    height: resolved.height,
    minWidth: 940,
    minHeight: 600,
    show: false,
    backgroundColor: themeBackground(),
    titleBarStyle: process.platform === "darwin" ? "hiddenInset" : "default",
    trafficLightPosition: { x: 12, y: 12 },
    webPreferences: {
      preload: path.join(__dirname, "preload.cjs"),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      spellcheck: false,
    },
  });

  win.webContents.on("did-start-loading", () => {
    launchReady = false;
  });

  win.once("ready-to-show", () => {
    if (resolved.isMaximized) {
      win.maximize();
    }
    if (resolved.isFullScreen) {
      win.setFullScreen(true);
    }
    win.show();
  });

  /** @type {ReturnType<typeof setTimeout> | null} */
  let saveBoundsTimer = null;
  const captureAndSaveBounds = () => {
    if (win.isDestroyed()) return;
    const normal = win.getNormalBounds();
    const display = screen.getDisplayMatching(normal);
    writeWindowState(stateFile, {
      version: WINDOW_STATE_VERSION,
      x: normal.x,
      y: normal.y,
      width: normal.width,
      height: normal.height,
      isMaximized: win.isMaximized(),
      isFullScreen: win.isFullScreen(),
      displayId: display?.id,
    });
  };
  const scheduleSaveBounds = () => {
    if (saveBoundsTimer !== null) clearTimeout(saveBoundsTimer);
    saveBoundsTimer = setTimeout(() => {
      saveBoundsTimer = null;
      captureAndSaveBounds();
    }, 250);
  };

  win.on("resize", scheduleSaveBounds);
  win.on("move", scheduleSaveBounds);
  win.on("maximize", scheduleSaveBounds);
  win.on("unmaximize", scheduleSaveBounds);
  win.on("enter-full-screen", scheduleSaveBounds);
  win.on("leave-full-screen", scheduleSaveBounds);
  win.on("close", () => {
    if (saveBoundsTimer !== null) {
      clearTimeout(saveBoundsTimer);
      saveBoundsTimer = null;
    }
    captureAndSaveBounds();
  });

  // Open external links in the user's browser, never in-app.
  win.webContents.setWindowOpenHandler(({ url }) => {
    openExternalSafely(url);
    return { action: "deny" };
  });

  // Block navigation away from the app content (in-page reloads are fine).
  win.webContents.on("will-navigate", (event, url) => {
    if (!isAppUrl(url)) {
      event.preventDefault();
      openExternalSafely(url);
    }
  });
  win.webContents.on("will-redirect", (event, url) => {
    if (!isAppUrl(url)) event.preventDefault();
  });

  if (DEV_SERVER_URL) {
    void win.loadURL(DEV_SERVER_URL);
  } else {
    void win.loadFile(INDEX_HTML);
  }

  return win;
}

function buildMenu() {
  const isMac = process.platform === "darwin";

  const template = [
    ...(isMac
      ? [
          {
            label: app.name,
            submenu: [
              { role: "about" },
              { type: "separator" },
              {
                label: "Settings…",
                accelerator: "CmdOrCtrl+,",
                click: () => sendMenuAction("open-settings"),
              },
              { type: "separator" },
              { role: "hide" },
              { role: "unhide" },
              { type: "separator" },
              { role: "quit" },
            ],
          },
        ]
      : []),
    {
      label: "File",
      submenu: [
        {
          label: "New Comparison…",
          accelerator: "CmdOrCtrl+N",
          click: () => sendMenuAction("new-comparison"),
        },
        {
          label: "Compare With…",
          click: () => sendMenuAction("compare-with"),
        },
        {
          label: "File Info…",
          accelerator: "CmdOrCtrl+I",
          click: () => sendMenuAction("file-info"),
        },
        { type: "separator" },
        {
          label: "Compare with Clipboard",
          click: () => {
            sampleClipboardHistory();
            sendMenuAction("compare-clipboard");
          },
        },
        ...(!isMac
          ? [
              { type: "separator" },
              {
                label: "Settings…",
                accelerator: "CmdOrCtrl+,",
                click: () => sendMenuAction("open-settings"),
              },
            ]
          : []),
        { type: "separator" },
        isMac ? { role: "close" } : { role: "quit" },
      ],
    },
    {
      // Edit menu with standard roles is required for clipboard shortcuts to work.
      label: "Edit",
      submenu: [
        { role: "undo" },
        { role: "redo" },
        { type: "separator" },
        { role: "cut" },
        { role: "copy" },
        { role: "paste" },
        { role: "selectAll" },
        { type: "separator" },
        {
          label: "Find",
          accelerator: "CmdOrCtrl+F",
          click: () => sendMenuAction("find"),
        },
        {
          label: "Go to Line...",
          accelerator: "CmdOrCtrl+G",
          click: () => sendMenuAction("goto"),
        },
      ],
    },
    {
      label: "View",
      submenu: [
        { role: "reload" },
        { role: "forceReload" },
        ...(app.isPackaged ? [] : [{ role: "toggleDevTools" }]),
        { type: "separator" },
        { role: "resetZoom" },
        { role: "zoomIn" },
        { role: "zoomOut" },
        { type: "separator" },
        {
          label: "Toggle Focus Mode",
          accelerator: "CmdOrCtrl+Alt+Z",
          click: () => sendMenuAction("toggle-focus-mode"),
        },
        {
          label: "Reset Layout",
          click: () => sendMenuAction("reset-layout"),
        },
        { type: "separator" },
        { role: "togglefullscreen" },
      ],
    },
    {
      label: "Window",
      submenu: [
        { role: "minimize" },
        { role: "zoom" },
        ...(isMac ? [{ type: "separator" }, { role: "front" }] : [{ role: "close" }]),
      ],
    },
  ];

  // @ts-expect-error roles/labels validated against Electron's MenuItemConstructorOptions
  Menu.setApplicationMenu(Menu.buildFromTemplate(template));
}

// Defence in depth for every web contents, including any created later.
app.on("web-contents-created", (_event, contents) => {
  contents.on("will-attach-webview", (event) => event.preventDefault());
});

// One instance: a second launch focuses the existing window instead.
const hasInstanceLock = app.requestSingleInstanceLock();
if (!hasInstanceLock) {
  app.quit();
} else {
  app.on("second-instance", (_event, argv, workingDirectory) => {
    if (mainWindow && !mainWindow.isDestroyed()) {
      if (mainWindow.isMinimized()) mainWindow.restore();
      mainWindow.focus();
    }
    handleArgv(argv, workingDirectory);
  });

  // macOS: Finder "Open With", dock drops and `open -a TwinCraft file1 file2`.
  // Registered before `ready` so early events are not lost; paths are queued.
  app.on("open-file", (event, filePath) => {
    event.preventDefault();
    void handleLaunch({ source: "open-file", paths: [filePath] });
  });
  app.on("open-url", (event, url) => {
    event.preventDefault();
    void handleLaunch({ source: "url", urls: [url] });
  });
}

// Keep window backgrounds in sync with the OS theme (registered once, not per window).
nativeTheme.on("updated", () => {
  for (const w of BrowserWindow.getAllWindows()) {
    w.setBackgroundColor(themeBackground());
  }
});

app.whenReady().then(() => {
  if (!hasInstanceLock) return;
  session.defaultSession.setPermissionRequestHandler((_wc, permission, callback) => {
    callback(ALLOWED_PERMISSIONS.has(permission));
  });

  buildMenu();
  ipcMain.on("menu:sync", (event, model) => {
    try {
      assertAuthorizedIpcSender(event, isAppUrl);
    } catch {
      return;
    }
    const template = buildElectronMenuTemplate(model, {
      appName: app.name,
      isPackaged: app.isPackaged,
      onCommand: (commandId, args) => sendMenuCommand(commandId, args),
    });
    if (template) {
      Menu.setApplicationMenu(Menu.buildFromTemplate(template));
    }
  });
  ipcMain.handle("i18n:getLocale", (event) => {
    assertAuthorizedIpcSender(event, isAppUrl);
    return app.getLocale();
  });
  ipcMain.on("i18n:syncLocale", (event, payload) => {
    try {
      assertAuthorizedIpcSender(event, isAppUrl);
    } catch {
      return;
    }
    if (!payload || typeof payload !== "object") return;
    const p = /** @type {{ appName?: unknown; aboutDescription?: unknown }} */ (payload);
    const appName = typeof p.appName === "string" ? p.appName.slice(0, 64) : app.name;
    if (mainWindow && !mainWindow.isDestroyed() && appName) {
      mainWindow.setTitle(appName);
    }
    if (typeof app.setAboutPanelOptions === "function") {
      try {
        app.setAboutPanelOptions({
          applicationName: appName || app.name,
          applicationVersion: app.getVersion(),
          ...(typeof p.aboutDescription === "string" && p.aboutDescription.length > 0
            ? { comments: p.aboutDescription.slice(0, 256) }
            : {}),
        });
      } catch {
        // Ignore on platforms without About panel support.
      }
    }
  });
  ipcMain.handle("clipboard:history", () => {
    sampleClipboardHistory();
    return [...clipboardHistory];
  });
  registerFsIpc();
  registerLaunchIpc();
  mainWindow = createWindow();
  handleArgv(process.argv, process.cwd());

  app.on("activate", () => {
    if (BrowserWindow.getAllWindows().length === 0) {
      mainWindow = createWindow();
    }
  });
});

app.on("before-quit", () => {
  void desktopFs.dispose();
});

app.on("window-all-closed", () => {
  if (process.platform !== "darwin") {
    app.quit();
  }
});
