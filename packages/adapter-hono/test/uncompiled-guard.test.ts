import { describe, expect, it } from "vitest";
import { compile } from "@kerangka/compiler";
import { MemoryStore } from "@kerangka/ports";
import { createKerangkaHonoApp } from "../src/index.js";

describe("a guard that was not compiled", () => {
  it.each(["transitions/finish", "actions/bill"])("answers %s with 501 and stores nothing", async (operation) => {
    const kir = compile({
      kerangka: "0.1",
      app: "guards",
      entities: {
        Task: {
          fields: { id: "string!", hours: "int!", billed: "boolean", status: "string! = 'open'" },
          workflow: {
            field: "status",
            states: ["open", "done"],
            initial: "open",
            transitions: { finish: { from: "open", to: "done" } },
          },
          actions: { bill: { do: [{ set: { billed: true } }] } },
        },
      },
    } as never);
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const task = (kir as any).entities.Task;
    task.workflow.transitions.finish.when = "hours > 0";
    task.actions.bill.when = "hours > 0";
    const store = new MemoryStore();
    await store.create("Task", { id: "t-1", hours: 2, status: "open" });

    const res = await createKerangkaHonoApp(kir, { store }).request(`/api/task/t-1/${operation}`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: "{}",
    });

    expect(res.status).toBe(501);
    expect(await res.json()).toMatchObject({ code: "GUARD_UNSUPPORTED" });
    const stored = await store.get<Record<string, unknown>>("Task", "t-1");
    expect(stored).toMatchObject({ status: "open" });
    expect(stored?.billed ?? null).toBeNull();
  });
});
