import { describe, expect, it, vi } from "vitest";
import { CommitHooks } from "../src/commit-hooks.js";
import { TransactionGate } from "../src/transaction-gate.js";

function withMissingAsyncLocalStorage<R>(run: () => Promise<R>): Promise<R> {
  const proc = globalThis.process as { getBuiltinModule?: (id: string) => unknown };
  const original = proc.getBuiltinModule;
  const spy = vi.spyOn(proc, "getBuiltinModule").mockImplementation((id: string) => {
    if (id === "node:async_hooks") return undefined;
    return original?.call(proc, id);
  });
  return run().finally(() => spy.mockRestore());
}

describe("async context fallback without AsyncLocalStorage", () => {
  it("fails closed instead of attaching overlapping CommitHooks transactions to the wrong rollback", async () => {
    await withMissingAsyncLocalStorage(async () => {
      const hooks = CommitHooks.of({});
      const effects: string[] = [];
      let started!: () => void;
      let release!: () => void;
      const begun = new Promise<void>((resolve) => { started = resolve; });
      const wait = new Promise<void>((resolve) => { release = resolve; });

      const first = hooks.transaction(async () => {
        started();
        await wait;
        throw new Error("cancel A");
      }).catch((err: Error) => err.message);

      await begun;
      await expect(
        hooks.transaction(async () => {
          await hooks.afterCommit(async () => { effects.push("committed B"); });
        })
      ).rejects.toThrow(/AsyncLocalStorage/);

      release();
      expect(await first).toBe("cancel A");
      expect(effects).toEqual([]);
    });
  });

  it("allows sequential CommitHooks transactions when AsyncLocalStorage is absent", async () => {
    await withMissingAsyncLocalStorage(async () => {
      const hooks = CommitHooks.of({});
      const effects: string[] = [];
      await hooks.transaction(async () => {
        await hooks.afterCommit(async () => { effects.push("first"); });
      });
      await hooks.transaction(async () => {
        await hooks.afterCommit(async () => { effects.push("second"); });
      });
      expect(effects).toEqual(["first", "second"]);
    });
  });

  it("fails closed for ambient TransactionGate calls during an open transaction without AsyncLocalStorage", async () => {
    await withMissingAsyncLocalStorage(async () => {
      const gate = new TransactionGate();
      let started!: () => void;
      let release!: () => void;
      const begun = new Promise<void>((resolve) => { started = resolve; });
      const wait = new Promise<void>((resolve) => { release = resolve; });

      const first = gate.transaction(async () => {
        started();
        await wait;
      });
      await begun;
      await expect(gate.enter(() => "ambient")).rejects.toThrow(/AsyncLocalStorage/);
      release();
      await first;
    });
  });
});
