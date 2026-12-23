import { describe, expect, it } from "vitest";
import { compile } from "../src/index.js";

/** Each of these compiled. The policy then ran for every event or for none, and the list showed every record. */
const model = (rest: object = {}, order: object = {}) => ({
  kerangka: "0.1",
  app: "shop",
  entities: {
    Order: { fields: { id: "string!", status: "string", archived: "bool" }, actions: { close: { then: [{ set: { status: "'closed'" } }] } }, ...order },
  },
  events: { Paid: { order: "ref(Order)!", amount: "decimal(12,2)" } },
  ...rest,
});

function diagnostics(doc: object): string[] {
  try {
    compile(doc as never);
    return [];
  } catch (error) {
    return (error as { diagnostics: { code: string; path: string }[] }).diagnostics.map(({ code, path }) => `${code} ${path}`);
  }
}

describe("a policy", () => {
  const policy = (rest: object) => model({ policies: { close: { on: "Paid", run: "Order.close", target: "event.order", ...rest } } });

  it("has its condition parsed", () => {
    const { policies } = compile(policy({ when: "event.amount > 100" }) as never);
    expect((policies as Record<string, { when: unknown }>).close!.when).toMatchObject({ $expr: ">" });
  });

  it.each([
    [{ when: "event.amount >" }, "EXPRESSION_ERROR /policies/close/when"],
    [{ when: 100 }, "POLICY_INVALID /policies/close/when"],
    [{ wen: "event.amount > 100" }, "POLICY_INVALID /policies/close/wen"],
    [{ on: undefined }, "POLICY_INVALID /policies/close"],
    [{ run: undefined }, "POLICY_INVALID /policies/close"],
  ])("with %j is refused", (part, problem) => {
    expect(diagnostics(policy(part))).toEqual([problem]);
  });
});

describe("a query", () => {
  const query = (rest: object) => model({ queries: { open: { from: "Order", ...rest } } });

  it.each([
    [{ wehre: "status == 'open'" }, "QUERY_INVALID /queries/open/wehre"],
    [{ from: undefined }, "QUERY_INVALID /queries/open"],
    [{ orderBy: "status desc" }, "QUERY_INVALID /queries/open/orderBy"],
    [{ select: "status" }, "QUERY_INVALID /queries/open/select"],
    [{ from: "Ordr" }, "UNKNOWN_ENTITY /queries/open/from"],
    [{ where: "statu != 'closed'" }, "UNKNOWN_FIELD /queries/open/where"],
    [{ select: ["id", "statu"] }, "UNKNOWN_FIELD /queries/open/select"],
    [{ orderBy: ["-statu"] }, "UNKNOWN_FIELD /queries/open/orderBy"],
  ])("with %j is refused", (part, problem) => {
    expect(diagnostics(query(part))).toEqual([problem]);
  });

  it("may name the fields that a store adds, and the one of the tenant", () => {
    const part = { where: "createdAt < now() && orgId != null", select: ["id", "version"], orderBy: ["-updatedAt"] };
    expect(diagnostics({ ...query(part), multitenancy: { strategy: "discriminator", field: "orgId" } })).toEqual([]);
    expect(diagnostics(query({ where: "orgId != null" }))).toEqual(["UNKNOWN_FIELD /queries/open/where"]);
  });
});

describe("a readFilter", () => {
  it.each(["!archivd", "status == 'open' || !archivd", "archivd == actor.archived"])("with a field that is not there is refused: %s", (readFilter) => {
    expect(diagnostics(model({}, { readFilter }))).toEqual(["UNKNOWN_FIELD /entities/Order/readFilter"]);
  });

  it("may name a field of a trait", () => {
    const traits = { owned: { fields: { ownerId: "string" }, readFilter: "ownerId == actor.id" } };
    expect(diagnostics(model({ traits }, { traits: ["owned"], readFilter: "!archived" }))).toEqual([]);
  });
});
