import { describe, expect, it } from "vitest";
import { compile, diffModels, PackageResolver, type KIRDocument } from "../src/index.js";
import { sha256Hex } from "../src/sha256.js";

function canonicalCacheKey(kir: KIRDocument): string {
  const withoutTimestamp = {
    ...kir,
    meta: { ...kir.meta, compiledAt: "" },
  };
  const serialized = JSON.stringify(withoutTimestamp, (_key, value: unknown) =>
    value !== null && typeof value === "object" && !Array.isArray(value)
      ? Object.fromEntries(Object.entries(value).sort(([a], [b]) => (a < b ? -1 : 1)))
      : value
  );
  return `${kir.app}@${kir.meta.version}:${sha256Hex(serialized)}`;
}

function modelDoc(version: string, permissions: Record<string, unknown>) {
  return {
    kerangka: "0.1",
    app: "cache-guard-demo",
    meta: { version },
    access: "closed",
    roles: ["staff", "viewer"],
    entities: {
      Order: {
        fields: {
          id: "string!",
          total: "int!",
        },
        permissions,
      },
    },
  };
}

describe("Versioned KIR cache isolation and publish guard (M1-K03)", () => {
  it("produces distinct cache keys across model versions and deterministic keys for the same version", () => {
    const v1First = compile(JSON.stringify(modelDoc("1.0.0", { read: ["staff"], create: ["staff"] })));
    const v1Second = compile(JSON.stringify(modelDoc("1.0.0", { read: ["staff"], create: ["staff"] })));
    const v2 = compile(JSON.stringify(modelDoc("1.1.0", { read: ["staff"], create: ["staff"] })));

    const key1a = canonicalCacheKey(v1First);
    const key1b = canonicalCacheKey(v1Second);
    const key2 = canonicalCacheKey(v2);

    expect(v1First.meta.version).toBe("1.0.0");
    expect(v2.meta.version).toBe("1.1.0");
    expect(key1a).toBe(key1b);
    expect(key1a).not.toBe(key2);

    const cache = new Map<string, KIRDocument>();
    cache.set(key1a, v1First);
    cache.set(key2, v2);
    expect(cache.size).toBe(2);
    expect(cache.get(key1a)?.meta.version).toBe("1.0.0");
    expect(cache.get(key2)?.meta.version).toBe("1.1.0");
  });

  it("rejects an unknown package reference via PackageResolver fail-closed", () => {
    const resolver = new PackageResolver({
      kerangka: "0.1",
      app: "unknown-pkg-check",
      packages: {
        "@missing/does-not-exist": "^1.0.0",
      },
    });
    const result = resolver.resolve();
    expect(result.diagnostics.some((diag) => diag.severity === "error" && diag.code === "PACKAGE_NOT_FOUND")).toBe(true);
  });

  it("detects widened permissions between model versions via diffModels", () => {
    const v1 = compile(JSON.stringify(modelDoc("1.0.0", { read: ["staff"], create: ["staff"], delete: ["staff"] })));
    const v2Widened = compile(
      JSON.stringify(modelDoc("1.1.0", { read: ["staff", "viewer"], create: ["staff"], delete: "everyone" }))
    );

    const diff = diffModels(v1, v2Widened);
    const widened = diff.changes.filter(
      (change) =>
        change.path.startsWith("entities.Order.permissions.") &&
        change.message.includes("gained access")
    );
    expect(widened.map((change) => change.path).sort()).toEqual([
      "entities.Order.permissions.delete",
      "entities.Order.permissions.read",
    ]);
  });
});
