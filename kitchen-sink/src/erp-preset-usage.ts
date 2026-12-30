const BASE_DOC = {
  kerangka: "0.1",
  app: "preset-preview",
  packages: { "@kerangka/erp-core": "^0.1" },
  roles: ["admin", "sales-rep", "warehouse-staff", "inventory-manager", "accountant", "auditor", "system"],
};

const ERP_PREVIEW_MODELS: Record<string, Record<string, unknown>> = {
  "erp-core:item": {
    ...BASE_DOC,
    entities: { Item: { use: "erp-core:item" } },
  },
  "erp-core:priceVersion": {
    ...BASE_DOC,
    entities: {
      Item: { use: "erp-core:item" },
      PriceVersion: { use: "erp-core:priceVersion" },
    },
  },
  "erp-core:stockLot": {
    ...BASE_DOC,
    entities: {
      Item: { use: "erp-core:item" },
      StockLot: { use: "erp-core:stockLot" },
    },
  },
  "erp-core:inventoryLedger": {
    ...BASE_DOC,
    entities: {
      Item: { use: "erp-core:item" },
      StockLot: { use: "erp-core:stockLot" },
      InventoryLedger: { use: "erp-core:inventoryLedger" },
    },
  },
  "erp-core:salesOrderLine": {
    ...BASE_DOC,
    entities: {
      Item: { use: "erp-core:item" },
      PriceVersion: { use: "erp-core:priceVersion" },
      SalesOrderLine: { use: "erp-core:salesOrderLine" },
    },
  },
  "erp-core:salesOrder": {
    ...BASE_DOC,
    entities: {
      Item: { use: "erp-core:item" },
      PriceVersion: { use: "erp-core:priceVersion" },
      SalesOrderLine: { use: "erp-core:salesOrderLine" },
      SalesOrder: { use: "erp-core:salesOrder" },
    },
  },
  "erp-core:journalLine": {
    ...BASE_DOC,
    entities: { JournalLine: { use: "erp-core:journalLine" } },
  },
  "erp-core:journalEntry": {
    ...BASE_DOC,
    entities: {
      JournalLine: { use: "erp-core:journalLine" },
      JournalEntry: { use: "erp-core:journalEntry" },
    },
  },
};

export function erpPresetUsage(id: string): string | undefined {
  const model = ERP_PREVIEW_MODELS[id];
  return model ? JSON.stringify(model, null, 2) : undefined;
}
