import { afterEach, describe, expect, it } from "vitest";
import {
  BUILTIN_OVERRIDES_SETTING_ID,
  USER_FORMATS_SETTING_ID,
  attachFormatPersistence,
  loadFormatState,
  serializeFormatState,
} from "../persistence";
import { getFormat, listBuiltinFormats, registerFormat, resetFormats } from "../registry";
import type { FileFormat } from "../types";

function makePort(initial: Record<string, string> = {}) {
  const store = new Map(Object.entries(initial));
  return {
    store,
    get: (id: string) => store.get(id),
    set: (id: string, value: string) => void store.set(id, value),
  };
}

const custom: FileFormat = {
  id: "custom.proto",
  label: "Protobuf",
  category: "code",
  masks: ["*.proto"],
  view: "text",
  rules: {},
  priority: 10,
  builtin: false,
  enabled: true,
};

afterEach(() => resetFormats());

describe("format persistence (#38)", () => {
  it("writes custom formats and built-in overrides and loads them back", () => {
    const port = makePort();
    const detach = attachFormatPersistence(port);
    registerFormat(custom);
    const builtin = listBuiltinFormats()[0];
    registerFormat({ ...builtin, enabled: false });

    expect(JSON.parse(port.store.get(USER_FORMATS_SETTING_ID)!)).toHaveLength(1);
    expect(Object.keys(JSON.parse(port.store.get(BUILTIN_OVERRIDES_SETTING_ID)!))).toEqual([builtin.id]);
    detach();

    resetFormats();
    expect(getFormat("custom.proto")).toBeUndefined();
    expect(loadFormatState(port)).toBe(2);
    expect(getFormat("custom.proto")?.label).toBe("Protobuf");
    expect(getFormat(builtin.id)?.enabled).toBe(false);
  });

  it("ignores malformed JSON, unknown built-in ids, and prototype keys", () => {
    const port = makePort({
      [USER_FORMATS_SETTING_ID]: JSON.stringify([
        { id: "ok.fmt", label: "Ok", masks: ["*.ok"], view: "text", rules: {}, priority: 1, builtin: false, enabled: true, __proto__: { polluted: true } },
        { id: "bad id!", label: "Bad", masks: ["*.x"], view: "text" },
        "not an object",
      ]),
      [BUILTIN_OVERRIDES_SETTING_ID]: JSON.stringify({ "no.such.builtin": custom }),
    });
    loadFormatState(port);
    expect(getFormat("ok.fmt")).toBeDefined();
    expect(getFormat("bad id!")).toBeUndefined();
    expect(getFormat("no.such.builtin")).toBeUndefined();
    expect(({} as Record<string, unknown>).polluted).toBeUndefined();
    expect(loadFormatState(makePort({ [USER_FORMATS_SETTING_ID]: "{not json" }))).toBe(0);
  });

  it("does not let a stored custom format replace a built-in id", () => {
    const builtin = listBuiltinFormats()[0];
    const port = makePort({
      [USER_FORMATS_SETTING_ID]: JSON.stringify([{ ...builtin, label: "Hijacked", builtin: false }]),
    });
    loadFormatState(port);
    expect(getFormat(builtin.id)?.label).toBe(builtin.label);
    expect(serializeFormatState().userFormatsJson).toBe("[]");
  });
});
