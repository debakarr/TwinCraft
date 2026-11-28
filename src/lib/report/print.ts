/**
 * Print helper for reports (#25): renders self-contained HTML into a hidden
 * sandboxed iframe (never printing the live app UI) or delegates to Electron's
 * isolated print window (`window.twincraftDesktop.report.printHtml`).
 */
import { sanitizeClipboardHtml } from "./clipboard";
import { renderHtml } from "./render/html";
import type { ReportDocument, ReportOptions } from "./types";

interface PrintDesktopWindow {
  twincraftDesktop?: {
    report?: {
      printHtml?: (html: string, title?: string) => Promise<{ ok: boolean; error?: string }>;
    };
  };
}

export async function printReportDocument(
  doc: ReportDocument,
  opts?: Partial<ReportOptions>
): Promise<{ ok: boolean; method: "electron" | "iframe" }> {
  const safeHtml = sanitizeClipboardHtml(renderHtml(doc, opts));

  const desktopPrint =
    typeof window !== "undefined"
      ? (window as unknown as PrintDesktopWindow).twincraftDesktop?.report?.printHtml
      : undefined;

  if (typeof desktopPrint === "function") {
    const res = await desktopPrint(safeHtml, doc.meta.title);
    return { ok: Boolean(res?.ok), method: "electron" };
  }

  if (typeof document === "undefined") {
    return { ok: false, method: "iframe" };
  }

  return new Promise((resolve) => {
    const iframe = document.createElement("iframe");
    iframe.setAttribute("data-testid", "report-print-iframe");
    iframe.setAttribute("aria-hidden", "true");
    // No allow-scripts: scripts in report HTML can never run.
    iframe.setAttribute("sandbox", "allow-same-origin allow-modals");
    iframe.style.position = "fixed";
    iframe.style.width = "0";
    iframe.style.height = "0";
    iframe.style.border = "0";
    iframe.style.opacity = "0";
    iframe.style.pointerEvents = "none";

    let cleaned = false;
    const cleanup = () => {
      if (cleaned) return;
      cleaned = true;
      setTimeout(() => {
        iframe.remove();
      }, 250);
    };

    iframe.onload = () => {
      try {
        const win = iframe.contentWindow;
        if (win) {
          win.focus();
          win.print();
          cleanup();
          resolve({ ok: true, method: "iframe" });
          return;
        }
      } catch {
        // Fall through
      }
      cleanup();
      resolve({ ok: false, method: "iframe" });
    };

    iframe.srcdoc = safeHtml;
    document.body.appendChild(iframe);
  });
}
