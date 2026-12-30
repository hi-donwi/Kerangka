import { validateModel, type CompiledModel } from "../src/index.js";

export type Json = Record<string, any>;

/** A closed model that has one of each thing a later version may loosen. */
export function baseModel(): Json {
  return {
    kerangka: "0.1",
    app: "registry-demo",
    meta: { title: "Orders", version: "1.0.0" },
    access: "closed",
    roles: ["admin", "staff", "viewer"],
    events: { Placed: { fields: { id: "string!" } } },
    entities: {
      Order: {
        fields: {
          id: "uuid",
          number: "string!",
          total: "int! >= 0",
          margin: { type: "int", permissions: { read: ["admin"] } },
          owner: "string",
          priority: "enum(low, high)",
          status: "enum(draft, sent) = draft",
        },
        readFilter: "status != 'sent'",
        rules: [{ id: "positive", message: "Must be positive.", check: "total >= 0" }],
        invariants: [{ id: "limit", message: "Too large.", assert: "total < 1000" }],
        permissions: {
          create: ["staff"],
          read: ["staff", "admin"],
          update: { staff: "status == 'draft'", admin: true },
          delete: ["admin"],
        },
        workflow: {
          field: "status",
          initial: "draft",
          terminal: ["sent"],
          transitions: { send: { from: "draft", to: "sent", roles: ["staff"], when: "total > 0" } },
        },
        actions: { bump: { roles: ["admin"], input: { amount: "int!" }, run: { total: "total + input.amount" } } },
      },
    },
  };
}

export function changed(mutate: (model: Json) => void): Json {
  const model = baseModel();
  mutate(model);
  return model;
}

export function compiled(model: Json | string): CompiledModel {
  const validation = validateModel(model);
  if (!validation.model) throw new Error(JSON.stringify(validation.diagnostics, null, 2));
  return validation.model;
}
