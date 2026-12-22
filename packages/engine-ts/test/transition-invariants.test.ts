import { describe, expect, it } from "vitest";
import { compile } from "@kerangka/compiler";
import { loadEngine } from "../src/index.js";

/**
 * An invariant holds after every committed action (spec/semantics/invariants.md §3). One that
 * cannot be evaluated has not been shown to hold, so it stops the action as a false one does
 * (ADR-0008).
 */
const engine = loadEngine(
  compile({
    kerangka: "0.1",
    app: "invariants",
    entities: {
      Batch: {
        fields: {
          id: "string!",
          weight: "int!",
          boxes: "int!",
          status: "string! = 'open'",
        },
        invariants: [
          { id: "box-limit", assert: "weight / boxes <= 20", message: "A box holds at most 20 kg." },
        ],
        workflow: {
          field: "status",
          states: ["open", "packed"],
          initial: "open",
          transitions: { pack: { from: "open", to: "packed", then: [{ emit: "BatchPacked" }] } },
        },
        actions: { empty: { do: [{ set: { boxes: 0 } }] } },
      },
    },
  } as never)
);

const batch = { id: "b-1", weight: 40, boxes: 2, status: "open" };

describe("invariants on a transition and an action", () => {
  it("runs when they hold", () => {
    expect(engine.run("Batch", "pack", batch).record).toMatchObject({ status: "packed" });
  });

  it("refuses when one is false", () => {
    const result = engine.run("Batch", "pack", { ...batch, weight: 41 });

    expect(result).toMatchObject({ ok: false, code: "INVARIANT_FAILED", message: "A box holds at most 20 kg." });
  });

  it("refuses a transition when one cannot be evaluated", () => {
    const divided = { ...batch, boxes: 0 };
    expect(engine.validate("Batch", divided).errors.map((error) => error.code)).toEqual(["INVARIANT_EVALUATION_ERROR"]);

    const result = engine.run("Batch", "pack", divided);

    expect(result).toMatchObject({
      ok: false,
      error: "INVARIANT_EVALUATION_ERROR",
      code: "INVARIANT_EVALUATION_ERROR",
      message: "A box holds at most 20 kg.",
    });
    expect(result.record).toBeUndefined();
    expect(result.events ?? []).toEqual([]);
    expect(result.effects ?? []).toEqual([]);
  });

  it("refuses an action that leaves one that cannot be evaluated", () => {
    expect(engine.run("Batch", "empty", batch)).toMatchObject({ ok: false, code: "INVARIANT_EVALUATION_ERROR" });
  });
});
