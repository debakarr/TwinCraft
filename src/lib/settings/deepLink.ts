import { isValidCategoryId, type SettingsCategoryId } from "./schema";

export const SETTINGS_URL_SCHEME = "twincraft:";
export const SETTINGS_URL_ACTION = "settings";

export type SettingsDeepLinkResult =
  | {
      valid: true;
      section?: SettingsCategoryId;
      settingId?: string;
    }
  | {
      valid: false;
      reason: string;
    };

/**
 * Parse and validate a settings deep link:
 * - `twincraft://settings`
 * - `twincraft://settings?section=appearance`
 * - `twincraft://settings?section=appearance&setting=appearance.theme`
 *
 * Strictly validates `section` against `SETTINGS_CATEGORIES`.
 */
export function parseSettingsDeepLink(rawUrl: string): SettingsDeepLinkResult {
  if (typeof rawUrl !== "string" || rawUrl.trim().length === 0) {
    return { valid: false, reason: "Empty URL" };
  }

  let parsed: URL;
  try {
    parsed = new URL(rawUrl.trim());
  } catch {
    return { valid: false, reason: `Malformed settings URL: "${rawUrl}"` };
  }

  if (parsed.protocol !== SETTINGS_URL_SCHEME) {
    return {
      valid: false,
      reason: `Unsupported scheme "${parsed.protocol}"; expected "${SETTINGS_URL_SCHEME}".`,
    };
  }

  const action = parsed.hostname || parsed.pathname.replace(/^\/+/, "");
  if (action !== SETTINGS_URL_ACTION) {
    return {
      valid: false,
      reason: `Unsupported settings URL action "${action}"; expected "${SETTINGS_URL_ACTION}".`,
    };
  }

  const rawSection = parsed.searchParams.get("section");
  let section: SettingsCategoryId | undefined;
  if (rawSection !== null && rawSection !== "") {
    if (!isValidCategoryId(rawSection)) {
      return {
        valid: false,
        reason: `Unknown settings section "${rawSection}".`,
      };
    }
    section = rawSection;
  }

  const rawSetting = parsed.searchParams.get("setting");
  const settingId =
    rawSetting && /^[a-zA-Z0-9._-]{1,80}$/.test(rawSetting) ? rawSetting : undefined;

  return { valid: true, section, settingId };
}

/**
 * Extract a settings deep-link target from a browser location's search or hash:
 * - `?settings=appearance`
 * - `?deepLink=twincraft://settings?section=appearance`
 * - `#settings/appearance`
 * - `#twincraft://settings?section=appearance`
 */
export function parseLocationSettingsLink(
  search: string,
  hash: string
): SettingsDeepLinkResult | null {
  if (search) {
    const params = new URLSearchParams(search);
    const deepLink = params.get("deepLink");
    if (deepLink && deepLink.toLowerCase().startsWith("twincraft://settings")) {
      return parseSettingsDeepLink(deepLink);
    }
    const section = params.get("settings");
    if (section !== null) {
      if (section === "" || section === "1" || section === "true") {
        return { valid: true };
      }
      if (isValidCategoryId(section)) {
        const settingId = params.get("setting") ?? undefined;
        return { valid: true, section, settingId };
      }
      return { valid: false, reason: `Unknown settings section "${section}".` };
    }
  }

  if (hash) {
    const cleaned = hash.replace(/^#/, "");
    if (cleaned.toLowerCase().startsWith("twincraft://settings")) {
      return parseSettingsDeepLink(cleaned);
    }
    if (cleaned === "settings" || cleaned.startsWith("settings/")) {
      const rest = cleaned.slice("settings".length).replace(/^\/+/, "");
      if (!rest) return { valid: true };
      const [sectionPart, queryPart] = rest.split("?");
      if (!isValidCategoryId(sectionPart)) {
        return { valid: false, reason: `Unknown settings section "${sectionPart}".` };
      }
      const settingId = queryPart ? new URLSearchParams(queryPart).get("setting") ?? undefined : undefined;
      return { valid: true, section: sectionPart, settingId };
    }
  }

  return null;
}

export function serializeSettingsDeepLink(
  section?: SettingsCategoryId,
  settingId?: string
): string {
  const params = new URLSearchParams();
  if (section) params.set("section", section);
  if (settingId) params.set("setting", settingId);
  const qs = params.toString();
  return qs ? `${SETTINGS_URL_SCHEME}//${SETTINGS_URL_ACTION}?${qs}` : `${SETTINGS_URL_SCHEME}//${SETTINGS_URL_ACTION}`;
}
