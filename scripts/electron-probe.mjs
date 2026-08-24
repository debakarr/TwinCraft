import { _electron } from "@playwright/test";
import { createRequire } from "node:module";
import path from "node:path";

const require = createRequire(import.meta.url);
const electronExe = path.join(
  path.dirname(require.resolve("electron")),
  "dist",
  "electron"
);

const app = await _electron.launch({
  args: ["--no-sandbox", "--disable-gpu", "--disable-dev-shm-usage", "."],
  executablePath: electronExe,
  env: { ...process.env, DISPLAY: process.env.DISPLAY || ":99" },
});
const win = await app.firstWindow();
await win.waitForSelector(".app-drag", { timeout: 15000 });

const result = await win.evaluate(() => {
  const drag = document.querySelector(".app-drag");
  const rootDiv = document.querySelector(".bg-bc-bg");
  const cs = (el) => (el ? getComputedStyle(el) : null);
  return {
    htmlClass: document.documentElement.className,
    dragExists: !!drag,
    dragAppRegion: cs(drag)?.getPropertyValue("-webkit-app-region") ?? "n/a",
    rootBgLight: cs(rootDiv)?.backgroundColor,
    bodyBgLight: cs(document.body).backgroundColor,
    // flip to dark the same way ThemeProvider does
    rootBgDark: (document.documentElement.classList.add("dark"), cs(rootDiv)?.backgroundColor),
    bodyBgDark: cs(document.body).backgroundColor,
  };
});
console.log(JSON.stringify(result, null, 2));

await win.click('button[title="Toggle theme"]');
console.log("html class after toggle:", await win.evaluate(() => document.documentElement.className));
await app.close();
