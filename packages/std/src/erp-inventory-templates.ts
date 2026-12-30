/**
 * ERP Core Pack — Inventory and Append-Only Ledger Templates
 * Specification Version: 0.1
 * Status: Draft
 * License: Apache-2.0
 */

import type { StdEntityTemplate } from "./types.js";

export const ERP_INVENTORY_TEMPLATES: Record<string, StdEntityTemplate> = {
  stockLot: {
    template: "stockLot",
    type: "entity",
    description: "Lot-tracked stock balance enforcing non-negative available quantity (onHand >= reserved)",
    params: {
      item: { default: "Item", description: "item entity held in this lot" },
      warehouseRole: { default: "warehouse-staff", description: "role allowed to receive and ship stock" },
      inventoryRole: { default: "inventory-manager", description: "role allowed to manage stock lots" },
      systemRole: { default: "system", description: "automated role for reservation commands" },
      adminRole: { default: "admin", description: "administrative role" },
    },
    traits: ["std:auditable"],
    fields: {
      item: "ref(${item})!",
      warehouse: "string!",
      lotCode: "string! unique",
      onHand: "int! >= 0 = 0",
      reserved: "int! >= 0 = 0",
      available: { type: "int", compute: "onHand - reserved" },
      active: "bool! = true",
    },
    invariants: [
      {
        id: "non-negative-available-stock",
        assert: "onHand >= 0 && reserved >= 0 && reserved <= onHand",
        message: "Reserved stock cannot exceed on-hand stock",
      },
    ],
    permissions: {
      read: ["${warehouseRole}", "${inventoryRole}", "${systemRole}", "${adminRole}"],
      create: ["${inventoryRole}", "${adminRole}"],
      update: ["${inventoryRole}", "${adminRole}"],
      delete: [],
    },
    actions: {
      receive: {
        roles: ["${warehouseRole}", "${inventoryRole}", "${adminRole}"],
        input: { qty: "int! >= 1" },
        when: "active == true",
        run: { onHand: "onHand + input.qty" },
      },
      reserve: {
        roles: ["${inventoryRole}", "${systemRole}", "${adminRole}"],
        input: { qty: "int! >= 1" },
        when: "active == true && onHand - reserved >= input.qty",
        run: { reserved: "reserved + input.qty" },
      },
      release: {
        roles: ["${inventoryRole}", "${systemRole}", "${adminRole}"],
        input: { qty: "int! >= 1" },
        when: "reserved >= input.qty",
        run: { reserved: "reserved - input.qty" },
      },
      ship: {
        roles: ["${warehouseRole}", "${inventoryRole}", "${adminRole}"],
        input: { qty: "int! >= 1" },
        when: "reserved >= input.qty && onHand >= input.qty",
        run: { onHand: "onHand - input.qty", reserved: "reserved - input.qty" },
      },
    },
  },
  inventoryLedger: {
    template: "inventoryLedger",
    type: "entity",
    description: "Append-only stock movement ledger; updates and deletes are denied",
    params: {
      item: { default: "Item", description: "item entity moved" },
      stockLot: { default: "StockLot", description: "stock lot entity affected" },
      warehouseRole: { default: "warehouse-staff", description: "role allowed to record movements" },
      inventoryRole: { default: "inventory-manager", description: "role allowed to read and record movements" },
      auditorRole: { default: "auditor", description: "role allowed to audit movements" },
      systemRole: { default: "system", description: "automated writer role" },
      adminRole: { default: "admin", description: "administrative role" },
    },
    fields: {
      item: "ref(${item})!",
      stockLot: "ref(${stockLot})!",
      qtyDelta: "int!",
      reason: "enum(receipt, reservation, release, shipment, return, adjustment)!",
      referenceId: "string!",
      recordedAt: { type: "datetime!", default: "now()" },
      recordedBy: "string!",
    },
    invariants: [
      {
        id: "nonzero-qty-delta",
        assert: "qtyDelta != 0",
        message: "Stock movement quantity delta cannot be zero",
      },
    ],
    permissions: {
      read: ["${warehouseRole}", "${inventoryRole}", "${auditorRole}", "${adminRole}"],
      create: ["${warehouseRole}", "${inventoryRole}", "${systemRole}", "${adminRole}"],
      update: [],
      delete: [],
    },
  },
};
