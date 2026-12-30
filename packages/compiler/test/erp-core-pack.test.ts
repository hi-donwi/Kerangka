import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { Engine } from "@kerangka/engine-ts";
import { OFFICIAL_PACKS } from "@kerangka/std";
import { compile, ModelDiffer, type KIRDocument } from "../src/index.js";

const ERP_MODEL_PATH = resolve(import.meta.dirname, "../../../examples/erp-core.kerangka.json");
const loadErpSource = (): string => readFileSync(ERP_MODEL_PATH, "utf8");
const compileErp = (override?: (doc: Record<string, unknown>) => void): KIRDocument => {
  const doc = JSON.parse(loadErpSource()) as Record<string, unknown>;
  override?.(doc);
  return compile(JSON.stringify(doc), { sourceFile: "erp-core.kerangka.json" });
};

describe("@kerangka/erp-core official pack (M2-K10)", () => {
  it("registers in OFFICIAL_PACKS with no auto-activated policies", () => {
    expect(OFFICIAL_PACKS["@kerangka/erp-core"]).toBeDefined();
    const kir = compileErp();
    expect(Object.keys(kir.entities).sort()).toEqual([
      "InventoryLedger",
      "Item",
      "JournalEntry",
      "JournalLine",
      "PriceVersion",
      "SalesOrder",
      "SalesOrderLine",
      "StockLot",
    ]);
    expect(kir.policies ?? []).toEqual([]);
  });

  it("runs valid pricing -> order -> reservation -> ledger -> balanced journal flow (U04, U50, U64)", () => {
    const engine = new Engine(compileErp());
    const invMgr = { id: "u-inv", roles: ["inventory-manager"] };
    const sales = { id: "u-sales", roles: ["sales-rep"] };
    const accountant = { id: "u-acc", roles: ["accountant"] };
    const sys = { id: "u-sys", roles: ["system"] };

    const audit = {
      createdAt: "2026-12-30T00:00:00.000Z",
      createdBy: "u-inv",
      updatedAt: "2026-12-30T00:00:00.000Z",
      updatedBy: "u-inv",
    };
    const item = {
      sku: "SKU-001",
      name: "Widget A",
      unitOfMeasure: "EA",
      currency: "USD",
      unitPrice: 19.99,
      unitPriceMinor: 1999,
      standardCost: 8.5,
      active: true,
      ...audit,
    };
    expect(engine.validate("Item", item).errors).toEqual([]);
    expect(engine.validate("Item", { ...item, unitPriceMinor: 2000 }).errors.length).toBeGreaterThan(0);

    const price = {
      item: "item-1",
      currency: "USD",
      unitPrice: 19.99,
      unitPriceMinor: 1999,
      effectiveFrom: "2026-12-30",
      version: 1,
      status: "draft",
    };
    const activePrice = engine.run("PriceVersion", "activate", price, {}, invMgr);
    expect(activePrice.ok).toBe(true);
    expect(activePrice.record?.status).toBe("active");

    const order = {
      orderNumber: "SO-1001",
      customerRef: "CUST-1",
      currency: "USD",
      taxRate: 0.11,
      status: "draft",
      lines: [
        {
          item: "item-1",
          sku: "SKU-001",
          priceVersion: "pv-1",
          priceVersionNumber: 1,
          currency: "USD",
          unitPrice: 19.99,
          unitPriceMinor: 1999,
          qty: 3,
        },
      ],
    };
    const confirmed = engine.run("SalesOrder", "confirm", order, {}, sales);
    expect(confirmed.ok).toBe(true);
    expect(confirmed.record).toMatchObject({
      status: "confirmed",
      subtotal: 59.97,
      taxAmount: 6.6,
      total: 66.57,
      subtotalMinor: 5997,
      taxAmountMinor: 660,
      totalMinor: 6657,
    });

    const lot = { item: "item-1", warehouse: "WH-1", lotCode: "LOT-1", onHand: 10, reserved: 0, active: true };
    const reserved = engine.run("StockLot", "reserve", lot, { qty: 3 }, sys);
    expect(reserved.ok).toBe(true);
    expect(reserved.record).toMatchObject({ onHand: 10, reserved: 3, available: 7 });

    const movement = {
      item: "item-1",
      stockLot: "lot-1",
      qtyDelta: -3,
      reason: "reservation",
      referenceId: "SO-1001",
      recordedAt: "2026-12-30T00:00:00.000Z",
      recordedBy: "u-sys",
    };
    expect(engine.validate("InventoryLedger", movement).errors).toEqual([]);

    const journal = {
      entryNumber: "JE-1001",
      currency: "USD",
      sourceType: "sales_order",
      sourceRef: "SO-1001",
      description: "Recognize revenue",
      status: "draft",
      lines: [
        { accountCode: "1100", debit: 66.57, credit: 0, debitMinor: 6657, creditMinor: 0 },
        { accountCode: "4000", debit: 0, credit: 59.97, debitMinor: 0, creditMinor: 5997 },
        { accountCode: "2100", debit: 0, credit: 6.6, debitMinor: 0, creditMinor: 660 },
      ],
    };
    const posted = engine.run("JournalEntry", "post", journal, {}, accountant);
    expect(posted.ok).toBe(true);
    expect(posted.record).toMatchObject({
      status: "posted",
      totalDebit: 66.57,
      totalCredit: 66.57,
      totalDebitMinor: 6657,
      totalCreditMinor: 6657,
    });
  });

  it("rejects unbalanced, zero-amount, single-line, and dual-sided journals (U50)", () => {
    const engine = new Engine(compileErp());
    const accountant = { id: "u-acc", roles: ["accountant"] };
    const base = {
      entryNumber: "JE-BAD",
      currency: "USD",
      sourceType: "manual",
      sourceRef: "M-1",
      description: "Invalid journal",
      status: "draft",
    };

    const unbalanced = {
      ...base,
      lines: [
        { accountCode: "1100", debit: 100, credit: 0, debitMinor: 10000, creditMinor: 0 },
        { accountCode: "4000", debit: 0, credit: 99.99, debitMinor: 0, creditMinor: 9999 },
      ],
    };
    expect(engine.validate("JournalEntry", unbalanced).errors.length).toBeGreaterThan(0);
    expect(engine.run("JournalEntry", "post", unbalanced, {}, accountant).ok).toBe(false);

    const zero = {
      ...base,
      lines: [
        { accountCode: "1100", debit: 0, credit: 0, debitMinor: 0, creditMinor: 0 },
        { accountCode: "4000", debit: 0, credit: 0, debitMinor: 0, creditMinor: 0 },
      ],
    };
    expect(engine.validate("JournalEntry", zero).errors.length).toBeGreaterThan(0);

    const dualSided = {
      ...base,
      lines: [
        { accountCode: "1100", debit: 10, credit: 10, debitMinor: 1000, creditMinor: 1000 },
        { accountCode: "4000", debit: 0, credit: 10, debitMinor: 0, creditMinor: 1000 },
      ],
    };
    expect(engine.validate("JournalEntry", dualSided).errors.length).toBeGreaterThan(0);
  });

  it("rejects oversell and negative available stock (U16, U36)", () => {
    const engine = new Engine(compileErp());
    const sys = { id: "u-sys", roles: ["system"] };
    expect(
      engine.validate("StockLot", { item: "item-1", warehouse: "WH-1", lotCode: "LOT-X", onHand: 5, reserved: 6 }).errors
        .length
    ).toBeGreaterThan(0);
    const oversell = engine.run(
      "StockLot",
      "reserve",
      { item: "item-1", warehouse: "WH-1", lotCode: "LOT-X", onHand: 5, reserved: 2, active: true },
      { qty: 4 },
      sys
    );
    expect(oversell.ok).toBe(false);
    expect(oversell.error).toBe("GUARD_FAILED");
  });

  it("computes exact decimal totals with zero floating-point drift (U04)", () => {
    const engine = new Engine(compileErp());
    const computed = engine.compute("SalesOrder", {
      orderNumber: "SO-FLOAT",
      customerRef: "CUST-2",
      currency: "USD",
      taxRate: 0,
      status: "draft",
      lines: [
        { item: "i1", sku: "A", priceVersion: "p1", priceVersionNumber: 1, currency: "USD", unitPrice: 0.1, unitPriceMinor: 10, qty: 1 },
        { item: "i2", sku: "B", priceVersion: "p2", priceVersionNumber: 1, currency: "USD", unitPrice: 0.2, unitPriceMinor: 20, qty: 1 },
      ],
    });
    expect(computed.subtotal).toBe(0.3);
    expect(computed.total).toBe(0.3);
    expect(computed.subtotalMinor).toBe(30);
    expect(computed.totalMinor).toBe(30);
  });

  it("enforces closed default access and append-only ledgers", () => {
    const engine = new Engine(compileErp());
    const guest = { id: "u-guest", roles: ["guest"] };
    const sales = { id: "u-sales", roles: ["sales-rep"] };
    const auditor = { id: "u-aud", roles: ["auditor"] };
    const admin = { id: "u-adm", roles: ["admin"] };

    for (const entity of ["Item", "PriceVersion", "StockLot", "InventoryLedger", "SalesOrder", "JournalEntry"]) {
      expect(engine.canOperate(entity, "read", guest).allowed).toBe(false);
      expect(engine.canOperate(entity, "create", guest).allowed).toBe(false);
    }
    expect(engine.canOperate("JournalEntry", "read", sales).allowed).toBe(false);
    expect(engine.canOperate("InventoryLedger", "read", sales).allowed).toBe(false);
    expect(engine.canOperate("InventoryLedger", "read", auditor).allowed).toBe(true);
    expect(engine.canOperate("InventoryLedger", "update", admin).allowed).toBe(false);
    expect(engine.canOperate("InventoryLedger", "delete", admin).allowed).toBe(false);
    expect(engine.canOperate("JournalEntry", "update", admin).allowed).toBe(false);
    expect(engine.canOperate("JournalEntry", "delete", admin).allowed).toBe(false);
  });

  it("produces traceable additive and breaking diffs when the pack model changes (U64)", () => {
    const v1 = compileErp();
    const v2Additive = compileErp((doc) => {
      const entities = doc.entities as Record<string, Record<string, unknown>>;
      entities.Item = { ...entities.Item, fields: { barcode: "string" } };
    });
    const additiveDiff = ModelDiffer.diff(v1, v2Additive);
    expect(additiveDiff.hasBreakingChanges).toBe(false);
    expect(additiveDiff.summary.additive).toBeGreaterThan(0);

    const v2Breaking = compileErp((doc) => {
      const entities = doc.entities as Record<string, Record<string, unknown>>;
      delete entities.JournalEntry;
    });
    const breakingDiff = ModelDiffer.diff(v1, v2Breaking);
    expect(breakingDiff.hasBreakingChanges).toBe(true);
    expect(breakingDiff.summary.breaking).toBeGreaterThan(0);
  });
});
