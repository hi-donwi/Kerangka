import { describe, expect, it } from "vitest";
import { compile, type CompilerError } from "../src/index.js";

/**
 * `readFilter` reached the IR as a string, and the engine only accepted an object
 * (`typeof entity.readFilter === "object"`), so a declared read filter did nothing. These tests
 * pin the IR shape, because the failure they prevent is invisible: a model that declares a
 * read filter compiles cleanly, runs, and enforces nothing.
 */
const compileEntity = (entity: Record<string, unknown>, extra: Record<string, unknown> = {}) =>
  compile(
    JSON.stringify({
      kerangka: "0.1",
      app: "rf",
      ...extra,
      entities: { Doc: entity }
    })
  );

describe("a declared readFilter reaches the IR as a predicate", () => {
  it("lowers it for an entity that uses no trait", () => {
    // The common case, and the one that used to leak: this path returned early with the filter
    // still a string.
    const kir = compileEntity({
      fields: { id: "string!", tenantId: "string!" },
      readFilter: "tenantId == actor.tenantId"
    });

    expect(kir.entities.Doc!.readFilter).toEqual([
      "==",
      ["get", "tenantId"],
      ["actor", "tenantId"]
    ]);
  });

  it("is not a string, whatever the model says", () => {
    const kir = compileEntity({
      fields: { id: "string!", status: "string" },
      readFilter: "status == 'open'"
    });

    expect(typeof kir.entities.Doc!.readFilter).not.toBe("string");
  });

  it("leaves the IR's readFilter absent when the model declares none", () => {
    const kir = compileEntity({ fields: { id: "string!" } });

    expect(kir.entities.Doc!.readFilter).toBeUndefined();
  });
});

describe("a trait's readFilter combines with the entity's as predicates", () => {
  // `ownerId` comes from the trait, not from the entity: declaring it in both is
  // TRAIT_FIELD_COLLISION, which is the compiler working correctly.
  const withTrait = () =>
    compile(
      JSON.stringify({
        kerangka: "0.1",
        app: "rf",
        traits: {
          Owned: {
            readFilter: "ownerId == actor.id",
            fields: { ownerId: "string!" }
          }
        },
        entities: {
          Doc: {
            fields: { id: "string!", tenantId: "string!" },
            readFilter: "tenantId == actor.tenantId",
            uses: ["Owned"]
          }
        }
      })
    );

  it("ANDs the two filters", () => {
    // Previously `(${a}) && (${b})`, a longer string, which the engine then dropped whole — so
    // adding a trait filter used to discard the entity's own.
    expect(withTrait().entities.Doc!.readFilter).toEqual([
      "and",
      ["==", ["get", "tenantId"], ["actor", "tenantId"]],
      ["==", ["get", "ownerId"], ["actor", "id"]]
    ]);
  });

  it("keeps the trait filter when the entity declares none", () => {
    const kir = compile(
      JSON.stringify({
        kerangka: "0.1",
        app: "rf",
        traits: { Owned: { readFilter: "ownerId == actor.id", fields: { ownerId: "string!" } } },
        entities: { Doc: { fields: { id: "string!" }, uses: ["Owned"] } }
      })
    );

    expect(kir.entities.Doc!.readFilter).toEqual(["==", ["get", "ownerId"], ["actor", "id"]]);
  });
});

describe("a readFilter that cannot be lowered fails the build", () => {
  // Before this, a model with an unusable read filter compiled and shipped. Now the author
  // finds out at the point where they can still do something about it.
  const refusal = (document: Record<string, unknown>) => {
    try {
      compile(JSON.stringify({ kerangka: "0.1", app: "rf", ...document }));
    } catch (error) {
      return (error as CompilerError).diagnostics;
    }
    return [];
  };
  const doc = (readFilter: string) => ({ Doc: { fields: { id: "string!", email: "string", n: "int", ok: "bool" }, readFilter } });
  const at = (path: string) => [expect.objectContaining({ code: "READ_FILTER_INVALID", path })];

  it("reports a filter naming `user`, which is neither the record nor the caller", () => {
    expect(refusal({ entities: doc("email == user.email") })).toEqual(at("/entities/Doc/readFilter"));
  });

  it("reports a filter that does not parse", () => {
    expect(refusal({ entities: doc("tenantId ==") })).toEqual(at("/entities/Doc/readFilter"));
  });

  it("reports a bad trait readFilter, not just the entity's", () => {
    const traits = { Broken: { readFilter: "x == user.x", fields: { x: "string!" } } };
    expect(refusal({ traits, entities: { Doc: { fields: { id: "string!" }, uses: ["Broken"] } } })).toEqual(
      at("/traits/Broken/readFilter")
    );
  });

  it.each(["len(email) > 0", "lower(email) == 'a'", "n + 1 == 4", "coalesce(n, 0) < 5", "(n < 5) == true", "n < today()", "true", "'x'"])(
    "reports `%s`, which failed every list that found a record",
    (source) => {
      expect(refusal({ entities: doc(source) })).toEqual(at("/entities/Doc/readFilter"));
    }
  );
});
