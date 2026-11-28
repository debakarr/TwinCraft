/**
 * React bindings and DOM/Electron synchronization provider for i18n (#33).
 */

import { Fragment, useEffect, useState, useSyncExternalStore, type ReactNode } from "react";
import { useSetting } from "@/stores/settingsStore";
import type { MessageKey } from "./catalogs/en";
import { detectSystemLocales, LOCALE_SYSTEM } from "./locale";
import { parseRichText } from "./richText";
import {
  connectI18nSeams,
  getDirection,
  getLocale,
  getLocaleSetting,
  i18n,
  setLocale,
  subscribeLocale,
  t,
} from "./runtime";
import type { LocaleCode, MessageValues, TextDirection } from "./types";

// Connect Settings (#30) and Command System (#31) translator seams eagerly on module load.
connectI18nSeams();

function getSnapshot(): number {
  return i18n.getRevision();
}

/**
 * Subscribe to locale changes and return the strongly-typed `t` translator function.
 * Re-renders the component automatically when the active locale changes (no page reload).
 */
export function useT(): typeof t {
  useSyncExternalStore(subscribeLocale, getSnapshot, getSnapshot);
  return t;
}

export interface UseLocaleResult {
  locale: LocaleCode;
  setting: LocaleCode;
  direction: TextDirection;
  setLocale: typeof setLocale;
}

/**
 * Subscribe to the active resolved locale, direction (`"ltr" | "rtl"`), and setting value.
 */
export function useLocale(): UseLocaleResult {
  useSyncExternalStore(subscribeLocale, getSnapshot, getSnapshot);
  return {
    locale: getLocale(),
    setting: getLocaleSetting(),
    direction: getDirection(),
    setLocale,
  };
}

export type RichTextRenderer = (chunks: string) => ReactNode;

export interface FormattedMessageProps {
  id: MessageKey;
  values?: MessageValues;
  components?: Readonly<Record<string, RichTextRenderer>>;
}

/**
 * Render a localized message containing controlled rich-text tags (e.g. `<accent>...</accent>`)
 * without raw HTML or `dangerouslySetInnerHTML`.
 */
export function FormattedMessage({ id, values, components }: FormattedMessageProps) {
  const tr = useT();
  const raw = tr(id, values);
  const segments = parseRichText(raw);

  return (
    <>
      {segments.map((seg, idx) => {
        if (seg.type === "tag" && seg.tag && components?.[seg.tag]) {
          return <Fragment key={idx}>{components[seg.tag](seg.text)}</Fragment>;
        }
        return <Fragment key={idx}>{seg.text}</Fragment>;
      })}
    </>
  );
}

export interface BidiTextProps {
  children: ReactNode;
  dir?: "auto" | "ltr" | "rtl";
  className?: string;
}

/**
 * Isolate embedded paths, filenames, or code fragments from surrounding UI directionality.
 */
export function BidiText({ children, dir = "ltr", className }: BidiTextProps) {
  return (
    <bdi dir={dir} className={className}>
      {children}
    </bdi>
  );
}

/**
 * Root provider that synchronizes the persisted `appearance.language` setting (#30)
 * with the i18n runtime, `<html lang="..." dir="...">`, document title, and Electron main.
 */
export function I18nProvider({ children }: { children: ReactNode }) {
  const languageSetting = useSetting<LocaleCode>("appearance.language");
  const { locale, direction } = useLocale();
  const [electronLocale, setElectronLocale] = useState<string | null>(null);

  // Query Electron main process `app.getLocale()` once on desktop if available.
  useEffect(() => {
    let cancelled = false;
    const getDesktopLocale = window.twincraftDesktop?.getLocale;
    if (!getDesktopLocale) return;
    void getDesktopLocale()
      .then((loc) => {
        if (!cancelled && typeof loc === "string" && loc.trim().length > 0) {
          setElectronLocale(loc.trim());
        }
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, []);

  // Load and activate the resolved locale whenever the setting or OS locale changes.
  useEffect(() => {
    const systemLocales = detectSystemLocales(electronLocale);
    void setLocale(languageSetting || LOCALE_SYSTEM, { systemLocales });
  }, [languageSetting, electronLocale]);

  // Apply `<html lang="..." dir="...">` and notify Electron main process.
  useEffect(() => {
    const root = document.documentElement;
    root.lang = locale;
    root.dir = direction;
    root.dataset.locale = locale;

    const appTitle = t("app.name");
    if (document.title !== appTitle) {
      document.title = appTitle;
    }

    window.twincraftDesktop?.syncLocale?.({
      locale,
      direction,
      appName: appTitle,
      aboutDescription: t("app.about.description"),
    });
  }, [locale, direction]);

  return <>{children}</>;
}
