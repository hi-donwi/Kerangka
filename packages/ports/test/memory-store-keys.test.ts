import { describe, expect, it } from "vitest";
import { MemoryStore, UniqueConstraintError } from "../src/index.js";

async function refusal(run: () => Promise<unknown>): Promise<UniqueConstraintError> {
  try {
    await run();
  } catch (err) {
    expect(err).toBeInstanceOf(UniqueConstraintError);
    return err as UniqueConstraintError;
  }
  throw new Error("expected the store to refuse");
}

describe("MemoryStore ids", () => {
  it("never hands out the id of a record that is still there, after an earlier one was deleted", async () => {
    const store = new MemoryStore();
    const first = await store.create("Item", { name: "one" });
    const second = await store.create("Item", { name: "two" });
    await store.delete("Item", String(first.id));
    const third = await store.create("Item", { name: "three" });

    expect(third.id).not.toBe(second.id);
    expect((await store.get("Item", String(second.id)))?.name).toBe("two");
    expect((await store.find("Item")).total).toBe(2);
  });

  it("does not hand out the id of a deleted record again", async () => {
    const store = new MemoryStore();
    const first = await store.create("Item", { name: "one" });
    await store.delete("Item", String(first.id));
    const next = await store.create("Item", { name: "two" });
    expect(next.id).not.toBe(first.id);
  });

  it("skips a number that a record was created with on purpose", async () => {
    const store = new MemoryStore();
    await store.create("Item", { id: "1", name: "chosen" });
    const generated = await store.create("Item", { name: "generated" });
    expect(generated.id).not.toBe("1");
    expect((await store.get("Item", "1"))?.name).toBe("chosen");
  });

  it("reads a blank id as no id", async () => {
    const store = new MemoryStore();
    const a = await store.create("Item", { id: "", name: "a" });
    const b = await store.create("Item", { id: null, name: "b" });
    expect(a.id).toBeTruthy();
    expect(b.id).toBeTruthy();
    expect(a.id).not.toBe(b.id);
  });

  it("refuses a second record with the same id and keeps the first", async () => {
    const store = new MemoryStore();
    await store.create("Item", { id: "a", name: "first" });
    const err = await refusal(() => store.create("Item", { id: "a", name: "second" }));
    expect(err.entityName).toBe("Item");
    expect(err.field).toBe("id");
    expect((await store.get("Item", "a"))?.name).toBe("first");
    expect((await store.find("Item")).total).toBe(1);
  });

  it("lets two entities use the same id", async () => {
    const store = new MemoryStore();
    await store.create("Item", { id: "a" });
    await expect(store.create("Other", { id: "a" })).resolves.toMatchObject({ id: "a" });
  });

  it("refuses the id of a soft deleted record, as its row is still there", async () => {
    const store = new MemoryStore();
    await store.create("Item", { id: "a" });
    await store.delete("Item", "a", { soft: true });
    await refusal(() => store.create("Item", { id: "a" }));
  });
});

describe("MemoryStore with keys", () => {
  const keys = { Contact: "code", Note: "id" };

  it("stores a record under the value it has in its key", async () => {
    const store = new MemoryStore(undefined, { keys });
    await store.create("Contact", { code: "ada", name: "Ada" });
    expect(await store.get("Contact", "ada")).toMatchObject({ id: "ada", code: "ada", name: "Ada" });
  });

  it("refuses a second record with the same key and names the key", async () => {
    const store = new MemoryStore(undefined, { keys });
    await store.create("Contact", { code: "ada", name: "Ada" });
    const err = await refusal(() => store.create("Contact", { code: "ada", name: "Again" }));
    expect(err.field).toBe("code");
    expect((await store.find("Contact")).total).toBe(1);
  });

  it("lets a reference point at the key value", async () => {
    const store = new MemoryStore(undefined, {
      keys,
      references: [{ entity: "Note", field: "contact", target: "Contact" }],
    });
    await store.create("Contact", { code: "ada" });
    await expect(store.create("Note", { contact: "ada" })).resolves.toMatchObject({ contact: "ada" });
  });

  it("keeps the old fallback for a store that was not told its keys", async () => {
    const store = new MemoryStore();
    await store.create("Product", { sku: "p-1" });
    expect(await store.get("Product", "p-1")).toMatchObject({ sku: "p-1" });
  });
});

describe("MemoryStore with unique fields", () => {
  const uniques = [{ entity: "Contact", field: "email" }];

  async function seeded() {
    const store = new MemoryStore(undefined, { uniques });
    await store.create("Contact", { id: "c1", email: "ada@example.com" });
    await store.create("Contact", { id: "c2", email: "grace@example.com" });
    return store;
  }

  it("refuses a create that repeats a value and names the field", async () => {
    const store = await seeded();
    const err = await refusal(() => store.create("Contact", { id: "c3", email: "ada@example.com" }));
    expect(err.entityName).toBe("Contact");
    expect(err.field).toBe("email");
    expect((await store.find("Contact")).total).toBe(2);
  });

  it("accepts a value nobody holds", async () => {
    const store = await seeded();
    await expect(store.create("Contact", { id: "c3", email: "new@example.com" })).resolves.toBeTruthy();
  });

  it("allows missing and null values while treating an empty string as a value", async () => {
    const store = await seeded();
    await store.create("Contact", { id: "c3", email: "" });
    await store.create("Contact", { id: "c4" });
    await store.create("Contact", { id: "c5", email: null });
    const err = await refusal(() => store.create("Contact", { id: "c6", email: "" }));
    expect(err.field).toBe("email");
    expect((await store.find("Contact")).total).toBe(5);
  });

  it("refuses an update that takes a value another record holds", async () => {
    const store = await seeded();
    const err = await refusal(() => store.update("Contact", "c2", { email: "ada@example.com" }));
    expect(err.field).toBe("email");
    expect((await store.get("Contact", "c2"))?.email).toBe("grace@example.com");
  });

  it("accepts an update that keeps the value it already has", async () => {
    const store = await seeded();
    await expect(
      store.update("Contact", "c1", { email: "ada@example.com", name: "Ada" })
    ).resolves.toMatchObject({ name: "Ada" });
  });

  it("accepts an update of another field", async () => {
    const store = await seeded();
    await expect(store.update("Contact", "c1", { name: "Ada Lovelace" })).resolves.toBeTruthy();
  });

  it("lets a value go once the record that held it is deleted", async () => {
    const store = await seeded();
    await store.delete("Contact", "c1");
    await expect(store.create("Contact", { id: "c3", email: "ada@example.com" })).resolves.toBeTruthy();
  });

  it("keeps a soft deleted record's value taken, as its row is still there", async () => {
    const store = await seeded();
    await store.delete("Contact", "c1", { soft: true });
    await refusal(() => store.create("Contact", { id: "c3", email: "ada@example.com" }));
  });

  it("holds each entity to its own fields", async () => {
    const store = await seeded();
    await expect(store.create("Company", { id: "k1", email: "ada@example.com" })).resolves.toBeTruthy();
  });

  it("checks nothing when it was not told any unique field", async () => {
    const store = new MemoryStore();
    await store.create("Contact", { id: "c1", email: "ada@example.com" });
    await expect(store.create("Contact", { id: "c2", email: "ada@example.com" })).resolves.toBeTruthy();
  });
});
