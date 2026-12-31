import { afterEach, describe, expect, it } from "vitest";
import { CommitHooks } from "../src/commit-hooks.js";

const processLike = process as unknown as { getBuiltinModule?: (id: string) => unknown };
const original = processLike.getBuiltinModule;

afterEach(() => {
  processLike.getBuiltinModule = original;
});

describe("CommitHooks without AsyncLocalStorage (U45)", () => {
  it("allows explicitly nested work and still rejects overlapping ambient scopes", async () => {
    processLike.getBuiltinModule = undefined;
    const hooks = new CommitHooks();
    const committed: string[] = [];

    await hooks.transaction(async () => {
      await expect(hooks.transaction(async () => undefined)).rejects.toThrow(/AsyncLocalStorage/);
      await hooks.transaction(async () => {
        await hooks.afterCommit(async () => void committed.push("nested"));
      }, true);
      expect(committed).toEqual([]);
    });

    expect(committed).toEqual(["nested"]);
  });
});
