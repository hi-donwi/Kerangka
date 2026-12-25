import { describe, expect, it } from "vitest";
import { compile } from "@kerangka/compiler";
import { MemoryStore } from "@kerangka/ports";
import { hosts } from "./hosts.js";

/** A rule or an invariant over a computed field is asked about the value that is stored. */
const kir = compile({
  kerangka: "0.1",
  app: "shop",
  entities: {
    Line: { embedded: true, fields: { qty: "int!", price: "decimal(12,2)!" } },
    Order: {
      fields: {
        id: "string!",
        lines: "list(Line)!",
        size: "enum(small, large)",
        total: { type: "decimal(12,2)", required: true, max: 500, compute: "sum(lines, qty * price)" },
        fee: { type: "int", compute: "fee(size)" },
      },
      rules: [{ id: "minimum", check: "total >= 10", message: "An order is for 10 or more", field: "total" }],
      invariants: [{ id: "not_100", assert: "total != 100", message: "An order is not for 100" }],
    },
  },
  decisions: {
    fee: {
      inputs: [{ name: "size", type: "string" }],
      outputs: [{ name: "fee", type: "int" }],
      hitPolicy: "first",
      rows: [{ size: "small", fee: 1 }, { size: "large", fee: 2 }],
    },
  },
} as never);

const lines = (qty: number) => [{ qty, price: "5.00" }];
const codes = (answer: { body: Record<string, any> }) =>
  (answer.body.errors ?? []).map((error: { field?: string; code: string }) => `${error.field ?? ""}:${error.code}`);

describe.each(hosts)("a rule over a computed field on %s", (_, host) => {
  const order = { id: "a", size: "small", lines: lines(4) };

  it("holds for a new record by what it computes", () =>
    host(kir, new MemoryStore(), async (send) => {
      const created = await send("POST", "/api/Order", order);
      expect([created.status, Number(created.body.total), created.body.fee]).toEqual([201, 20, 1]);
      const small = await send("POST", "/api/Order", { ...order, id: "b", lines: lines(1) });
      expect([small.status, codes(small)]).toEqual([422, ["total:RULE_FAILED"]]);
      const even = await send("POST", "/api/Order", { ...order, id: "c", lines: lines(20) });
      expect([even.status, codes(even)]).toEqual([422, [":INVARIANT_FAILED"]]);
      const large = await send("POST", "/api/Order", { ...order, id: "d", lines: lines(200) });
      expect([large.status, codes(large)]).toEqual([422, ["total:MAX_CONSTRAINT"]]);
    }));

  it("is asked about the value after a change, not about the stored one", () =>
    host(kir, new MemoryStore(), async (send) => {
      await send("POST", "/api/Order", order);
      const small = await send("PUT", "/api/Order/a", { lines: lines(1) });
      expect([small.status, codes(small)]).toEqual([422, ["total:RULE_FAILED"]]);
      const more = await send("PUT", "/api/Order/a", { lines: lines(6), size: "large" });
      expect([more.status, Number(more.body.total), more.body.fee]).toEqual([200, 30, 2]);

      const tool = await send("POST", "/api/mcp/call", { name: "update_order", arguments: { id: "a", patch: { lines: lines(1) } } });
      expect(JSON.stringify(tool.body)).toContain("INPUT_INVALID");
      expect(Number((await send("GET", "/api/Order/a")).body.total)).toBe(30);
    }));

  it("names the input that is wrong, not the table that cannot decide without it", () =>
    host(kir, new MemoryStore(), async (send) => {
      const wrong = await send("POST", "/api/Order", { ...order, size: "medium" });
      expect([wrong.status, codes(wrong)]).toEqual([422, ["size:INVALID_ENUM_VALUE"]]);
      const undecided = await send("POST", "/api/Order", { id: "a", lines: lines(4) });
      expect([undecided.status, codes(undecided)]).toEqual([422, []]);
    }));
});
