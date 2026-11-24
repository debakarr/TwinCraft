export function parseConfig(raw: string): Record<string, string> {
  const result: Record<string, string> = {};
  for (const line of raw.split("\n")) {
    const trimmed = line.trim();
    if (!trimmed) {
      continue;
    }
    const eq = trimmed.indexOf("=");
    if (eq > 0) {
      result[trimmed.slice(0, eq)] = trimmed.slice(eq + 1);
    }
  }
  return result;
}

export function validateConfig(data: Record<string, string>): boolean {
  const keys = Object.keys(data);
  if (keys.length === 0) {
    return false;
  }
  for (const key of keys) {
    if (!key) {
      return false;
    }
  }
  return true;
}

export function formatSummary(data: Record<string, string>): string {
  const keys = Object.keys(data);
  if (keys.length === 0) {
    return "";
  }
  return keys.map((k) => `${k}=${data[k]}`).join("\n");
}
