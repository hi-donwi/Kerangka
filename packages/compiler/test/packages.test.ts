import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { describe, expect, it } from "vitest";
import {
  compile,
  CompilerError,
  computePackageIntegrity,
  generateLockfile,
  PackageResolver,
  readLockfile,
  verifyLockfile,
  writeLockfile,
} from "../src/index.js";

type Manifest = Parameters<typeof computePackageIntegrity>[0];
const MANIFEST: Manifest = {
  package: "@acme/core",
  version: "1.0.0",
  types: { Address: { type: "value", fields: { city: "string!" }, rules: ["city != ''", "size(city) < 90"] } },
  traits: { owned: { trait: "owned", fields: { ownerId: "uuid!" } } },
};

describe("Package Resolution & kerangka.lock", () => {
  it("resolves built-in @kerangka/std by default", () => {
    const resolver = new PackageResolver({
      kerangka: "0.1",
      app: "test-app",
    });

    const result = resolver.resolve();
    expect(result.diagnostics).toHaveLength(0);
    expect(result.packages["@kerangka/std"]).toBeDefined();
    expect(result.types["Money"]).toBeDefined();
    expect(result.types["std:Money"]).toBeDefined();
    expect(result.traits["auditable"]).toBeDefined();
    expect(result.traits["std:auditable"]).toBeDefined();
    expect(result.templates["approval"]).toBeDefined();
    expect(result.presets["kerangka:recommended"]).toBeDefined();
  });

  it("generates and verifies canonical kerangka.lock", () => {
    const resolver = new PackageResolver({
      kerangka: "0.1",
      app: "test-app",
    });
    const resolution = resolver.resolve();
    const lock = generateLockfile(resolution);

    expect(lock.lockfileVersion).toBe(2);
    expect(lock.packages["@kerangka/std"]).toBeDefined();
    expect(lock.packages["@kerangka/std"]?.version).toBe("0.1.0");
    expect(lock.packages["@kerangka/std"]?.integrity).toMatch(/^sha256-/);
    expect(lock.packages["@kerangka/std"]?.types).toContain("Money");
    expect(lock.packages["@kerangka/std"]?.traits).toContain("auditable");

    const check = verifyLockfile(lock, resolution);
    expect(check.valid).toBe(true);
    expect(check.diagnostics).toHaveLength(0);
  });

  it("detects integrity mismatch in kerangka.lock", () => {
    const resolver = new PackageResolver({
      kerangka: "0.1",
      app: "test-app",
    });
    const resolution = resolver.resolve();
    const lock = generateLockfile(resolution);

    // Tamper with integrity
    lock.packages["@kerangka/std"]!.integrity = "sha256-corrupted";
    const check = verifyLockfile(lock, resolution);
    expect(check.valid).toBe(false);
    expect(check.diagnostics[0]?.code).toBe("LOCKFILE_INTEGRITY_MISMATCH");
  });

  it.each([
    ["another type for a field of a trait", (m: Manifest) => (m.traits!.owned!.fields!.ownerId = "string")],
    ["a field more in a type", (m: Manifest) => (m.types!.Address!.fields.zip = "string")],
    ["another order of a list", (m: Manifest) => m.types!.Address!.rules!.reverse()],
  ])("gives another hash to a package with %s", (_what, change) => {
    const changed = structuredClone(MANIFEST);
    change(changed);
    expect(computePackageIntegrity(changed)).not.toBe(computePackageIntegrity(MANIFEST));
  });

  it("does not count the order in which the keys of a package are written", () => {
    const { traits, types, ...rest } = MANIFEST;
    expect(computePackageIntegrity({ types, traits, ...rest })).toBe(computePackageIntegrity(MANIFEST));
  });

  describe("beside a model", () => {
    const compileBeside = (lockfile: string) => {
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), "kerangka-lock-test-"));
      try {
        fs.writeFileSync(path.join(dir, "kerangka.lock"), lockfile);
        compile({ kerangka: "0.1", app: "test-app", entities: {} }, { sourcePath: path.join(dir, "test-app.kerangka.json") });
        return [];
      } catch (error) {
        return (error as CompilerError).diagnostics;
      } finally {
        fs.rmSync(dir, { recursive: true, force: true });
      }
    };
    const current = () => generateLockfile(new PackageResolver({ kerangka: "0.1", app: "test-app" }).resolve());

    it("accepts the lockfile that 'pkg lock' writes", () => {
      expect(compileBeside(JSON.stringify(current()))).toEqual([]);
    });

    it("asks for a new lockfile, once, where the format is the old one", () => {
      const found = compileBeside(JSON.stringify({ ...current(), lockfileVersion: 1 }));
      expect(found.map((d) => d.code)).toEqual(["LOCKFILE_VERSION_MISMATCH"]);
      expect(found[0]!.hint).toContain("kerangka pkg lock");
    });

    it("refuses a lockfile that cannot be read, or that leaves the hash out", () => {
      expect(compileBeside("{ not json").map((d) => d.code)).toEqual(["LOCKFILE_INVALID"]);
      const lock = current();
      delete (lock.packages["@kerangka/std"] as { integrity?: string }).integrity;
      expect(compileBeside(JSON.stringify(lock)).map((d) => d.code)).toEqual(["LOCKFILE_INTEGRITY_MISMATCH"]);
    });
  });

  it("writes and reads lockfile to disk", () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "kerangka-lock-test-"));
    const lockPath = path.join(tmpDir, "kerangka.lock");

    const resolver = new PackageResolver({ kerangka: "0.1", app: "test-app" });
    const lock = generateLockfile(resolver.resolve());

    writeLockfile(lockPath, lock);
    expect(fs.existsSync(lockPath)).toBe(true);

    const loaded = readLockfile(lockPath);
    expect(loaded).toBeDefined();
    expect(loaded?.packages["@kerangka/std"]?.version).toBe("0.1.0");

    fs.rmSync(tmpDir, { recursive: true, force: true });
  });
});

describe("Trait Expansion in Compiler", () => {
  it("expands standard traits into entity fields and defaults", () => {
    const kir = compile({
      kerangka: "0.1",
      app: "audit-test",
      entities: {
        Document: {
          traits: ["std:auditable", "std:tenantScoped"],
          fields: {
            title: "string!",
          },
        },
      },
    });

    const doc = kir.entities.Document!;
    expect(doc).toBeDefined();
    expect(doc.fields.title).toBeDefined();
    expect(doc.fields.createdAt).toBeDefined();
    expect(doc.fields.createdBy).toBeDefined();
    expect(doc.fields.updatedAt).toBeDefined();
    expect(doc.fields.updatedBy).toBeDefined();
    expect(doc.fields.tenantId).toBeDefined();

    expect(doc.fields.createdAt?.default).toBe("now()");
    expect(doc.fields.createdBy?.default).toBe("actor.id");
    expect(doc.fields.tenantId?.default).toBe("actor.tenantId");
    // A predicate in the IR, not the author's string: `engine.ts` only ever accepted the object
    // form, so a string here meant a declared read filter did nothing. See ADR-0040.
    expect(doc.readFilter).toEqual([
      "==",
      ["get", "tenantId"],
      ["actor", "tenantId"]
    ]);
  });

  it("combines multiple trait readFilters", () => {
    const kir = compile({
      kerangka: "0.1",
      app: "filter-test",
      entities: {
        Invoice: {
          traits: ["std:softDelete", "std:tenantScoped"],
          fields: {
            number: "string! unique",
          },
        },
      },
    });

    const invoice = kir.entities.Invoice!;
    expect(invoice.fields.deletedAt).toBeDefined();
    expect(invoice.fields.deletedBy).toBeDefined();
    expect(invoice.fields.tenantId).toBeDefined();
    // Two trait filters, ANDed as predicates. Previously concatenated as text — and a longer
    // string was dropped by the engine just as completely as a short one.
    expect(invoice.readFilter).toEqual([
      "and",
      ["==", ["get", "deletedAt"], ["literal", null]],
      ["==", ["get", "tenantId"], ["actor", "tenantId"]]
    ]);
  });

  it("detects silent field collision with trait as compile error", () => {
    expect(() =>
      compile({
        kerangka: "0.1",
        app: "collision-test",
        entities: {
          Invoice: {
            traits: ["std:tenantScoped"],
            fields: {
              tenantId: "string!", // Collision!
            },
          },
        },
      })
    ).toThrow(CompilerError);

    try {
      compile({
        kerangka: "0.1",
        app: "collision-test",
        entities: {
          Invoice: {
            traits: ["std:tenantScoped"],
            fields: {
              tenantId: "string!",
            },
          },
        },
      });
    } catch (err) {
      const cErr = err as CompilerError;
      expect(cErr.diagnostics.some((d) => d.code === "TRAIT_FIELD_COLLISION")).toBe(true);
    }
  });

  it("allows explicit field exclusion to avoid collision", () => {
    const kir = compile({
      kerangka: "0.1",
      app: "exclude-test",
      entities: {
        Invoice: {
          traits: [
            {
              trait: "std:auditable",
              exclude: ["updatedAt", "updatedBy"],
            },
          ],
          fields: {
            updatedAt: "datetime! = now()", // Explicitly overridden via exclusion
          },
        },
      },
    });

    const invoice = kir.entities.Invoice!;
    expect(invoice.fields.createdAt).toBeDefined();
    expect(invoice.fields.createdBy).toBeDefined();
    expect(invoice.fields.updatedAt).toBeDefined();
    expect(invoice.fields.updatedAt?.type).toBe("datetime");
    expect(invoice.fields.updatedBy).toBeUndefined(); // Excluded
  });

  it("resolves standard value types in field definitions", () => {
    const kir = compile({
      kerangka: "0.1",
      app: "types-test",
      entities: {
        Account: {
          fields: {
            balance: "std:Money!",
            billingAddress: "Address",
            activePeriod: "Period",
          },
        },
      },
    });

    const account = kir.entities.Account!;
    expect(account.fields.balance?.type).toBe("std:Money");
    expect(account.fields.billingAddress?.type).toBe("Address");
    expect(account.fields.activePeriod?.type).toBe("Period");
  });
});
