import { describe, expect, it } from "vitest";
import { compile } from "@kerangka/compiler";
import { loadEngine } from "../src/index.js";

/** Small amounts go through on their own, and everything else waits for a person. */
const model = {
  kerangka: "0.1",
  app: "payments",
  decisions: {
    route: {
      hitPolicy: "first",
      inputs: [{ name: "amount", type: "decimal" }],
      outputs: [{ name: "status", type: "string" }],
      rows: [
        { amount: "[0..100]", status: "approved" },
        { amount: "-", status: "waiting" },
      ],
    },
  },
  entities: {
    Payment: {
      fields: { amount: "decimal(12,2)", status: { type: "string", compute: "route(amount)" } },
    },
  },
};

describe("a decision row with a range", () => {
  const engine = loadEngine(compile(JSON.stringify(model)));

  it("does not approve a record without the amount it decides on", () => {
    expect(engine.compute("Payment", { amount: "50.00" }).status).toBe("approved");
    expect(engine.compute("Payment", {}).status).toBe("waiting");
    expect(engine.compute("Payment", { amount: null }).status).toBe("waiting");
    expect(engine.compute("Payment", { amount: "" }).status).toBe("waiting");
  });
});
