/**
 * Records written under a later model, read and changed after the host returns to an earlier one.
 * Acceptance: U68 (moving one company forward and back).
 */

import { describe, expect, it } from "vitest";
import { compile } from "@kerangka/compiler";
import { D1Store } from "../src/index.js";
import { FakeD1Database } from "./fake-d1.js";

const model = (more: Record<string, string>) =>
  compile({ kerangka: "0.1", app: "tickets", entities: { Ticket: { fields: { id: "string!", title: "string", note: "string", ...more } } } } as never);
const earlier = model({});
const later = model({ place: "string", seat: "string unique", tags: "list(string)", paid: "boolean", total: "decimal" });
const added = { place: "Gate 2", seat: "A-1", tags: ["x", "y"], paid: false, total: "10.50" };

describe("D1 adapter (json): a return to an earlier model", () => {
  async function returned() {
    const d1 = new FakeD1Database();
    const open = (kir: typeof earlier) => new D1Store({ d1, kir, layout: "json" });
    await open(later).create("Ticket", { id: "t-1", title: "First", note: null, ...added });
    return { d1, before: open(earlier), after: () => open(later) };
  }

  it("answers only what the present model declares", async () => {
    const { before } = await returned();
    const record = await before.get<Record<string, unknown>>("Ticket", "t-1");
    expect(record).toMatchObject({ id: "t-1", title: "First", note: null });
    for (const field of Object.keys(added)) {
      expect(record).not.toHaveProperty(field);
      expect((await before.find<Record<string, unknown>>("Ticket")).items[0]).not.toHaveProperty(field);
    }
  });

  it("still changes the record, and keeps the other values for the later model", async () => {
    const { before, after } = await returned();
    const record = await before.get<Record<string, unknown>>("Ticket", "t-1");
    const changed = await before.update("Ticket", "t-1", { ...record, title: "Changed" }, { expectedVersion: 1 });
    expect(changed).toMatchObject({ title: "Changed", note: null, version: 2 });
    await before.transaction(async (tx) => {
      await tx.update("Ticket", "t-1", { note: "Twice" });
      await tx.update("Ticket", "t-1", { title: "Last" });
    });
    expect(await after().get("Ticket", "t-1")).toMatchObject({ title: "Last", note: "Twice", ...added });
    expect((await after().find("Ticket", { place: "Gate 2" })).items).toHaveLength(1);
    await expect(after().create("Ticket", { id: "t-2", seat: "A-1" })).rejects.toThrow(/unique/);
  });

  it("removes every trace of a deleted record", async () => {
    const { d1, before, after } = await returned();
    await before.delete("Ticket", "t-1");
    for (const table of ["_d1_rows", "_d1_fields", "_d1_unique"]) {
      expect(await d1.prepare(`SELECT COUNT(*) AS n FROM "${table}"`).first("n")).toBe(0);
    }
    await after().create("Ticket", { id: "t-2", seat: "A-1" });
  });
});
