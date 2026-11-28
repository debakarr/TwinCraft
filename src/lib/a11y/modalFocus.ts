/**
 * App-wide modal focus management (#32).
 *
 * Every `role="dialog"` / `role="alertdialog"` with `aria-modal="true"` gets:
 * initial focus (if it did not take focus itself), a Tab/Shift+Tab trap, and
 * focus restore to the control that was focused before it opened. Doing this in
 * one place keeps all dialogs consistent without each one re-implementing it.
 */

const MODAL_SELECTOR = '[role="dialog"][aria-modal="true"], [role="alertdialog"][aria-modal="true"]';
const TABBABLE_SELECTOR = [
  "a[href]",
  "button:not([disabled])",
  "input:not([disabled]):not([type='hidden'])",
  "select:not([disabled])",
  "textarea:not([disabled])",
  "[tabindex]:not([tabindex='-1'])",
].join(",");

interface Entry {
  el: HTMLElement;
  opener: HTMLElement | null;
}

export function getTabbables(root: HTMLElement): HTMLElement[] {
  return Array.from(root.querySelectorAll<HTMLElement>(TABBABLE_SELECTOR)).filter(
    (el) => !el.closest("[inert]") && el.getClientRects().length > 0 && getComputedStyle(el).visibility !== "hidden"
  );
}

function isInModal(el: Element | null): boolean {
  return !!el?.closest(MODAL_SELECTOR);
}

/** Install the manager. Returns a cleanup function. */
export function installModalFocusManager(doc: Document = document): () => void {
  const stack: Entry[] = [];
  let lastOutside: HTMLElement | null = null;

  const onFocusIn = (e: FocusEvent) => {
    const t = e.target as HTMLElement | null;
    if (t && t !== doc.body && !isInModal(t)) lastOutside = t;
  };

  const sync = () => {
    const present = Array.from(doc.querySelectorAll<HTMLElement>(MODAL_SELECTOR));

    // Closed dialogs: restore focus when the topmost one goes away.
    for (let i = stack.length - 1; i >= 0; i--) {
      const entry = stack[i];
      if (present.includes(entry.el) && entry.el.isConnected) continue;
      const wasTop = i === stack.length - 1;
      stack.splice(i, 1);
      const active = doc.activeElement;
      const focusLost = !active || active === doc.body || !doc.contains(active);
      if (wasTop && focusLost) {
        const target = entry.opener && entry.opener.isConnected ? entry.opener : doc.querySelector<HTMLElement>("main, [role='main'], #root");
        if (target) {
          if (!target.hasAttribute("tabindex") && !target.matches(TABBABLE_SELECTOR)) target.setAttribute("tabindex", "-1");
          target.focus({ preventScroll: true });
        }
      }
    }

    // Opened dialogs.
    for (const el of present) {
      if (stack.some((s) => s.el === el)) continue;
      stack.push({ el, opener: lastOutside });
      if (!el.contains(doc.activeElement)) {
        const initial = el.querySelector<HTMLElement>("[data-autofocus]") ?? getTabbables(el)[0];
        if (initial) initial.focus({ preventScroll: true });
        else {
          if (!el.hasAttribute("tabindex")) el.setAttribute("tabindex", "-1");
          el.focus({ preventScroll: true });
        }
      }
    }
  };

  const onKeyDown = (e: KeyboardEvent) => {
    if (e.key !== "Tab" || stack.length === 0) return;
    const top = stack[stack.length - 1].el;
    const tabbables = getTabbables(top);
    if (tabbables.length === 0) {
      e.preventDefault();
      top.focus();
      return;
    }
    const first = tabbables[0];
    const last = tabbables[tabbables.length - 1];
    const active = doc.activeElement as HTMLElement | null;
    if (!active || !top.contains(active)) {
      e.preventDefault();
      (e.shiftKey ? last : first).focus();
    } else if (e.shiftKey && active === first) {
      e.preventDefault();
      last.focus();
    } else if (!e.shiftKey && active === last) {
      e.preventDefault();
      first.focus();
    }
  };

  const observer = new MutationObserver(sync);
  observer.observe(doc.body, { childList: true, subtree: true });
  doc.addEventListener("focusin", onFocusIn);
  doc.addEventListener("keydown", onKeyDown, true);
  sync();

  return () => {
    observer.disconnect();
    doc.removeEventListener("focusin", onFocusIn);
    doc.removeEventListener("keydown", onKeyDown, true);
  };
}
