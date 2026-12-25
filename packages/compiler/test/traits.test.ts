import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { OFFICIAL_PACKS, STD_PACKAGE } from "@kerangka/std";
import { compile, CompilerError } from "../src/index.js";
import { validateTraitStructure } from "../src/meta-schema.js";
import type { CompilerDiagnostic, KIRDocument } from "../src/index.js";

type Parts = { traits?: unknown; entity?: Record<string, unknown>; root?: Record<string, unknown> };

const model = ({ traits, entity, root }: Parts) =>
  JSON.stringify({
    kerangka: "0.1",
    app: "traits",
    roles: ["admin", "clerk", "viewer"],
    ...(traits === undefined ? {} : { traits }),
    entities: { Note: { traits: ["owned"], ...entity, fields: { title: "string!", ...(entity?.fields as object) } } },
    ...root,
  });

const compiled = (parts: Parts): KIRDocument["entities"][string] => compile(model(parts)).entities.Note!;

function problems(source: string, sourcePath?: string): CompilerDiagnostic[] {
  try {
    compile(source, sourcePath ? { sourcePath } : {});
  } catch (error) {
    return (error as CompilerError).diagnostics;
  }
  return [];
}

const reported = (parts: Parts) => problems(model(parts)).map(({ code, path: at }) => `${code} ${at}`);

const owned = (more: Record<string, unknown> = {}) => ({ owned: { fields: { ownerId: "string!" }, ...more } });

describe("the permissions of a trait", () => {
  it("are those of every entity that uses it", () => {
    const permissions = { create: ["clerk"], update: { admin: true, clerk: "ownerId == actor.id" } };
    expect(compiled({ traits: owned({ permissions }) }).permissions).toEqual({
      ...permissions,
      update: { admin: true, clerk: "ownerId == actor.id && actor.id != null" },
    });
  });

  it("stand next to those of the entity, an operation each", () => {
    const entity = compiled({
      traits: owned({ permissions: { delete: ["admin"] } }),
      entity: { permissions: { read: ["viewer"] } },
    });
    expect(entity.permissions).toEqual({ read: ["viewer"], delete: ["admin"] });
  });

  it("do not decide in silence with the entity or with another trait about one operation", () => {
    const traits = { ...owned({ permissions: { read: ["admin"] } }), open: { permissions: { read: ["viewer"] } } };
    expect(reported({ traits, entity: { permissions: { read: ["viewer"] } } })).toEqual([
      "TRAIT_PERMISSION_COLLISION /entities/Note/permissions/read",
    ]);
    expect(reported({ traits, entity: { traits: ["owned", "open"] } })).toEqual([
      "TRAIT_PERMISSION_COLLISION /entities/Note/traits/1",
    ]);
  });

  it("are left out by name", () => {
    const traits = owned({ permissions: { read: ["admin"], delete: ["admin"] } });
    const expected = { read: ["viewer"], delete: ["admin"] };
    expect(compiled({ traits, entity: { exclude: ["permissions.read"], permissions: { read: ["viewer"] } } }).permissions).toEqual(expected);
    expect(
      compiled({
        traits,
        entity: { traits: [{ trait: "owned", exclude: ["permissions.read"] }], permissions: { read: ["viewer"] } },
      }).permissions
    ).toEqual(expected);
  });
});

describe("what a trait is made of", () => {
  it("is read in the forms an entity has, and rules and invariants also as an expression", () => {
    const entity = compiled({
      traits: {
        owned: {
          description: "What belongs to a person",
          fields: { size: "enum(small, large)! = small", score: "int! >= 0 <= 10 = 5", ownerId: "string!" },
          defaults: { score: 7, ownerId: "actor.id" },
          rules: ["score > 1", { id: "owner-named", field: "ownerId", message: "Name the owner", check: "ownerId != ''" }],
          invariants: ["score <= 10"],
        },
      },
    });
    expect(entity.fields.size).toMatchObject({ type: "enum", values: ["small", "large"], required: true, default: "small" });
    // Its own default comes before the one in `defaults`.
    expect(entity.fields.score).toMatchObject({ type: "int", min: 0, max: 10, required: true, default: 5 });
    expect(entity.fields.ownerId).toMatchObject({ type: "string", required: true, default: "actor.id" });
    expect(entity.rules!.map((rule) => rule.id)).toEqual(["owned_rule_1", "owner-named"]);
    expect(entity.invariants!.map((invariant) => invariant.id)).toEqual(["owned_inv_1"]);
  });

  it("is refused where nothing would read it", () => {
    const [problem] = problems(model({ traits: owned({ permisions: { read: ["admin"] } }) }));
    expect(problem).toMatchObject({ code: "UNKNOWN_KEY", path: "/traits/owned/permisions", hint: "Did you mean 'permissions'?" });
    const [workflow] = problems(model({ traits: owned({ workflow: { field: "status" } }) }));
    expect(workflow).toMatchObject({ code: "UNKNOWN_KEY", path: "/traits/owned/workflow" });
    expect(workflow!.hint).toMatch(/on the entity, or use an entity template/);
  });

  it.each([
    ["a list of fields", { fields: ["ownerId"] }, "SCHEMA_INVALID /traits/owned/fields"],
    ["a field without a type", { fields: { ownerId: { required: true } } }, "MISSING_FIELD_TYPE /traits/owned/fields/ownerId"],
    ["an unknown key of a field", { fields: { ownerId: { type: "string", sytem: true } } }, "UNKNOWN_KEY /traits/owned/fields/ownerId/sytem"],
    ["`system` as text", { fields: { ownerId: { type: "string", system: "yes" } } }, "SCHEMA_INVALID /traits/owned/fields/ownerId/system"],
    ["`immutable` that a caller could change", { fields: { ownerId: { type: "string", immutable: true } } }, "SCHEMA_INVALID /traits/owned/fields/ownerId/immutable"],
    ["a default of a field it does not have", { defaults: { owner: "actor.id" } }, "UNKNOWN_FIELD /traits/owned/defaults/owner"],
    ["a rule without a check", { rules: [{ id: "r", message: "m" }] }, "MISSING_RULE_CHECK /traits/owned/rules/0"],
    ["an invariant without an assertion", { invariants: [{ id: "i", message: "m" }] }, "MISSING_INVARIANT_ASSERT /traits/owned/invariants/0"],
    ["a read filter that is no expression", { readFilter: ["=", "ownerId", 1] }, "SCHEMA_INVALID /traits/owned/readFilter"],
    ["a permission that grants nothing", { permissions: { read: "admin" } }, "SCHEMA_INVALID /traits/owned/permissions/read"],
  ])("is refused with %s, whether an entity uses the trait or not", (_, more, expected) => {
    expect(reported({ traits: owned(more) })).toEqual([expected]);
    expect(reported({ traits: owned(more), entity: { traits: [] } })).toEqual([expected]);
  });

  it("holds in every package that ships with the compiler", () => {
    for (const pack of [STD_PACKAGE, ...Object.values(OFFICIAL_PACKS)]) {
      expect(validateTraitStructure(pack.traits), pack.package).toEqual([]);
    }
  });
});

describe("the traits of an entity", () => {
  it.each([
    ["written as text", { traits: "owned" }, ["SCHEMA_INVALID /entities/Note/traits"]],
    ["an entry that is no trait", { traits: [7] }, ["SCHEMA_INVALID /entities/Note/traits/0"]],
    ["an entry without a name", { traits: [{ exclude: [] }] }, ["SCHEMA_INVALID /entities/Note/traits/0/trait"]],
    ["a misspelled key of an entry", { traits: [{ trait: "owned", exlude: ["ownerId"] }] }, ["UNKNOWN_KEY /entities/Note/traits/0/exlude"]],
    ["`exclude` as text", { exclude: "ownerId" }, ["SCHEMA_INVALID /entities/Note/exclude"]],
    ["an unknown trait, once", { traits: ["ownd"], exclude: ["ownerId"] }, ["UNKNOWN_TRAIT /entities/Note/traits/0"]],
    ["an exclusion of what no trait has", { exclude: ["owner"] }, ["TRAIT_EXCLUDE_UNKNOWN /entities/Note/exclude/0"]],
    ["the same for one trait", { traits: [{ trait: "owned", exclude: ["owner"] }] }, ["TRAIT_EXCLUDE_UNKNOWN /entities/Note/traits/0/exclude/0"]],
    ["an exclusion without a trait", { traits: [], exclude: ["ownerId"] }, ["TRAIT_EXCLUDE_UNKNOWN /entities/Note/exclude/0"]],
  ])("are refused with %s", (_, entity, expected) => {
    expect(reported({ traits: owned(), entity })).toEqual(expected);
  });

  it("are those of `traits` and of `uses`", () => {
    const traits = { ...owned(), dated: { fields: { day: "date" } } };
    expect(Object.keys(compiled({ traits, entity: { uses: ["dated"] } }).fields)).toEqual(["title", "ownerId", "day"]);
  });

  it("does not hide what is wrong with the next entity", () => {
    const source = JSON.stringify({
      kerangka: "0.1",
      app: "two",
      entities: { A: { fields: [] }, B: { fieds: {}, fields: { name: "string" } } },
    });
    expect(problems(source).map((problem) => problem.path)).toEqual(["/entities/A/fields", "/entities/B/fieds"]);
  });
});

describe("the traits of a package", () => {
  let dir: string | undefined;
  afterEach(() => dir && fs.rmSync(dir, { recursive: true, force: true }));

  const withPackage = (trait: unknown) => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "kerangka-traits-"));
    fs.mkdirSync(path.join(dir, "house"));
    fs.writeFileSync(path.join(dir, "house/kerangka.json"), JSON.stringify({ package: "@acme/house", version: "1.0.0", traits: { owned: trait } }));
    return {
      source: model({ entity: { traits: ["owned"] }, root: { packages: { "./house": "1.0.0" } } }),
      sourcePath: path.join(dir, "kerangka.json"),
    };
  };

  it("bring their permissions along", () => {
    const { source, sourcePath } = withPackage({ fields: { ownerId: "string!" }, permissions: { delete: ["admin"] } });
    expect(compile(source, { sourcePath }).entities.Note!.permissions).toEqual({ delete: ["admin"] });
  });

  it("are held to the same shape, and named with their package", () => {
    const { source, sourcePath } = withPackage({ fields: { ownerId: "string!" }, permision: { delete: ["admin"] } });
    const [problem, ...more] = problems(source, sourcePath);
    expect(more).toEqual([]);
    expect(problem).toMatchObject({ code: "UNKNOWN_KEY", path: "/packages/.~1house" });
    expect(problem!.message).toBe("Unknown trait key 'permision'. (in package './house', at '/traits/owned/permision')");
  });
});
