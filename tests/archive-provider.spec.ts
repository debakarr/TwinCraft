import { test, expect } from "@playwright/test";
import { mockDirectoryPicker } from "./helpers";

/** Build a valid stored ZIP byte array synchronously for E2E test fixtures. */
function makeStoredZip(entries: Array<{ name: string; data: Uint8Array | string }>): number[] {
  const enc = new TextEncoder();
  const crcTable = new Uint32Array(256);
  for (let i = 0; i < 256; i++) {
    let c = i;
    for (let k = 0; k < 8; k++) c = (c & 1) !== 0 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    crcTable[i] = c >>> 0;
  }
  const crc32 = (b: Uint8Array) => {
    let c = 0xffffffff;
    for (let i = 0; i < b.byteLength; i++) c = crcTable[(c ^ b[i]) & 0xff] ^ (c >>> 8);
    return (c ^ 0xffffffff) >>> 0;
  };

  const parts: Uint8Array[] = [];
  const cds: Uint8Array[] = [];
  let offset = 0;

  for (const e of entries) {
    const nameBytes = enc.encode(e.name);
    const data = typeof e.data === "string" ? enc.encode(e.data) : e.data;
    const c = crc32(data);

    const lfh = new Uint8Array(30 + nameBytes.byteLength);
    const lv = new DataView(lfh.buffer);
    lv.setUint32(0, 0x04034b50, true);
    lv.setUint16(4, 20, true);
    lv.setUint16(6, 0x0800, true);
    lv.setUint16(8, 0, true);
    lv.setUint16(12, 0x5821, true);
    lv.setUint32(14, c, true);
    lv.setUint32(18, data.byteLength, true);
    lv.setUint32(22, data.byteLength, true);
    lv.setUint16(26, nameBytes.byteLength, true);
    lfh.set(nameBytes, 30);

    const cd = new Uint8Array(46 + nameBytes.byteLength);
    const cv = new DataView(cd.buffer);
    cv.setUint32(0, 0x02014b50, true);
    cv.setUint16(4, (3 << 8) | 20, true);
    cv.setUint16(6, 20, true);
    cv.setUint16(8, 0x0800, true);
    cv.setUint16(10, 0, true);
    cv.setUint16(14, 0x5821, true);
    cv.setUint32(16, c, true);
    cv.setUint32(20, data.byteLength, true);
    cv.setUint32(24, data.byteLength, true);
    cv.setUint16(28, nameBytes.byteLength, true);
    cv.setUint32(38, (0o100644 << 16) >>> 0, true);
    cv.setUint32(42, offset, true);
    cd.set(nameBytes, 46);

    parts.push(lfh, data);
    offset += lfh.byteLength + data.byteLength;
    cds.push(cd);
  }

  const cdOffset = offset;
  let cdSize = 0;
  for (const cd of cds) cdSize += cd.byteLength;
  const eocd = new Uint8Array(22);
  const ev = new DataView(eocd.buffer);
  ev.setUint32(0, 0x06054b50, true);
  ev.setUint16(8, entries.length, true);
  ev.setUint16(10, entries.length, true);
  ev.setUint32(12, cdSize, true);
  ev.setUint32(16, cdOffset, true);

  const all = [...parts, ...cds, eocd];
  const out: number[] = [];
  for (const a of all) for (let i = 0; i < a.byteLength; i++) out.push(a[i]);
  return out;
}

test.describe("Archive provider UI workflows (#16)", () => {
  test("compares two ZIPs entry-by-entry, opens Text Compare inside ZIP, and drills into nested ZIP", async ({
    page,
  }) => {
    const innerLeft = new Uint8Array(
      makeStoredZip([{ name: "deep.txt", data: "nested left line\nshared\n" }])
    );
    const innerRight = new Uint8Array(
      makeStoredZip([{ name: "deep.txt", data: "nested right line\nshared\n" }])
    );

    const leftZip = makeStoredZip([
      { name: "same.txt", data: "identical line\n" },
      { name: "src/app.ts", data: "export const version = 1;\n" },
      { name: "only-left.txt", data: "left only\n" },
      { name: "inner.zip", data: innerLeft },
    ]);
    const rightZip = makeStoredZip([
      { name: "same.txt", data: "identical line\n" },
      { name: "src/app.ts", data: "export const version = 2;\n" },
      { name: "only-right.txt", data: "right only\n" },
      { name: "inner.zip", data: innerRight },
    ]);

    await mockDirectoryPicker(page, [
      { name: "left-release", files: { "bundle.zip": leftZip } },
      { name: "right-release", files: { "bundle.zip": rightZip } },
    ]);

    await page.goto("/");
    await page.getByRole("button", { name: /Folder Compare/ }).click();
    await page.locator("button[title='Browse...']").first().click();
    await page.locator("button[title='Browse...']").nth(1).click();
    await page.getByRole("button", { name: "Compare", exact: true }).click();
    await expect(page.locator('[data-row="bundle.zip"][data-side="left"]')).toBeVisible({
      timeout: 10000,
    });

    // Double-click bundle.zip -> opens Archive Compare with read-only lock badge and change summary
    await page.locator('[data-row="bundle.zip"][data-side="left"]').dblclick();
    await expect(page.locator('[data-view-kind="archive"]')).toBeVisible({ timeout: 10000 });
    await expect(page.getByTestId("archive-readonly-badge")).toContainText("Read-only archive");
    await expect(page.getByTestId("archive-change-summary")).toContainText("changed");

    // Verify entries from the ZIP are listed
    await expect(page.locator('[data-archive-row="src/app.ts"]')).toBeVisible();
    await expect(page.locator('[data-archive-row="same.txt"]')).toBeVisible();
    await expect(page.locator('[data-archive-row="inner.zip"]')).toBeVisible();

    // Double-click src/app.ts inside ZIP -> opens Text Compare directly without extracting to disk!
    await page.locator('[data-archive-row="src/app.ts"]').dblclick();
    await expect(page.locator("text=/Modified:/")).toBeVisible({ timeout: 10000 });
    await expect(page.getByText("export const version = 1;")).toBeVisible();
    await expect(page.getByText("export const version = 2;")).toBeVisible();

    // Back -> Archive Compare, then drill into nested inner.zip (2 levels deep!)
    await page.locator("button[title^='Back']").click();
    await expect(page.locator('[data-archive-row="inner.zip"]')).toBeVisible({ timeout: 10000 });
    await page.locator('[data-archive-row="inner.zip"]').dblclick();

    await expect(page.locator('[data-archive-row="deep.txt"]')).toBeVisible({ timeout: 10000 });
    await page.locator('[data-archive-row="deep.txt"]').dblclick();
    await expect(page.locator("text=/Modified:/")).toBeVisible({ timeout: 10000 });
    await expect(page.getByText("nested left line")).toBeVisible();
    await expect(page.getByText("nested right line")).toBeVisible();
  });

  test("persists Archive Settings ('ask' behavior) and supports Open as Folder Compare", async ({
    page,
  }) => {
    const zipA = makeStoredZip([{ name: "note.txt", data: "alpha" }]);
    const zipB = makeStoredZip([{ name: "note.txt", data: "beta" }]);

    await mockDirectoryPicker(page, [
      { name: "left-dir", files: { "pack.zip": zipA } },
      { name: "right-dir", files: { "pack.zip": zipB } },
    ]);

    await page.goto("/");
    await page.getByRole("button", { name: /Folder Compare/ }).click();
    await page.locator("button[title='Browse...']").first().click();
    await page.locator("button[title='Browse...']").nth(1).click();
    await page.getByRole("button", { name: "Compare", exact: true }).click();

    // Open archive -> toggle Archive Settings -> set ZIP to "ask"
    await page.locator('[data-row="pack.zip"][data-side="left"]').dblclick();
    await expect(page.locator('[data-view-kind="archive"]')).toBeVisible({ timeout: 10000 });

    await page.getByRole("button", { name: /Archive Settings/ }).click();
    await expect(page.getByTestId("archive-settings-panel")).toBeVisible();
    await page.getByLabel("ZIP (.zip) open behavior").selectOption("ask");

    // Open as Folder Compare directly from Archive Compare -> shows archive read-only lock badge
    await page.getByRole("button", { name: /Open as Folder/ }).click();
    await expect(page.getByTestId("folder-archive-lock-badge")).toBeVisible({ timeout: 10000 });
    await expect(page.locator('[data-row="note.txt"][data-side="left"]')).toBeVisible();

    // Back twice -> original Folder Compare -> double-click pack.zip now prompts "ask" dialog!
    await page.locator("button[title^='Back']").click();
    await page.locator("button[title^='Back']").click();
    await expect(page.locator('[data-row="pack.zip"][data-side="left"]')).toBeVisible({
      timeout: 10000,
    });
    await page.locator('[data-row="pack.zip"][data-side="left"]').dblclick();
    await expect(page.getByTestId("archive-ask-dialog")).toBeVisible({ timeout: 10000 });
    await page.getByRole("button", { name: "Treat as file", exact: true }).click();
    await expect(page.locator('[data-view-kind="hex"]')).toBeVisible({ timeout: 10000 });
  });

  test("shows extract overwrite confirmation dialog (Skip / Overwrite / Cancel) on destination conflict", async ({
    page,
  }) => {
    const zipA = makeStoredZip([
      { name: "keep.txt", data: "archive keep" },
      { name: "fresh.txt", data: "archive fresh" },
    ]);
    const zipB = makeStoredZip([
      { name: "keep.txt", data: "archive keep" },
      { name: "fresh.txt", data: "archive fresh" },
    ]);

    await page.addInitScript(
      ({ zipBytesA, zipBytesB }) => {
        type MockFileNode = { kind: "file"; data: Uint8Array };
        type MockDirNode = { kind: "directory"; children: Map<string, MockFileNode | MockDirNode> };

        const makeFileHandle = (name: string, node: MockFileNode) => ({
          kind: "file" as const,
          name,
          async getFile() {
            const copy = new Uint8Array(node.data.byteLength);
            copy.set(node.data);
            return new File([copy], name);
          },
          async createWritable() {
            const chunks: Uint8Array[] = [];
            return {
              async write(chunk: Uint8Array | Blob | string) {
                if (chunk instanceof Uint8Array) chunks.push(chunk.slice());
                else if (typeof chunk === "string") chunks.push(new TextEncoder().encode(chunk));
                else chunks.push(new Uint8Array(await chunk.arrayBuffer()));
              },
              async close() {
                const total = chunks.reduce((s, c) => s + c.byteLength, 0);
                const merged = new Uint8Array(total);
                let off = 0;
                for (const c of chunks) {
                  merged.set(c, off);
                  off += c.byteLength;
                }
                node.data = merged;
              },
              async abort() {},
            };
          },
        });

        const makeDirHandle = (name: string, dir: MockDirNode): unknown => ({
          kind: "directory" as const,
          name,
          async *entries() {
            for (const [k, v] of dir.children) {
              yield [k, v.kind === "directory" ? makeDirHandle(k, v) : makeFileHandle(k, v)];
            }
          },
          async getFileHandle(childName: string, opts?: { create?: boolean }) {
            let child = dir.children.get(childName);
            if (!child && opts?.create) {
              child = { kind: "file", data: new Uint8Array(0) };
              dir.children.set(childName, child);
            }
            if (!child) throw new DOMException(childName, "NotFoundError");
            if (child.kind !== "file") throw new DOMException("Is dir", "TypeMismatchError");
            return makeFileHandle(childName, child);
          },
          async getDirectoryHandle(childName: string, opts?: { create?: boolean }) {
            let child = dir.children.get(childName);
            if (!child && opts?.create) {
              child = { kind: "directory", children: new Map() };
              dir.children.set(childName, child);
            }
            if (!child) throw new DOMException(childName, "NotFoundError");
            if (child.kind !== "directory") throw new DOMException("Not dir", "TypeMismatchError");
            return makeDirHandle(childName, child);
          },
          async removeEntry(childName: string) {
            if (!dir.children.delete(childName)) throw new DOMException(childName, "NotFoundError");
          },
        });

        const destTree: MockDirNode = {
          kind: "directory",
          children: new Map([
            ["keep.txt", { kind: "file", data: new TextEncoder().encode("original user file") }],
          ]),
        };
        (window as unknown as Record<string, unknown>).__destTree = destTree;

        const queue = [
          makeDirHandle("left-src", {
            kind: "directory",
            children: new Map([["bundle.zip", { kind: "file", data: new Uint8Array(zipBytesA) }]]),
          }),
          makeDirHandle("right-src", {
            kind: "directory",
            children: new Map([["bundle.zip", { kind: "file", data: new Uint8Array(zipBytesB) }]]),
          }),
          makeDirHandle("extract-dest", destTree),
        ];

        (window as unknown as Record<string, unknown>).showDirectoryPicker = async () => {
          const next = queue.shift();
          if (!next) throw new Error("Directory queue exhausted");
          return next;
        };
      },
      { zipBytesA: zipA, zipBytesB: zipB }
    );

    await page.goto("/");
    await page.getByRole("button", { name: /Folder Compare/ }).click();
    await page.locator("button[title='Browse...']").first().click();
    await page.locator("button[title='Browse...']").nth(1).click();
    await page.getByRole("button", { name: "Compare", exact: true }).click();
    await page.locator('[data-row="bundle.zip"][data-side="left"]').dblclick();
    await expect(page.locator('[data-view-kind="archive"]')).toBeVisible({ timeout: 10000 });

    // Click Extract… -> picks extract-dest which already contains keep.txt -> conflict dialog appears!
    await page.getByRole("button", { name: /Extract…/ }).click();
    const dialog = page.getByTestId("extract-conflict-dialog");
    await expect(dialog).toBeVisible({ timeout: 10000 });
    await expect(dialog).toContainText("1 conflicting file(s)");
    await expect(dialog).toContainText("keep.txt");

    // Choose Skip -> fresh.txt extracted, keep.txt preserves original user bytes
    await dialog.getByRole("button", { name: "Skip", exact: true }).click();
    await expect(page.locator("text=/Extracted 1 file\\(s\\), skipped 1 existing/")).toBeVisible({
      timeout: 10000,
    });

    const destContents = await page.evaluate(() => {
      const tree = (window as unknown as { __destTree: { children: Map<string, { data: Uint8Array }> } })
        .__destTree;
      const dec = new TextDecoder();
      return {
        keep: dec.decode(tree.children.get("keep.txt")!.data),
        fresh: dec.decode(tree.children.get("fresh.txt")!.data),
      };
    });
    expect(destContents).toEqual({
      keep: "original user file",
      fresh: "archive fresh",
    });
  });
});
