// @ts-check
import { app, BrowserWindow, Menu, nativeTheme, session, shell } from "electron";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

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
const ALLOWED_PERMISSIONS = new Set(["fileSystem", "clipboard-sanitized-write"]);

/**
 * True when `url` is the app itself — same dev-server origin, or our own index.html.
 * @param {string} url
 */
function isAppUrl(url) {
  try {
    const u = new URL(url);
    if (DEV_SERVER_URL) return u.origin === new URL(DEV_SERVER_URL).origin;
    u.hash = "";
    u.search = "";
    return u.href === INDEX_URL;
  } catch {
    return false;
  }
}

/** @param {string} url */
function openExternalSafely(url) {
  try {
    const { protocol } = new URL(url);
    if (protocol === "https:" || protocol === "http:") void shell.openExternal(url);
  } catch {
    // Malformed URL: ignore.
  }
}

/** @type {BrowserWindow | null} */
let mainWindow = null;

function themeBackground() {
  return nativeTheme.shouldUseDarkColors ? "#1e1e2e" : "#ffffff";
}

function createWindow() {
  const win = new BrowserWindow({
    width: 1280,
    height: 800,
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

  win.once("ready-to-show", () => win.show());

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
      submenu: [isMac ? { role: "close" } : { role: "quit" }],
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
        { role: "find" },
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
  app.on("second-instance", () => {
    if (!mainWindow || mainWindow.isDestroyed()) return;
    if (mainWindow.isMinimized()) mainWindow.restore();
    mainWindow.focus();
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
  mainWindow = createWindow();

  app.on("activate", () => {
    if (BrowserWindow.getAllWindows().length === 0) {
      mainWindow = createWindow();
    }
  });
});

app.on("window-all-closed", () => {
  if (process.platform !== "darwin") {
    app.quit();
  }
});
