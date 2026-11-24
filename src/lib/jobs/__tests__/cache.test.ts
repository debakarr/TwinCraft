import { describe, it, expect } from "vitest";
import { DEFAULT_RULES, RULES_VERSION, hashRules, mergeRules } from "@/lib/compare";
import {
  ByteLruCache,
  buildCacheKey,
  buildRulesCacheKey,
  estimateObjectBytes,
} from "../cache";
import { hashBytes, hashString } from "../hash";

describe("fast content hashing", () => {
  it("produces deterministic 64-bit hex hashes sensitive to content and length", () => {
    const a = new TextEncoder().encode("hello world");
    const b = new TextEncoder().encode("hello world");
    const c = new TextEncoder().encode("hello worle");
    const d = new TextEncoder().encode("hello world ");

    expect(hashBytes(a)).toBe(hashBytes(b));
    expect(hashBytes(a)).toHaveLength(16);
    expect(hashBytes(a)).not.toBe(hashBytes(c));
    expect(hashBytes(a)).not.toBe(hashBytes(d));

    expect(hashString("abc")).toBe(hashString("abc"));
    expect(hashString("abc")).not.toBe(hashString("abd"));
  });
});

describe("ByteLruCache and cache key invalidation", () => {
  it("evicts least-recently-used entries strictly by byte budget", () => {
    const cache = new ByteLruCache(300);

    expect(cache.set("k1", { v: 1 }, { bytes: 120, kind: "text-diff" })).toBe(true);
    expect(cache.set("k2", { v: 2 }, { bytes: 120, kind: "text-diff" })).toBe(true);
    expect(cache.stats().bytes).toBe(240);

    // Touch k1 so k2 becomes least-recently-used.
    expect(cache.get("k1")).toEqual({ v: 1 });

    // Adding 120 bytes exceeds 300 -> must evict k2, keeping k1 and k3.
    expect(cache.set("k3", { v: 3 }, { bytes: 120, kind: "text-diff" })).toBe(true);
    expect(cache.has("k2")).toBe(false);
    expect(cache.has("k1")).toBe(true);
    expect(cache.has("k3")).toBe(true);
    expect(cache.stats().bytes).toBe(240);
  });

  it("refuses oversized single entries without evicting existing entries", () => {
    const cache = new ByteLruCache(200);
    cache.set("small", { ok: true }, { bytes: 100 });
    expect(cache.set("huge", { ok: false }, { bytes: 500 })).toBe(false);
    expect(cache.has("small")).toBe(true);
    expect(cache.stats().bytes).toBe(100);
  });

  it("invalidates by kind and tracks hits/misses accurately", () => {
    const cache = new ByteLruCache(4096);
    cache.set("text-diff:1", { a: 1 }, { bytes: 64, kind: "text-diff" });
    cache.set("folder-scan:1", "equal", { bytes: 64, kind: "folder-scan" });

    expect(cache.get("text-diff:1")).toEqual({ a: 1 });
    expect(cache.get("missing")).toBeUndefined();
    expect(cache.stats().hits).toBe(1);
    expect(cache.stats().misses).toBe(1);

    const removed = cache.invalidateKind("text-diff");
    expect(removed).toBe(1);
    expect(cache.has("text-diff:1")).toBe(false);
    expect(cache.has("folder-scan:1")).toBe(true);
    expect(cache.stats().bytes).toBe(64);
  });

  it("invalidates cache keys when RULES_VERSION, rules, format, or content hash changes", () => {
    const kBase = buildRulesCacheKey({
      kind: "text-diff",
      rules: DEFAULT_RULES,
      formatId: "typescript",
      leftHash: "aaa",
      rightHash: "bbb",
    });
    const kRuleChanged = buildRulesCacheKey({
      kind: "text-diff",
      rules: mergeRules(DEFAULT_RULES, { case: "insensitive" }),
      formatId: "typescript",
      leftHash: "aaa",
      rightHash: "bbb",
    });
    const kFormatChanged = buildRulesCacheKey({
      kind: "text-diff",
      rules: DEFAULT_RULES,
      formatId: "json",
      leftHash: "aaa",
      rightHash: "bbb",
    });
    const kContentChanged = buildRulesCacheKey({
      kind: "text-diff",
      rules: DEFAULT_RULES,
      formatId: "typescript",
      leftHash: "aaa",
      rightHash: "ccc",
    });

    expect(kBase).toContain(`v${RULES_VERSION}:`);
    expect(kBase).not.toBe(kRuleChanged);
    expect(kBase).not.toBe(kFormatChanged);
    expect(kBase).not.toBe(kContentChanged);

    // Explicit RULES_VERSION bump invalidates key.
    const v1 = buildCacheKey(
      { kind: "text-diff", rulesHash: hashRules(DEFAULT_RULES), leftHash: "a", rightHash: "b" },
      RULES_VERSION
    );
    const v2 = buildCacheKey(
      { kind: "text-diff", rulesHash: hashRules(DEFAULT_RULES), leftHash: "a", rightHash: "b" },
      RULES_VERSION + 1
    );
    expect(v1).not.toBe(v2);
  });

  it("estimates bytes for large arrays quickly without overflowing", () => {
    const big = Array.from({ length: 20_000 }, (_, i) => ({
      line_number_left: i + 1,
      content: "sample line text",
    }));
    const bytes = estimateObjectBytes(big);
    expect(bytes).toBeGreaterThan(500_000);
  });
});
