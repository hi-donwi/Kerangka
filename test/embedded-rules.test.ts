import { describe, expect, it } from "vitest";
import { compile, declaredStoreRules } from "@kerangka/compiler";
import { MemoryStore } from "@kerangka/ports";
import { hosts } from "./hosts.js";

/** A row that breaks a rule of its embedded entity is refused by every way to write a record. */
const kir = compile({
  kerangka: "0.1",
  app: "embedded-rules",
  entities: {
    Line: {
      embedded: true,
      fields: { qty: "int!", price: "int!", sub: { type: "int", required: true, compute: "qty * price" } },
      rules: [{ id: "worth", message: "A line is for 10 or more", check: "sub >= 10" }],
    },
    Order: {
      fields: { id: "string!", lines: "list(Line)", total: { type: "int", compute: "sum(lines, sub)" } },
      actions: { add: { input: { line: "Line!" }, do: [{ append: { lines: "input.line" } }] } },
    },
  },
} as never);

describe.each(hosts)("the rows of a record written through %s", (_, host) => {
  it("are held to their rules, which are asked about what is computed", async () => {
    const store = new MemoryStore(undefined, declaredStoreRules(kir));
    await host(kir, store, async (send) => {
      const [good, bad] = [{ qty: 2, price: 5 }, { qty: 1, price: 5, sub: 99 }];
      const refused = { status: 422, body: { code: "INPUT_INVALID", errors: [{ field: "lines.0", code: "RULE_FAILED" }] } };

      expect(await send("POST", "/api/Order", { id: "a", lines: [bad] })).toMatchObject(refused);
      expect(await store.get("Order", "a")).toBeNull();

      const made = await send("POST", "/api/Order", { id: "a", lines: [good] });
      expect(made).toMatchObject({ status: 201, body: { total: 10, lines: [{ sub: 10 }] } });
      expect(await send("PUT", "/api/Order/a", { lines: [bad] })).toMatchObject(refused);
      expect((await send("POST", "/api/Order/a/actions/add", { line: bad })).status).toBe(422);
      const added = await send("POST", "/api/Order/a/actions/add", { line: good });
      expect(added.status).toBe(200);
      expect(await store.get("Order", "a")).toMatchObject({ total: 20, lines: [{ sub: 10 }, { sub: 10 }] });
    });
  });
});
