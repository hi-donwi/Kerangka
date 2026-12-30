/**
 * ERP Core Pack — Catalog, Pricing, and Inventory Templates
 * Specification Version: 0.1
 * Status: Draft
 * License: Apache-2.0
 *
 * Reusable catalog, versioned pricing, stock reservation, and append-only inventory
 * ledger templates. Access is closed by default with explicit role parameters and
 * no auto-activated policies or guest access to unit costs or stock ledgers.
 */

import type { StdEntityTemplate } from "./types.js";

export const ERP_CATALOG_TEMPLATES: Record<string, StdEntityTemplate> = {
  item: {
    template: "item",
    type: "entity",
    description:
      "SKU master item with decimal and minor-unit pricing. Unit cost is restricted to cost viewers and admins",
    params: {
      catalogReaderRole: { default: "sales-rep", description: "role allowed to read catalog items" },
      inventoryRole: { default: "inventory-manager", description: "role allowed to manage items" },
      accountantRole: { default: "accountant", description: "role allowed to read standard cost" },
      adminRole: { default: "admin", description: "administrative role" },
    },
    traits: ["std:auditable"],
    fields: {
      sku: "string! unique",
      name: "string! >= 1 <= 160",
      description: "string",
      unitOfMeasure: "string! = EA",
      currency: "string! = USD",
      unitPrice: "decimal(14,2)! >= 0",
      unitPriceMinor: "int! >= 0",
      standardCost: {
        type: "decimal(14,2) >= 0 = 0",
        permissions: {
          read: ["${accountantRole}", "${adminRole}"],
          create: ["${inventoryRole}", "${adminRole}"],
          update: ["${inventoryRole}", "${adminRole}"],
        },
      },
      active: "bool! = true",
    },
    invariants: [
      {
        id: "item-currency-iso",
        assert: "len(currency) == 3",
        message: "Currency must be a 3-letter ISO 4217 code",
      },
      {
        id: "item-minor-unit-match",
        assert: "round(unitPrice * 100, 0) == unitPriceMinor",
        message: "Unit price minor units must exactly match unitPrice * 100",
      },
    ],
    permissions: {
      read: ["${catalogReaderRole}", "${inventoryRole}", "${accountantRole}", "${adminRole}"],
      create: ["${inventoryRole}", "${adminRole}"],
      update: ["${inventoryRole}", "${adminRole}"],
      delete: ["${adminRole}"],
    },
  },
  priceVersion: {
    template: "priceVersion",
    type: "entity",
    description: "Versioned price snapshot linked to an item with effective date and lifecycle status",
    params: {
      item: { default: "Item", description: "item entity referenced by this price version" },
      salesRole: { default: "sales-rep", description: "role allowed to read approved price versions" },
      pricingRole: { default: "inventory-manager", description: "role allowed to author and activate prices" },
      accountantRole: { default: "accountant", description: "role allowed to audit price versions" },
      adminRole: { default: "admin", description: "administrative role" },
    },
    traits: ["std:auditable"],
    fields: {
      item: "ref(${item})!",
      currency: "string! = USD",
      unitPrice: "decimal(14,2)! >= 0",
      unitPriceMinor: "int! >= 0",
      effectiveFrom: "date!",
      version: "int! >= 1 = 1",
      status: "enum(draft, active, superseded, retired) = draft",
    },
    invariants: [
      {
        id: "price-currency-iso",
        assert: "len(currency) == 3",
        message: "Currency must be a 3-letter ISO 4217 code",
      },
      {
        id: "price-minor-unit-match",
        assert: "round(unitPrice * 100, 0) == unitPriceMinor",
        message: "Price version minor units must exactly match unitPrice * 100",
      },
    ],
    permissions: {
      read: ["${salesRole}", "${pricingRole}", "${accountantRole}", "${adminRole}"],
      create: ["${pricingRole}", "${adminRole}"],
      update: ["${pricingRole}", "${adminRole}"],
      delete: [],
    },
    workflow: {
      field: "status",
      initial: "draft",
      transitions: {
        activate: { from: "draft", to: "active", roles: ["${pricingRole}", "${adminRole}"] },
        supersede: { from: "active", to: "superseded", roles: ["${pricingRole}", "${adminRole}"] },
        retire: { from: ["draft", "active"], to: "retired", roles: ["${pricingRole}", "${adminRole}"] },
      },
    },
  },
};
