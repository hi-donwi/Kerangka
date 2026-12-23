import { describe, expect, it } from "vitest";
import { compile } from "@kerangka/compiler";
import { loadEngine } from "../src/index.js";

const NOW = { now: "2026-01-31T08:00:00.000Z" };

describe("a computed field whose formula fails", () => {
  it("has no value, and not the one the caller sent", () => {
    const engine = loadEngine(
      compile(
        JSON.stringify({
          kerangka: "0.1",
          app: "rates",
          entities: {
            Batch: {
              fields: { total: "decimal(12,2)", count: "int", rate: { type: "decimal(12,2)", compute: "total / count" } },
              actions: { touch: { do: [{ set: { count: 0 } }] } },
            },
          },
        }),
      ),
    );
    const record = { total: "10.00", count: 4, rate: "1.00" };
    expect(engine.compute("Batch", record).rate).toBe(2.5);
    expect(engine.compute("Batch", { ...record, count: 0 }).rate).toBeNull();
    expect(engine.run("Batch", "touch", record).record).toMatchObject({ count: 0, rate: null });
  });
});

describe("a timer of a workflow", () => {
  const engine = loadEngine({
    entities: {
      Mail: {
        fields: { sendAt: { type: "datetime" }, status: { type: "string" } },
        workflow: {
          transitions: {
            queue: { from: "draft", to: "queued" },
            send: { from: "queued", to: "sent", timer: { at: "sendAt" } },
          },
        },
        actions: { remind: { do: [{ after: "soon" }] }, skip: { do: [{ transition: "queue" }] } },
      },
    },
  });
  const timers = (sendAt: unknown) =>
    engine.run("Mail", "queue", { id: "m-1", status: "draft", sendAt }, {}, undefined, NOW);

  it("starts at the moment its field holds, and not at all when the field is empty", () => {
    const at = "2026-02-01T09:00:00.000Z";
    expect(timers(at).effects).toContainEqual(expect.objectContaining({ type: "timer", at, action: "Mail.send" }));
    expect(timers(null)).toMatchObject({ ok: true, effects: [{ type: "persist" }] });
    expect(engine.schedules("Mail", { id: "m-1", status: "queued" }, NOW.now)).toEqual([]);
  });

  it("refuses a moment or a duration that is none", () => {
    expect(timers("soon")).toMatchObject({ ok: false, code: "TIMER_INVALID" });
    expect(engine.run("Mail", "remind", { status: "draft" })).toMatchObject({ ok: false, code: "TIMER_INVALID" });
  });

  it("moves the state the workflow has by default from a statement", () => {
    expect(engine.run("Mail", "skip", { status: "draft" }).record).toMatchObject({ status: "queued" });
  });
});
