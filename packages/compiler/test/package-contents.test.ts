import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  compile,
  CompilerError,
  generateLockfile,
  PackageResolver,
  planInstall,
  RawKerangkaDocument,
  satisfiesRange,
  WorkspaceLoader,
} from "../src/index.js";

let dir: string;
beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "kerangka-contents-"));
});
afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

const write = (file: string, value: unknown): void => {
  const target = path.join(dir, file);
  fs.mkdirSync(path.dirname(target), { recursive: true });
  fs.writeFileSync(target, typeof value === "string" ? value : JSON.stringify(value));
};

const FEE = {
  inputs: [{ name: "total", type: "decimal" }],
  outputs: [{ name: "fee", type: "decimal" }],
  rows: [{ total: "> 100", fee: 0 }, { fee: 10 }],
};
const NOTIFY = {
  template: "notify",
  type: "policy",
  params: ["event"],
  on: "${event}",
  run: "Note.create",
  with: { text: "event.data.id" },
};
const PACKAGE = { package: "@acme/shop", version: "1.0.0", decisions: { fee: FEE }, templates: { notify: NOTIFY } };

const MODEL = {
  kerangka: "0.1",
  app: "shop",
  packages: { "@acme/shop": "file:./shop" },
  events: { Placed: { fields: { id: "string!" } } },
  entities: {
    Note: { fields: { id: "uuid", text: "string" } },
    Order: { fields: { id: "uuid", total: "decimal(12,2)!", fee: { type: "decimal(12,2)", compute: "fee(total)" } } },
  },
} as unknown as RawKerangkaDocument;

const build = (model: object) => compile(structuredClone(model) as never, { sourcePath: path.join(dir, "app.kerangka.json") });

const diagnosticsOf = (model: object) => {
  try {
    build(model);
    return [];
  } catch (error) {
    if (!(error instanceof CompilerError)) throw error;
    return error.diagnostics;
  }
};

describe("decision tables of a package", () => {
  it("are called by name and stand in the compiled model", () => {
    write("shop/kerangka.json", PACKAGE);
    const kir = build(MODEL);
    expect(kir.decisions).toEqual({ fee: FEE });
  });

  it("are listed in the lockfile", () => {
    write("shop/kerangka.json", PACKAGE);
    const lock = generateLockfile(new PackageResolver(MODEL, dir).resolve());
    expect(lock.packages["@acme/shop"]!.decisions).toEqual(["fee"]);
    expect(lock.packages["@acme/shop"]!.templates).toEqual(["notify"]);
  });

  it("are never overridden by the model or by another package", () => {
    write("shop/kerangka.json", PACKAGE);
    write("other/kerangka.json", { package: "@acme/other", version: "1.0.0", decisions: { fee: FEE } });
    const own = diagnosticsOf({ ...MODEL, decisions: { fee: FEE } });
    expect(own.map((d) => [d.code, d.path])).toEqual([["DUPLICATE_DECLARATION", "/packages/@acme~1shop"]]);
    const both = diagnosticsOf({ ...MODEL, packages: { ...MODEL.packages, "@acme/other": "file:./other" } });
    expect(both.map((d) => d.code)).toEqual(["DUPLICATE_DECLARATION"]);
    expect(both[0]!.message).toContain("package '@acme/shop'");
  });

  it("share their names with defs", () => {
    write("shop/kerangka.json", PACKAGE);
    expect(diagnosticsOf({ ...MODEL, defs: { fee: "1" } }).map((d) => d.code)).toContain("DEF_NAME");
  });

  it("may use defs, and are checked as the model's are, at the package", () => {
    write("shop/kerangka.json", { ...PACKAGE, defs: { flat: "10" }, decisions: { fee: { ...FEE, rows: [{ fee: "flat" }] } } });
    expect(build(MODEL).decisions).toEqual({ fee: { ...FEE, rows: [{ fee: 10 }] } });
    write("shop/kerangka.json", { ...PACKAGE, decisions: { fee: { ...FEE, hitPolicy: "frist" } } });
    const [found] = diagnosticsOf(MODEL);
    expect(found).toMatchObject({ code: "DECISION_INVALID", path: "/packages/@acme~1shop" });
    expect(found!.message).toContain("/decisions/fee/hitPolicy");
  });
});

describe("policies of a package", () => {
  const taken = { on: "Placed", run: "Note.create", with: { text: "event.data.id" } };

  it("have no effect at all while the model does not take them", () => {
    write("shop/kerangka.json", PACKAGE);
    const withTemplate = build(MODEL);
    write("shop/kerangka.json", { package: "@acme/shop", version: "1.0.0", decisions: { fee: FEE } });
    const without = build(MODEL);
    expect(withTemplate.policies).toBeUndefined();
    const stamp = (kir: typeof without) => ({ ...kir, meta: { ...kir.meta, compiledAt: "" } });
    expect(stamp(withTemplate)).toEqual(stamp(without));
  });

  it("act once taken, under the name the model gives", () => {
    write("shop/kerangka.json", PACKAGE);
    const kir = build({ ...MODEL, policies: { onPlaced: { use: "shop:notify", with: { event: "Placed" } } } });
    const written = build({ ...MODEL, policies: { onPlaced: taken } });
    expect(kir.policies).toEqual(written.policies);
  });

  it("take keys beside 'use', and never override the package's", () => {
    write("shop/kerangka.json", PACKAGE);
    const use = { use: "@acme/shop:notify", with: { event: "Placed" } };
    const kir = build({ ...MODEL, policies: { p: { ...use, when: "event.data.id != ''" } } });
    expect(kir.policies!.p).toHaveProperty("when");
    const again = diagnosticsOf({ ...MODEL, policies: { p: { ...use, run: "Order.create" } } });
    expect(again.map((d) => d.code)).toEqual(["TEMPLATE_KEY_CONFLICT"]);
  });

  it("are checked like a policy written by hand", () => {
    write("shop/kerangka.json", { ...PACKAGE, templates: { notify: { ...NOTIFY, rnu: "x" } } });
    const [found] = diagnosticsOf({ ...MODEL, policies: { p: { use: "shop:notify", with: { event: "Placed" } } } });
    expect(found).toMatchObject({ code: "POLICY_INVALID", path: "/policies/p/rnu" });
  });

  it("are refused at a place of another kind, and a workflow is refused as a policy", () => {
    write("shop/kerangka.json", PACKAGE);
    const wrong = { ...MODEL, policies: { p: { use: "std:approval", with: {} } } };
    expect(diagnosticsOf(wrong).map((d) => d.code)).toEqual(["TEMPLATE_KIND_MISMATCH"]);
  });

  it("must be named with their package where two packages offer the name", () => {
    write("shop/kerangka.json", PACKAGE);
    write("other/kerangka.json", { package: "@acme/other", version: "1.0.0", templates: { notify: { ...NOTIFY, run: "Order.create" } } });
    const model = { ...MODEL, packages: { ...MODEL.packages, "@acme/other": "file:./other" } };
    const [found] = diagnosticsOf({ ...model, policies: { p: { use: "notify", with: { event: "Placed" } } } });
    expect(found).toMatchObject({ code: "TEMPLATE_AMBIGUOUS", path: "/policies/p/use" });
    expect(found!.hint).toContain("@acme/shop:notify");
    expect(build({ ...model, policies: { p: { use: "shop:notify", with: { event: "Placed" } } } }).policies!.p).toMatchObject({
      run: "Note.create",
    });
  });

  it("are taken by a context, and held to its boundaries", () => {
    write("shop/kerangka.json", PACKAGE);
    write("contexts/orders/context.kerangka.json", {
      context: "orders",
      events: { Placed: { fields: { id: "string!" } } },
      exports: {},
    });
    write("contexts/notes/context.kerangka.json", {
      context: "notes",
      entities: { Note: { fields: { id: "uuid", text: "string" } } },
      policies: { onPlaced: { use: "shop:notify", with: { event: "orders.Placed" } } },
    });
    const model: RawKerangkaDocument = { kerangka: "0.1", app: "shop", packages: MODEL.packages!, contexts: ["orders", "notes"] };
    expect(diagnosticsOf(model).map((d) => d.code)).toEqual(["NOT_EXPORTED"]);
    const loaded = new WorkspaceLoader(model, path.join(dir, "app.kerangka.json")).load();
    expect(loaded.contexts.notes!.def.policies!.onPlaced).toMatchObject({ on: "orders.Placed" });
  });
});

describe("a package manifest", () => {
  it.each([
    [{ policies: {} }, "UNKNOWN_KEY", "/policies", '"type": "policy"'],
    [{ permissions: {} }, "UNKNOWN_KEY", "/permissions", "trait"],
    [{ decision: {} }, "UNKNOWN_KEY", "/decision", "decisions"],
    [{ decisions: [] }, "SCHEMA_INVALID", "/decisions", "decisions"],
    [{ templates: { a: "x" } }, "SCHEMA_INVALID", "/templates/a", "object"],
    [{ decisions: { round: FEE } }, "DECISION_INVALID", "/decisions/round", "letters"],
  ])("refuses %j with its place", (extra, code, at, hint) => {
    write("shop/kerangka.json", { package: "@acme/shop", version: "1.0.0", ...extra });
    const found = new PackageResolver(MODEL, dir).resolve().diagnostics;
    expect(found.map((d) => d.code)).toEqual([code]);
    expect(found[0]!.message).toContain(`'${at}'`);
    expect(found[0]!.hint).toContain(hint);
  });

  it("must be an object", () => {
    write("shop/kerangka.yaml", "- a\n");
    expect(new PackageResolver(MODEL, dir).resolve().diagnostics.map((d) => d.code)).toEqual(["SCHEMA_INVALID"]);
  });

  it("is not replaced under a prefixed name by a later package", () => {
    write("std/kerangka.json", { package: "@acme/std", version: "1.0.0", traits: { auditable: { fields: { a: "string" } } } });
    const resolution = new PackageResolver({ ...MODEL, packages: { "@acme/std": "file:./std" } }, dir).resolve();
    expect(resolution.diagnostics.map((d) => d.code)).toEqual(["PACKAGE_NAME_CONFLICT"]);
    expect(resolution.traits["std:auditable"]!.fields).toHaveProperty("createdAt");
  });
});

describe("version ranges", () => {
  it.each([
    ["1.2.3", "1.2.3", true],
    ["1.2.4", "1.2.3", false],
    ["1.4.0", "^1.2.3", true],
    ["2.0.0", "^1.2.3", false],
    ["1.2.2", "^1.2.3", false],
    ["0.2.5", "^0.2.3", true],
    ["0.3.0", "^0.2.3", false],
    ["0.0.3", "^0.0.3", true],
    ["0.0.4", "^0.0.3", false],
    ["0.1.9", "^0.1", true],
    ["1.2.9", "~1.2.3", true],
    ["1.3.0", "~1.2.3", false],
    ["1.9.0", "~1", true],
    ["2.1.0", ">=1.2", true],
    ["1.1.9", ">= 1.2", false],
    ["1.2.9", "1.2.x", true],
    ["1.3.0", "1.2", false],
    ["7.0.0", "*", true],
    ["1.5.0", ">=1 <2", true],
    ["2.0.0", "1.0.0 - 1.5.0", false],
    ["2.0.0", "^1 || ^2", true],
    ["1.2.3", ">1.2", false],
    ["1.2.3", "<=1.2", true],
    ["2.0.0-beta.1", "^1.0.0", false],
    ["1.2.3-beta.1", "^1.0.0", false],
    ["1.2.3-beta.2", "^1.2.3-beta.1", true],
  ])("%s in %s: %s", (version, range, expected) => {
    expect(satisfiesRange(version, range)).toBe(expected);
  });

  it("says nothing about a tag or a URL", () => {
    expect(satisfiesRange("1.0.0", "latest")).toBeUndefined();
    expect(satisfiesRange("1.0.0", "github:acme/standards")).toBeUndefined();
  });

  const installed = (version: string, at = "") => {
    write(`${at}node_modules/@acme/shop/package.json`, { name: "@acme/shop", version });
    write(`${at}node_modules/@acme/shop/kerangka.json`, PACKAGE);
  };
  const named = (range: string) => ({ ...MODEL, packages: { "@acme/shop": range } });

  it("refuses an installed package that the range does not accept", () => {
    installed("1.0.0");
    expect(diagnosticsOf(named("^1.0.0"))).toEqual([]);
    const [found] = diagnosticsOf(named("^2.0.0"));
    expect(found).toMatchObject({ code: "PACKAGE_VERSION_MISMATCH", path: "/packages/@acme~1shop" });
    expect(found!.hint).toContain("kerangka pkg install");
  });

  it("finds a package installed in a folder above, as Node does", () => {
    installed("1.0.0");
    const found = new PackageResolver(named("^1.0.0"), path.join(dir, "model")).resolve();
    expect(found.diagnostics).toEqual([]);
    expect(found.packages["@acme/shop"]!.version).toBe("1.0.0");
  });

  it("plans to fetch only what is missing or in another version", () => {
    installed("1.0.0");
    const doc = {
      ...MODEL,
      packages: {
        "@acme/shop": "^1.0.0",
        "@acme/missing": "~2.1.0",
        "tagged": "latest",
        "forked": "git+https://example.com/acme/forked.git#v1",
        "@acme/local": "file:./local",
        "./folder": "*",
        "@kerangka/std": "^9",
        "@kerangka/identity": "^9",
      },
    };
    expect(planInstall(doc, dir).specs).toEqual([
      "@acme/missing@~2.1.0",
      "tagged@latest",
      "forked@git+https://example.com/acme/forked.git#v1",
    ]);
    expect(planInstall(named("^2"), dir).specs).toEqual(["@acme/shop@^2"]);
  });

  it.each([
    ["--registry=http://x", "1.0.0"],
    ["-g", "1.0.0"],
    ["Upper Case", "1.0.0"],
    ["a;rm -rf", "1.0.0"],
    ["fine", "--save"],
    ["fine", "-1.0.0"],
    ["fine", "1.0.0; rm -rf /"],
    ["fine", "https://example.com/a.tgz"],
    ["fine", "../up"],
    ["fine", "git+https://x/y.git --force"],
  ])("never hands npm the package %s in %s", (name, range) => {
    const plan = planInstall({ ...MODEL, packages: { [name]: range } }, dir);
    expect(plan.specs).toEqual([]);
    expect(plan.diagnostics.map((d) => d.code)).toEqual(["PACKAGE_SPEC_INVALID"]);
  });
});
