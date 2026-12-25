import { Engine } from "@kerangka/engine-ts";
import { OFFICIAL_PACKS, STD_PACKAGE } from "@kerangka/std";
import { describe, expect, it } from "vitest";
import { compile, CompilerError } from "../src/index.js";

const doc = (types: Record<string, unknown>, fields: Record<string, unknown>, extra: Record<string, unknown> = {}) => ({
  kerangka: "0.1",
  app: "value-types",
  types,
  entities: { Doc: { fields } },
  ...extra,
});

function errors(types: Record<string, unknown>, fields: Record<string, unknown> = {}) {
  try {
    compile(JSON.stringify(doc(types, fields)));
    return [];
  } catch (error) {
    return (error as CompilerError).diagnostics;
  }
}

describe("named types", () => {
  it("replaces a scalar type by its base type and constraints", () => {
    const kir = compile(
      JSON.stringify(
        doc(
          { Score: { type: "integer", min: 0, max: 100 }, High: "Score >= 50", Tag: "enum(a, b, c)", Rate: "decimal(5,2) >= 0" },
          {
            plain: "Score",
            narrowed: "Score! >= 10 = 50",
            exclusive: "Score > 5",
            high: { type: "High", max: 90 },
            tags: "list(Score)",
            tag: { type: "Tag", values: ["a"] },
            rate: "Rate",
          }
        )
      )
    );
    const fields = kir.entities.Doc!.fields;
    expect(fields.plain).toMatchObject({ type: "integer", required: false, min: 0, max: 100 });
    expect(fields.narrowed).toMatchObject({ type: "integer", required: true, min: 10, max: 100, default: 50 });
    expect(fields.exclusive).toMatchObject({ type: "integer", min: 6, max: 100 });
    expect(fields.high).toMatchObject({ type: "integer", min: 50, max: 90 });
    expect(fields.tags).toMatchObject({ type: "list", element: { type: "integer", required: true, min: 0, max: 100 } });
    expect(fields.tag).toMatchObject({ type: "enum", values: ["a"] });
    expect(fields.rate).toMatchObject({ type: "decimal", precision: 5, scale: 2, min: 0 });
    expect(kir.types).toBeUndefined();
  });

  it("keeps what a trait says of its field, which only the server sets", () => {
    const kir = compile({
      kerangka: "0.1",
      app: "value-types",
      types: { Mail: "string <= 50" },
      traits: { signed: { fields: { signer: { type: "Mail!", system: true, immutable: true } } } },
      entities: { Doc: { traits: ["signed"], fields: { id: "string!" } } },
    } as never);
    expect(kir.entities.Doc!.fields.signer).toEqual({ type: "string", max: 50, required: true, system: true, immutable: true });
    expect(new Engine(kir).acceptWrite("Doc", { id: "d-1", signer: "someone@else" })).toEqual({ ok: true, values: { id: "d-1" } });
  });

  it("compiles object types under one name, with their nested types", () => {
    const kir = compile(
      JSON.stringify(
        doc(
          { Quote: { fields: { total: "std:Money!", lines: "list(Money)" }, rules: ["total.amount >= 0"] } },
          { quote: "Quote", price: "@kerangka/std:Money" },
          { events: { Priced: { fields: { price: "std:Money" } } } }
        )
      )
    );
    expect(Object.keys(kir.types!).sort()).toEqual(["Money", "Quote"]);
    expect(kir.entities.Doc!.fields.price!.type).toBe("Money");
    expect(kir.types!.Quote!.fields.total).toMatchObject({ type: "Money", required: true });
    expect(kir.types!.Quote!.fields.lines).toMatchObject({ type: "list", element: { type: "Money" } });
    expect(kir.types!.Quote!.rules![0]).toMatchObject({ id: "Quote_rule_1", message: "Quote must satisfy total.amount >= 0" });
    expect((kir.events as any).Priced.fields.price.type).toBe("Money");
  });

  it("gives a package type another name when an entity has its short one", () => {
    const kir = compile(
      JSON.stringify({
        kerangka: "0.1",
        app: "value-types",
        entities: { Address: { fields: { street: "string" } }, Doc: { fields: { at: "std:Address" } } },
      })
    );
    expect(kir.entities.Doc!.fields.at!.type).toBe("StdAddress");
  });

  it.each([
    ["TYPE_WIDENED", { Score: "int >= 0 <= 10" }, { a: "Score <= 11" }],
    ["TYPE_WIDENED", { Tag: "enum(a, b)" }, { a: { type: "Tag", values: ["a", "z"] } }],
    ["TYPE_WIDENED", { Name: "string!" }, { a: "Name?" }],
    ["TYPE_WIDENED", { P: { fields: { a: "int" } } }, { a: "P >= 1" }],
    ["TYPE_CYCLE", { A: "B", B: "A" }, {}],
    ["TYPE_CYCLE", { Node: { fields: { next: "Node" } } }, {}],
    ["TYPE_NAME_CLASH", { string: "int" }, {}],
    ["TYPE_NAME_CLASH", { Doc: "int" }, {}],
    ["UNKNOWN_KEY", { S: { type: "int", minimum: 1 } }, {}],
    ["UNKNOWN_KEY", { P: { fields: { a: "int" }, rule: [] } }, {}],
    ["UNKNOWN_TYPE", { S: "intt" }, {}],
    ["UNKNOWN_TYPE", { P: { fields: { a: "Nope" } } }, { p: "P" }],
    ["UNKNOWN_FIELD", { P: { fields: { a: "int" }, rules: ["b > 0"] } }, { p: "P" }],
    ["UNKNOWN_FUNCTION", { P: { fields: { a: "string" }, rules: ["length(a) == 3"] } }, { p: "P" }],
    ["TYPE_INVALID", { P: { fields: { a: { type: "int", compute: "1 + 1" } } } }, {}],
    ["TYPE_INVALID", { P: { fields: { a: "date = today()" } } }, {}],
  ])("refuses with %s: %j", (code, types, fields) => {
    const found = errors(types, fields);
    expect(found.map((d) => d.code)).toContain(code);
    const diagnostic = found.find((d) => d.code === code)!;
    expect(diagnostic.hint).toBeTruthy();
  });

  it("compiles every type of every official package", () => {
    for (const pack of [STD_PACKAGE, ...Object.values(OFFICIAL_PACKS)]) {
      const names = Object.keys(pack.types ?? {});
      if (names.length === 0) continue;
      const fields = Object.fromEntries(names.map((name, i) => [`f${i}`, name]));
      const kir = compile(JSON.stringify(doc({}, fields, pack === STD_PACKAGE ? {} : { packages: { [pack.package]: "*" } })));
      for (const [i, name] of names.entries()) {
        expect(Object.keys(kir.types ?? {}), `${pack.package} ${name}`).toContain(kir.entities.Doc!.fields[`f${i}`]!.type);
      }
    }
  });
});

it("expands the types of an event that is written as its fields", () => {
  const kir = compile({
    kerangka: "0.1",
    app: "events",
    types: { Score: "integer >= 0" },
    entities: { Doc: { fields: { id: "uuid" } } },
    events: { Rated: { score: "Score!", total: "std:Money", note: "string" } },
  } as never);
  expect(kir.events?.Rated).toMatchObject({
    score: { type: "integer", min: 0, required: true },
    total: { type: "Money" },
    note: "string",
  });
});
