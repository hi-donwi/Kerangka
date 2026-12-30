/**
 * Official ERP Core Pack (@kerangka/erp-core)
 * Specification Version: 0.1
 * Status: Draft
 * License: Apache-2.0
 *
 * Minimum reusable model pack for catalog items, versioned pricing, lot-tracked
 * inventory reservations, append-only stock movements, sales orders with exact
 * decimal/minor-unit rounding, and balanced double-entry journal entries.
 * Ships with no auto-activated policies and closed role-based permissions.
 */

import { ERP_CATALOG_TEMPLATES } from "./erp-catalog-templates.js";
import { ERP_INVENTORY_TEMPLATES } from "./erp-inventory-templates.js";
import { ERP_JOURNAL_TEMPLATES } from "./erp-journal-templates.js";
import { ERP_ORDER_TEMPLATES } from "./erp-order-templates.js";
import type { StdPackageManifest } from "./types.js";

export const ERP_CORE_PACKAGE: StdPackageManifest = {
  package: "@kerangka/erp-core",
  version: "0.1.0",
  description:
    "Reusable ERP core pack: items, versioned pricing, stock lots, inventory ledger, sales orders, and balanced double-entry journal",
  templates: {
    ...ERP_CATALOG_TEMPLATES,
    ...ERP_INVENTORY_TEMPLATES,
    ...ERP_ORDER_TEMPLATES,
    ...ERP_JOURNAL_TEMPLATES,
  },
};
