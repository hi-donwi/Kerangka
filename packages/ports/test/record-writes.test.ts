import { describe, expect, it } from "vitest";
import { MemoryStore, RecordWrites, TransactionGate, VersionConflictError, versionRead } from "../src/index.js";

const soon = (ms = 1) => new Promise((resolve) => setTimeout(resolve, ms));

describe("RecordWrites", () => {
  const add = async (store: MemoryStore, id: string) => {
    const read = (await store.get<Record<string, unknown>>("Counter", id))!;
    await soon();
    await store.update("Counter", id, { value: (read.value as number) + 1 }, { expectedVersion: versionRead(read) });
  };

  it("counts every one of many changes to one record", async () => {
    const store = new MemoryStore();
    const writes = new RecordWrites();
    await store.create("Counter", { id: "c", value: 0 });
    await Promise.all(Array.from({ length: 50 }, () => writes.run("Counter", "c", undefined, () => add(store, "c"))));
    expect((await store.get<Record<string, unknown>>("Counter", "c"))?.value).toBe(50);
  });

  it("starts over when another process changed the record first", async () => {
    const store = new MemoryStore();
    await store.create("Counter", { id: "c", value: 0 });
    // Each has its own queue, as two servers on one database do.
    const processes = [new RecordWrites(), new RecordWrites(), new RecordWrites()];
    await Promise.all(processes.map((writes) => writes.run("Counter", "c", undefined, () => add(store, "c"))));
    expect((await store.get<Record<string, unknown>>("Counter", "c"))?.value).toBe(3);
  });

  it("gives up on a record that never stands still, and says why", async () => {
    let tried = 0;
    const change = new RecordWrites().run("Counter", "c", undefined, async () => {
      tried += 1;
      throw new VersionConflictError("Counter", "c", 1, 2);
    });
    await expect(change).rejects.toThrow(VersionConflictError);
    expect(tried).toBe(8);
  });

  it("does not repeat a change that failed for another reason, and lets the next one through", async () => {
    const writes = new RecordWrites();
    let tried = 0;
    const failed = writes.run("Counter", "c", undefined, async () => {
      tried += 1;
      throw new Error("Guard");
    });
    const next = writes.run("Counter", "c", undefined, async () => "next");
    await expect(failed).rejects.toThrow("Guard");
    expect(await next).toBe("next");
    expect(tried).toBe(1);
  });

  it("changes different records at the same time", async () => {
    const writes = new RecordWrites();
    let running = 0;
    let most = 0;
    const change = async () => {
      most = Math.max(most, (running += 1));
      await soon(5);
      running -= 1;
    };
    await Promise.all([
      writes.run("Counter", "a", undefined, change),
      writes.run("Counter", "b", undefined, change),
      writes.run("Counter", "a", "tenant", change),
    ]);
    expect(most).toBe(3);
  });

  it("reads no version out of what is not one", () => {
    expect(versionRead({ version: 3 })).toBe(3);
    for (const record of [undefined, null, {}, { version: "1.0" }, { version: null }]) expect(versionRead(record)).toBeUndefined();
  });
});

describe("TransactionGate", () => {
  it("runs one transaction after the other, and what waits in between", async () => {
    const gate = new TransactionGate();
    const log: string[] = [];
    await Promise.all([
      gate.transaction(async () => {
        log.push("a begins");
        await soon(3);
        await gate.enter(() => log.push("a works"));
        log.push("a ends");
      }),
      gate.enter(() => log.push("other")),
      gate.transaction(async () => void log.push("b")),
    ]);
    expect(log.slice(0, 3)).toEqual(["a begins", "a works", "a ends"]);
    expect(log.slice(3).sort()).toEqual(["b", "other"]);
  });

  it("holds the outer transaction's own work back while one is nested in it", async () => {
    const gate = new TransactionGate();
    const log: string[] = [];
    await gate.transaction(async (outer) => {
      const nested = gate.transaction(async ({ depth }) => {
        log.push(`depth ${depth}`);
        await soon(2);
        log.push("nested ends");
      });
      await Promise.all([nested, gate.enter(() => log.push("outer works"), outer)]);
    });
    expect(log).toEqual(["depth 1", "nested ends", "outer works"]);
  });

  it("opens again after a transaction that failed", async () => {
    const gate = new TransactionGate();
    await expect(gate.transaction(async () => { throw new Error("no"); })).rejects.toThrow("no");
    expect(await gate.enter(() => "open")).toBe("open");
  });

  it("lets work that a transaction left running through once it is over", async () => {
    const gate = new TransactionGate();
    let late: Promise<string> | undefined;
    await gate.transaction(async () => {
      late = soon(3).then(() => gate.enter(() => "late"));
    });
    expect(await late).toBe("late");
  });
});
