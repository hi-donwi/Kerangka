import { describe, expect, it } from "vitest";
import { accessMatrix, compile } from "@kerangka/compiler";
import {
  applyDraftOperations,
  blockingUsages,
  buildAccessInfo,
  findUsages,
  rewriteRoleExpression,
  sourceRevision,
  type DraftOperation,
  type SourceSnapshot,
} from "../src/index.js";

const model = `{
  "kerangka": "0.1",
  "app": "access-probe",
  "roles": ["clerk", "manager"],
  "traits": {
    "owned": {
      "fields": { "owner": "string" },
      "permissions": { "delete": ["manager"] }
    }
  },
  "entities": {
    "Invoice": {
      "traits": ["owned"],
      "fields": {
        "id": "uuid!",
        "note": "string",
        "total": { "type": "decimal", "permissions": { "update": { "manager": true } } },
        "status": "enum(draft, sent) = draft"
      },
      "rules": [
        { "id": "who", "check": "contains(actor.roles, 'clerk') || note != 'clerk'", "message": "A clerk" }
      ],
      "permissions": {
        "create": ["clerk"],
        "read": { "clerk": true, "manager": "note != 'clerk'" },
        "update": { "manager": "contains(actor.roles, 'manager')" }
      },
      "actions": {
        "touch": { "roles": ["clerk"], "run": { "note": "'x'" } }
      },
      "workflow": {
        "field": "status",
        "states": ["draft", "sent"],
        "initial": "draft",
        "transitions": { "send": { "from": "draft", "to": "sent", "roles": ["clerk", "manager"] } }
      }
    }
  },
  "views": { "invoices": { "list": "Invoice" } },
  "navigation": [{ "view": "invoices", "roles": ["clerk"] }]
}
`;

const entry = "app.kerangka.json";

function run(operations: DraftOperation[], text = model) {
  const sources = { [entry]: { format: "json" as const, text } };
  const snapshot: SourceSnapshot = { entry, sources, revision: sourceRevision(sources), excluded: 0 };
  const result = applyDraftOperations(snapshot, { expectedRevision: snapshot.revision, operations });
  const after = result.sources[entry]!.text;
  return { result, text: after, json: JSON.parse(after), codes: result.diagnostics.filter((item) => item.severity === "error").map((item) => item.code) };
}

const role = (name: string) => ({ kind: "role" as const, name });

describe("access matrix of the inspection", () => {
  const info = () => buildAccessInfo(compile(model, { sourceFile: entry }), JSON.parse(model));

  it("carries the answers of the compiler and no others", () => {
    const matrix = accessMatrix(compile(model, { sourceFile: entry }));
    const rows = info().entities[0]!.rows;
    expect(info().callers).toEqual(matrix.callers);
    expect(rows.map((row) => `${row.kind}:${row.name}`)).toEqual(matrix.entities[0]!.rows.map((row) => `${row.kind}:${row.name}`));
    rows.forEach((row, index) => {
      const expected = matrix.entities[0]!.rows[index]!.cells.map((cell) =>
        cell.answer === "conditional" ? cell.condition : cell.answer === "allowed" ? 1 : 0,
      );
      expect(row.cells).toEqual(expected);
    });
  });

  it("says where each answer is declared", () => {
    const rows = info().entities[0]!.rows;
    const declared = (name: string) => rows.find((row) => row.name === name)!.declared;
    expect(declared("delete")).toEqual([{ origin: "trait", trait: "owned", sharedBy: ["Invoice"], of: "permissions", grant: ["manager"] }]);
    expect(declared("total.update")).toEqual([{ origin: "entity", of: "permissions", grant: { manager: true } }]);
    expect(declared("touch")).toEqual([{ origin: "entity", of: "roles", grant: ["clerk"] }]);
  });
});

describe("usages of a role", () => {
  it("finds the role by the parser, and leaves a word of the same spelling", () => {
    expect(rewriteRoleExpression("contains(actor.roles, 'clerk') || note == 'clerk'", "clerk", "teller")).toBe(
      "contains(actor.roles, 'teller') || note == 'clerk'",
    );
    expect(rewriteRoleExpression("note == 'clerk'", "clerk", "teller")).toBeUndefined();
    expect(rewriteRoleExpression("roles clerk", "clerk", "teller")).toBeUndefined();
  });

  it("lists every place with a pointer", () => {
    const pointers = findUsages(JSON.parse(model), role("clerk"), entry).map((usage) => usage.pointer);
    expect(pointers).toEqual([
      "/entities/Invoice/rules/0/check",
      "/entities/Invoice/permissions/create/0",
      "/entities/Invoice/permissions/read/clerk",
      "/entities/Invoice/actions/touch/roles/0",
      "/entities/Invoice/workflow/transitions/send/roles/0",
      "/navigation/0/roles/0",
    ]);
  });

  it("blocks a delete on a condition that goes with no grant", () => {
    const usages = findUsages(JSON.parse(model), role("clerk"), entry);
    expect(blockingUsages(usages).map((usage) => usage.pointer)).toEqual(["/entities/Invoice/rules/0/check"]);
    expect(blockingUsages(findUsages(JSON.parse(model), role("manager"), entry))).toEqual([]);
  });
});

describe("access edits", () => {
  it("renames a role everywhere in one operation and keeps the other bytes", () => {
    const { text, codes, result } = run([{ op: "renameRole", role: "clerk", to: "teller" }]);
    expect(codes).toEqual([]);
    expect(result.applied).toEqual(["renameRole clerk teller"]);
    const expected = model
      .replace('["clerk", "manager"],\n  "traits"', '["teller", "manager"],\n  "traits"')
      .replace("contains(actor.roles, 'clerk')", "contains(actor.roles, 'teller')")
      .replace('"create": ["clerk"]', '"create": ["teller"]')
      .replace('{ "clerk": true', '{ "teller": true')
      .replace('"roles": ["clerk"], "run"', '"roles": ["teller"], "run"')
      .replace('["clerk", "manager"] }', '["teller", "manager"] }')
      .replace('"roles": ["clerk"] }]', '"roles": ["teller"] }]');
    expect(text).toBe(expected);
  });

  it("refuses a name that is reserved or taken", () => {
    expect(run([{ op: "renameRole", role: "clerk", to: "everyone" }]).codes).toEqual(["STUDIO_ROLE_NAME"]);
    expect(run([{ op: "renameRole", role: "clerk", to: "manager" }]).codes).toEqual(["STUDIO_ROLE_EXISTS"]);
  });

  it("refuses to delete a role in use, and removes its places when told to", () => {
    expect(run([{ op: "deleteRole", role: "manager" }]).codes).toEqual(["STUDIO_ROLE_IN_USE"]);
    expect(run([{ op: "deleteRole", role: "clerk", remove: true }]).codes).toEqual(["STUDIO_ROLE_IN_CONDITION"]);
    const { json, codes, text } = run([{ op: "deleteRole", role: "manager", remove: true }]);
    expect(codes).toEqual([]);
    expect(json.roles).toEqual(["clerk"]);
    expect(json.entities.Invoice.permissions.read).toEqual({ clerk: true });
    expect(json.entities.Invoice.permissions.update).toEqual([]);
    expect(json.entities.Invoice.fields.total.permissions.update).toEqual([]);
    expect(json.traits.owned.permissions.delete).toEqual([]);
    expect(() => compile(text, { sourceFile: entry })).not.toThrow();
  });

  it("keeps a list of roles until a description or an include needs a map", () => {
    expect(run([{ op: "addRole", role: "auditor" }]).json.roles).toEqual(["clerk", "manager", "auditor"]);
    const described = run([{ op: "setRole", role: "manager", description: "Approves", includes: ["clerk"] }]);
    expect(described.codes).toEqual([]);
    expect(described.json.roles).toEqual({ clerk: {}, manager: { description: "Approves", includes: ["clerk"] } });
    expect(run([{ op: "setRole", role: "clerk", description: "", includes: [] }]).codes).toEqual(["STUDIO_NO_CHANGE"]);
  });

  it("refuses includes that make a cycle", () => {
    const once = run([{ op: "setRole", role: "manager", description: "", includes: ["clerk"] }]);
    expect(run([{ op: "setRole", role: "clerk", description: "", includes: ["manager"] }], once.text).codes).toEqual(["STUDIO_DRAFT_INVALID"]);
  });

  it("writes field, trait and run grants in place", () => {
    const { json, codes } = run([
      { op: "setFieldPermission", entity: "Invoice", field: "note", operation: "read", grant: ["manager"] },
      { op: "setTraitPermission", trait: "owned", operation: "delete", grant: "everyone" },
      { op: "setRunRoles", entity: "Invoice", kind: "transition", name: "send", roles: [] },
    ]);
    expect(codes).toEqual([]);
    expect(json.entities.Invoice.fields.note).toEqual({ type: "string", permissions: { read: ["manager"] } });
  });

  it("closes and opens the model", () => {
    const closed = run([{ op: "setAccessMode", closed: true }]);
    expect(closed.json.access).toBe("closed");
    expect(run([{ op: "setAccessMode", closed: false }], closed.text).text).toBe(model);
  });
});
