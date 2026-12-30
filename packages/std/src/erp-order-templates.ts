/**
 * ERP Core Pack — Sales Order and Double-Entry Journal Templates
 * Specification Version: 0.1
 * Status: Draft
 * License: Apache-2.0
 *
 * Reusable sales order lines with deterministic decimal/minor-unit rounding and
 * double-entry journal entries enforcing balanced, strictly positive postings.
 */

import type { StdEntityTemplate } from "./types.js";

export const ERP_ORDER_TEMPLATES: Record<string, StdEntityTemplate> = {
  salesOrderLine: {
    template: "salesOrderLine",
    type: "entity",
    description: "Embedded sales order line with a versioned price snapshot and exact minor-unit subtotal",
    params: {
      item: { default: "Item", description: "catalog item entity" },
      priceVersion: { default: "PriceVersion", description: "price version entity snapshotted on the line" },
    },
    embedded: true,
    fields: {
      item: "ref(${item})!",
      sku: "string!",
      priceVersion: "ref(${priceVersion})!",
      priceVersionNumber: "int! >= 1",
      currency: "string! = USD",
      unitPrice: "decimal(14,2)! >= 0",
      unitPriceMinor: "int! >= 0",
      qty: "int! >= 1",
      lineSubtotal: { type: "decimal(14,2)", compute: "round(unitPrice * qty, 2)" },
      lineSubtotalMinor: { type: "int", compute: "unitPriceMinor * qty" },
    },
    invariants: [
      {
        id: "order-line-currency-iso",
        assert: "len(currency) == 3",
        message: "Order line currency must be a 3-letter ISO 4217 code",
      },
      {
        id: "order-line-minor-unit-match",
        assert: "round(unitPrice * 100, 0) == unitPriceMinor",
        message: "Order line minor units must exactly match unitPrice * 100",
      },
    ],
  },
  salesOrder: {
    template: "salesOrder",
    type: "entity",
    description: "Sales order aggregating line snapshots with deterministic decimal and minor-unit tax rounding",
    params: {
      line: { default: "SalesOrderLine", description: "embedded line entity name" },
      salesRole: { default: "sales-rep", description: "role allowed to author and confirm orders" },
      inventoryRole: { default: "inventory-manager", description: "role allowed to mark stock reserved and fulfilled" },
      accountantRole: { default: "accountant", description: "role allowed to read orders for posting" },
      systemRole: { default: "system", description: "automated role for reservation lifecycle" },
      adminRole: { default: "admin", description: "administrative role" },
    },
    traits: ["std:auditable"],
    fields: {
      orderNumber: "string! unique",
      customerRef: "string!",
      currency: "string! = USD",
      taxRate: "decimal(6,4)! >= 0 <= 1 = 0",
      lines: "list(${line})",
      subtotal: { type: "decimal(14,2)", compute: "round(sum(lines, unitPrice * qty), 2)" },
      taxAmount: { type: "decimal(14,2)", compute: "round(subtotal * taxRate, 2)" },
      total: { type: "decimal(14,2)", compute: "round(subtotal + taxAmount, 2)" },
      subtotalMinor: { type: "int", compute: "sum(lines, unitPriceMinor * qty)" },
      taxAmountMinor: { type: "int", compute: "round(subtotalMinor * taxRate, 0)" },
      totalMinor: { type: "int", compute: "subtotalMinor + taxAmountMinor" },
      status: "enum(draft, confirmed, reserved, fulfilled, cancelled) = draft",
    },
    invariants: [
      {
        id: "order-currency-iso",
        assert: "len(currency) == 3",
        message: "Order currency must be a 3-letter ISO 4217 code",
      },
    ],
    permissions: {
      read: ["${salesRole}", "${inventoryRole}", "${accountantRole}", "${systemRole}", "${adminRole}"],
      create: ["${salesRole}", "${adminRole}"],
      update: ["${salesRole}", "${adminRole}"],
      delete: [],
    },
    workflow: {
      field: "status",
      initial: "draft",
      transitions: {
        confirm: {
          from: "draft",
          to: "confirmed",
          roles: ["${salesRole}", "${adminRole}"],
          when: "count(lines) > 0 && subtotal > 0",
        },
        markReserved: {
          from: "confirmed",
          to: "reserved",
          roles: ["${inventoryRole}", "${systemRole}", "${adminRole}"],
          when: "count(lines) > 0",
        },
        fulfill: {
          from: "reserved",
          to: "fulfilled",
          roles: ["${inventoryRole}", "${adminRole}"],
        },
        cancel: {
          from: ["draft", "confirmed", "reserved"],
          to: "cancelled",
          roles: ["${salesRole}", "${inventoryRole}", "${adminRole}"],
        },
      },
    },
  },
};
