import { describe, expect, it } from "vitest";
import {
  compile,
  generateAsyncAPI,
  generateCode,
  generateGraphQL,
  generateJSONSchema,
  generateMcpTools,
  generateOpenAPI,
  generateUIDL,
} from "../src/index.js";

const kir = compile(
  JSON.stringify({
    kerangka: "0.1",
    app: "value-types",
    types: { Score: "int >= 0 <= 100", Stop: { fields: { at: "Address!", score: "Score" } } },
    entities: {
      Doc: {
        fields: { score: "Score", total: "Money", stops: "list(Stop)" },
        actions: { rate: { input: { tip: "Money", score: "Score" } } },
      },
    },
    events: { Rated: { total: "Money!" } },
  })
);

describe("named types in projections", () => {
  it("describes an object type as a component that takes no other key", () => {
    const api = generateOpenAPI(kir) as any;
    expect(api.components.schemas.Doc.properties).toMatchObject({
      score: { type: "integer", minimum: 0, maximum: 100 },
      total: { $ref: "#/components/schemas/Money" },
      stops: { type: "array", items: { $ref: "#/components/schemas/Stop" } },
    });
    expect(api.components.schemas.Money).toMatchObject({ type: "object", required: ["amount"], additionalProperties: false });
    expect(api.components.schemas.Stop.properties.at).toEqual({ $ref: "#/components/schemas/Address" });
    expect((generateJSONSchema(kir) as any).$defs.Doc.properties.total).toEqual({ $ref: "#/$defs/Money" });
    expect((generateAsyncAPI(kir) as any).components.schemas.RatedData.properties.total).toEqual({ $ref: "#/components/schemas/Money" });
  });

  it("writes it out in a tool, and names it in GraphQL", () => {
    const tool = generateMcpTools(kir).find((t) => t.name === "action_doc_rate")!;
    expect((tool.inputSchema as any).properties.input.properties.tip).toMatchObject({ type: "object", additionalProperties: false });
    const sdl = generateGraphQL(kir);
    expect(sdl).toContain("total: Money");
    expect(sdl).toContain("tip: MoneyInput");
    expect(sdl).toContain("input StopInput {\n  at: AddressInput!\n  score: Int\n}");
  });

  it.each(["typescript", "python", "go", "rust", "dart", "java"] as const)("gives it a type of its own in %s", (target) => {
    const code = generateCode(kir, target);
    expect(code).toMatch(/(interface|class|struct|record)\s+Money\b|type Money struct/);
    expect(code).toMatch(/(interface|class|struct|record)\s+Stop\b|type Stop struct/);
  });
});

describe("named types in screens", () => {
  it("edits a value field by field", () => {
    const screens = JSON.stringify(generateUIDL(kir));
    expect(screens).toContain('"path":"state.form.total.amount"');
    expect(screens).toContain('"$bind":"state.form.total.currency"');
  });
});
