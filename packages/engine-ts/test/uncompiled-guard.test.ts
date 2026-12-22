import { describe, expect, it } from "vitest";
import { compile } from "@kerangka/compiler";
import { loadEngine } from "../src/index.js";

/**
 * A guard passes only when it evaluates to `true` (spec/semantics/rules.md section 3). One the
 * engine cannot evaluate, such as source text in a model that was not compiled, is refused and not
 * skipped (ADR-0008).
 */
const source = {
  kerangka: "0.1",
  app: "guards",
  entities: {
    Task: {
      fields: { id: "string!", hours: "int!", status: "string! = 'open'" },
      workflow: {
        field: "status",
        states: ["open", "done"],
        initial: "open",
        transitions: { finish: { from: "open", to: "done", when: "hours > 0" } },
      },
      actions: { bill: { when: "hours > 0", do: [{ emit: "TaskBilled" }] } },
    },
  },
};

const idle = { id: "t-1", hours: 0, status: "open" };
const worked = { ...idle, hours: 2 };

/** The compiled model, with both guards replaced by `when`. */
function engineWithGuard(when: unknown) {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const kir = JSON.parse(JSON.stringify(compile(source as never))) as any;
  kir.entities.Task.workflow.transitions.finish.when = when;
  kir.entities.Task.actions.bill.when = when;
  return loadEngine(kir);
}

describe("a guard that was not compiled", () => {
  it.each(["finish", "bill"])("holds %s back in a compiled model", (operation) => {
    const engine = loadEngine(compile(source as never));

    expect(engine.run("Task", operation, idle)).toMatchObject({ ok: false, code: "GUARD_FAILED" });
    expect(engine.run("Task", operation, worked)).toMatchObject({ ok: true });
  });

  it.each(["finish", "bill"])("refuses %s when the guard is source text", (operation) => {
    const engine = engineWithGuard("hours > 0");

    for (const record of [idle, worked]) {
      expect(engine.can("Task", operation, record)).toMatchObject({ allowed: false, code: "GUARD_UNSUPPORTED" });
      expect(engine.plan("Task", operation, record)).toMatchObject({ ok: false, code: "GUARD_UNSUPPORTED" });
      const result = engine.run("Task", operation, record);
      expect(result).toMatchObject({ ok: false, error: "GUARD_UNSUPPORTED", code: "GUARD_UNSUPPORTED" });
      expect(result.record).toBeUndefined();
    }
  });

  it.each([["an empty text", ""], ["true", true], ["false", false], ["a number", 0]])("refuses a guard that is %s", (_, when) => {
    expect(engineWithGuard(when).can("Task", "finish", worked)).toMatchObject({ allowed: false, code: "GUARD_UNSUPPORTED" });
  });

  it("takes an absent guard, or null, as no guard", () => {
    for (const when of [undefined, null]) {
      expect(engineWithGuard(when).run("Task", "finish", idle)).toMatchObject({ ok: true });
    }
  });

  it("does not offer the operation", () => {
    expect(engineWithGuard("hours > 0").available("Task", worked)).toEqual([]);
  });

  it("records the refusal in the guard step of the trace", () => {
    const { trace } = engineWithGuard("hours > 0").run("Task", "finish", worked, {}, undefined, { trace: true });

    expect(trace?.steps).toContainEqual(expect.objectContaining({ step: "guard", passed: false }));
  });
});
