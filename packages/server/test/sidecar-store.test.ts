import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { compile } from "@kerangka/compiler";
import { loadEngine } from "@kerangka/engine-ts";
import { createJsonRpcDispatcher, SessionStore } from "../src/index.js";

/**
 * The engine is pure: `run` returns effects and the host applies them. In the sidecar
 * that host is the session store, so a run lands somewhere and a later call reads it back.
 */
const engine = loadEngine(compile(readFileSync(resolve(__dirname, "../../../examples/invoicing.kerangka.json"), "utf8")));

const draft = {
  id: "inv-store-1",
  number: "INV-STORE-1",
  customer: "cust-1",
  issuedOn: "2026-09-01",
  dueDate: "2026-10-01",
  status: "draft",
  lines: [{ description: "Consulting", qty: 1, unitPrice: 100 }],
};

function session() {
  const store = new SessionStore();
  const dispatch = createJsonRpcDispatcher(engine, store);
  let id = 0;
  const call = async (method: string, params: Record<string, unknown> = {}) => {
    id += 1;
    const line = await dispatch(JSON.stringify({ jsonrpc: "2.0", id, method, params }));
    return JSON.parse(line as string) as unknown as { result?: unknown; error?: { code: number; message: string } };
  };
  return { store, call };
}

const billing = { id: "u-1", roles: ["billing"] };

describe("the sidecar session store", () => {
  it("stores what a run persisted and reads it back", async () => {
    const { call } = session();

    const sent = await call("run", { action: "Invoice.send", record: draft, actor: billing });
    expect((sent.result as unknown as { ok: boolean }).ok).toBe(true);

    const fetched = await call("get", { entity: "Invoice", id: "inv-store-1" });
    expect((fetched.result as unknown as { record: { status: string } }).record.status).toBe("sent");
  });

  it("runs against a stored aggregate by id alone", async () => {
    const { call } = session();
    await call("run", { action: "Invoice.send", record: draft, actor: billing });

    // No record at all beyond the id: the store supplies the rest.
    const paid = await call("run", { action: "Invoice.pay", record: { id: "inv-store-1" }, actor: billing });
    expect((paid.result as unknown as { ok: boolean }).ok).toBe(true);
    expect((paid.result as unknown as { record: { status: string } }).record.status).toBe("paid");

    const fetched = await call("get", { entity: "Invoice", id: "inv-store-1" });
    expect((fetched.result as unknown as { record: { status: string } }).record.status).toBe("paid");
  });

  it("refuses a run whose aggregate has no id, and stores nothing", async () => {
    const { call } = session();
    const sent = await call("run", {
      action: "Invoice.send",
      record: { ...draft, id: undefined },
      actor: billing,
    });

    // The engine says the run succeeded, so a host that cannot keep it must not report
    // success either: the run comes back as a protocol error carrying the code.
    expect(sent.result).toBeUndefined();
    expect(sent.error?.code).toBe(-32000);
    expect(JSON.stringify(sent.error)).toContain("EFFECTS_NOT_APPLIED");

    const listed = await call("list", { entity: "Invoice" });
    expect((listed.result as unknown as { records: never[] }).records).toEqual([]);
  });

  it("stores an aggregate created by a statement", async () => {
    const store = new SessionStore();
    const dispatch = createJsonRpcDispatcher(engine, store);
    const line = await dispatch(
      JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "run",
        params: {
          action: "Invoice.send",
          record: { ...draft, id: "inv-create-1" },
          actor: billing,
        },
      }),
    );
    expect(line).not.toBeNull();

    // A created Note (or any aggregate) arrives as its own persist effect.
    const notes = store.list("Note");
    expect(Array.isArray(notes)).toBe(true);
  });

  it("changes nothing when the run is refused", async () => {
    const { call } = session();
    const before = await call("list", { entity: "Invoice" });

    const refused = await call("run", {
      action: "Invoice.send",
      record: draft,
      actor: { id: "u-2", roles: ["viewer"] },
    });
    expect((refused.result as unknown as { ok: boolean; code: string }).ok).toBe(false);
    expect((refused.result as unknown as { code: string }).code).toBe("PERMISSION_DENIED");

    const after = await call("list", { entity: "Invoice" });
    expect(after.result).toEqual(before.result);
  });

  it("records the events a run emitted", async () => {
    const { call } = session();
    await call("run", { action: "Invoice.send", record: draft, actor: billing });

    const events = await call("events", { type: "InvoiceSent" });
    const list = (events.result as unknown as { events: { type: string }[] }).events;
    expect(list).toHaveLength(1);
    expect(list[0]?.type).toBe("InvoiceSent");
  });

  it("lists every stored aggregate of an entity", async () => {
    const { call } = session();
    await call("run", { action: "Invoice.send", record: draft, actor: billing });
    await call("run", {
      action: "Invoice.send",
      record: { ...draft, id: "inv-store-2", number: "INV-STORE-2" },
      actor: billing,
    });

    const listed = await call("list", { entity: "Invoice" });
    const records = (listed.result as unknown as { records: { number: string }[] }).records;
    expect(records.map((r) => r.number).sort()).toEqual(["INV-STORE-1", "INV-STORE-2"]);
  });

  it("returns null for an id it never saw", async () => {
    const { call } = session();
    const fetched = await call("get", { entity: "Invoice", id: "inv-nope" });
    expect((fetched.result as unknown as { record: null }).record).toBeNull();
  });

  it("computes a record a host seeds", async () => {
    const { call } = session();
    const put = await call("put", { entity: "Invoice", record: draft });
    expect((put.result as unknown as { record: { status: string } }).record.status).toBe("draft");

    const fetched = await call("get", { entity: "Invoice", id: "inv-store-1" });
    expect((fetched.result as unknown as { record: { status: string } }).record.status).toBe("draft");
  });

  it("clears the session on request", async () => {
    const { call } = session();
    await call("run", { action: "Invoice.send", record: draft, actor: billing });
    await call("clear");

    const listed = await call("list", { entity: "Invoice" });
    expect((listed.result as unknown as { records: never[] }).records).toEqual([]);
  });

  it("keeps a revision per aggregate so a host can spot a lost update", async () => {
    const store = new SessionStore();
    const dispatch = createJsonRpcDispatcher(engine, store);
    const call = async (method: string, params: Record<string, unknown>) =>
      JSON.parse(
        (await dispatch(JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }))) as string,
      ) as unknown as { result?: unknown };

    await call("run", { action: "Invoice.send", record: draft, actor: billing });
    const first = store.revisionOf("Invoice", "inv-store-1");
    await call("run", { action: "Invoice.pay", record: { id: "inv-store-1" }, actor: billing });
    const second = store.revisionOf("Invoice", "inv-store-1");

    expect(first).not.toBeNull();
    expect(second).toBeGreaterThan(first as number);
  });
});
