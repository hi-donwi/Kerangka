import { describe, expect, it } from "vitest";
import { MemoryStore, ReferenceConstraintError, type MemoryStoreReference } from "../src/index.js";

const references: MemoryStoreReference[] = [
  { entity: "Appointment", field: "contact", target: "Contact" },
  { entity: "Employee", field: "manager", target: "Employee" },
];

async function seeded() {
  const store = new MemoryStore(undefined, { references });
  await store.create("Contact", { id: "c1", name: "Ada" });
  await store.create("Contact", { id: "c2", name: "Grace" });
  return store;
}

async function refusal(run: () => Promise<unknown>): Promise<ReferenceConstraintError> {
  try {
    await run();
  } catch (err) {
    expect(err).toBeInstanceOf(ReferenceConstraintError);
    return err as ReferenceConstraintError;
  }
  throw new Error("expected the store to refuse");
}

describe("MemoryStore with references", () => {
  it("accepts a reference to a record that exists", async () => {
    const store = await seeded();
    const created = await store.create("Appointment", { id: "a1", contact: "c1" });
    expect(created).toMatchObject({ id: "a1", contact: "c1" });
  });

  it("refuses a create that points at a record that does not exist", async () => {
    const store = await seeded();
    const err = await refusal(() => store.create("Appointment", { id: "a1", contact: "nobody" }));
    expect(err.kind).toBe("missing-target");
    expect(err.entityName).toBe("Appointment");
    expect(err.recordId).toBe("a1");
    expect((await store.find("Appointment")).total).toBe(0);
  });

  it("treats a missing, null or blank reference as no reference", async () => {
    const store = await seeded();
    await store.create("Appointment", { id: "a1" });
    await store.create("Appointment", { id: "a2", contact: null });
    await store.create("Appointment", { id: "a3", contact: "" });
    expect((await store.find("Appointment")).total).toBe(3);
  });

  it("refuses a reference that is not a key", async () => {
    const store = await seeded();
    const err = await refusal(() => store.create("Appointment", { id: "a1", contact: { id: "c1" } }));
    expect(err.kind).toBe("missing-target");
  });

  it("accepts a numeric key that names an existing record", async () => {
    const store = new MemoryStore(undefined, { references });
    await store.create("Contact", { id: 7 });
    await store.create("Appointment", { id: "a1", contact: 7 });
    expect((await store.find("Appointment")).total).toBe(1);
  });

  it("refuses an update that points at a record that does not exist and leaves the record as it was", async () => {
    const store = await seeded();
    await store.create("Appointment", { id: "a1", contact: "c1" });
    const err = await refusal(() => store.update("Appointment", "a1", { contact: "nobody" }));
    expect(err.kind).toBe("missing-target");
    expect(await store.get("Appointment", "a1")).toMatchObject({ contact: "c1" });
  });

  it("accepts an update that moves a reference to another existing record", async () => {
    const store = await seeded();
    await store.create("Appointment", { id: "a1", contact: "c1" });
    const updated = await store.update("Appointment", "a1", { contact: "c2" });
    expect(updated).toMatchObject({ contact: "c2" });
  });

  it("does not check a reference the update leaves alone", async () => {
    const seed = new Map([["Appointment", new Map([["a1", { id: "a1", contact: "gone", title: "x" }]])]]);
    const store = new MemoryStore(seed, { references });
    const updated = await store.update("Appointment", "a1", { contact: "gone", title: "y" });
    expect(updated).toMatchObject({ contact: "gone", title: "y" });
  });

  it("refuses to delete a record another still points to", async () => {
    const store = await seeded();
    await store.create("Appointment", { id: "a1", contact: "c1" });
    const err = await refusal(() => store.delete("Contact", "c1"));
    expect(err.kind).toBe("in-use");
    expect(err.entityName).toBe("Contact");
    expect(err.recordId).toBe("c1");
    expect(await store.get("Contact", "c1")).not.toBeNull();
  });

  it("deletes a record once nothing points to it, and one nobody points to", async () => {
    const store = await seeded();
    await store.create("Appointment", { id: "a1", contact: "c1" });
    expect(await store.delete("Contact", "c2")).toBe(true);
    expect(await store.delete("Appointment", "a1")).toBe(true);
    expect(await store.delete("Contact", "c1")).toBe(true);
  });

  it("does not block a soft delete, and counts a soft deleted referrer as still there", async () => {
    const store = await seeded();
    await store.create("Appointment", { id: "a1", contact: "c1" });
    expect(await store.delete("Contact", "c1", { soft: true })).toBe(true);
    await store.delete("Appointment", "a1", { soft: true });
    const err = await refusal(() => store.delete("Contact", "c2").then(() => store.delete("Contact", "c1")));
    expect(err.kind).toBe("in-use");
  });

  it("lets a record that points at itself be deleted", async () => {
    const store = new MemoryStore(undefined, { references });
    await store.create("Employee", { id: "e1" });
    await store.update("Employee", "e1", { manager: "e1" });
    expect(await store.delete("Employee", "e1")).toBe(true);
  });

  it("refuses to delete a manager while a report points at them", async () => {
    const store = new MemoryStore(undefined, { references });
    await store.create("Employee", { id: "boss" });
    await store.create("Employee", { id: "e2", manager: "boss" });
    const err = await refusal(() => store.delete("Employee", "boss"));
    expect(err.kind).toBe("in-use");
  });

  it("rolls a transaction back when a reference is refused inside it", async () => {
    const store = await seeded();
    await expect(
      store.transaction(async (tx) => {
        await tx.create("Appointment", { id: "a1", contact: "c1" });
        await tx.create("Appointment", { id: "a2", contact: "nobody" });
      })
    ).rejects.toBeInstanceOf(ReferenceConstraintError);
    expect((await store.find("Appointment")).total).toBe(0);
  });

  it("checks nothing when it is given no references", async () => {
    const store = new MemoryStore();
    await store.create("Appointment", { id: "a1", contact: "nobody" });
    await store.create("Contact", { id: "c1" });
    await store.create("Appointment", { id: "a2", contact: "c1" });
    expect(await store.delete("Contact", "c1")).toBe(true);
  });
});
