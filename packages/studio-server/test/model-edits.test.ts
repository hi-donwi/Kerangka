import { describe, expect, it } from "vitest";
import { compile } from "@kerangka/compiler";
import { applyDraftOperations, sourceRevision, type DraftOperation, type SourceSnapshot } from "../src/index.js";

// The canvas edits tables, columns, rules, and access through these operations. Each
// one changes only the span it owns, so the author's formatting survives a round trip.
const model = `{
  "kerangka": "0.1",
  "app": "canvas-probe",
  "roles": ["employee", "manager"],
  "entities": {
    "Request": {
      "fields": {
        "id": "string!",
        "title": "string!",
        "note": "string",
        "days": { "type": "int", "required": true, "min": 1, "max": 30 }
      },
      "rules": [
        { "id": "title-not-blank", "field": "title", "check": "len(trim(title)) > 0", "message": "Title must not be blank" }
      ],
      "permissions": {
        "create": { "employee": "true" },
        "read": ["employee", "manager"],
        "update": [],
        "delete": []
      }
    }
  }
}
`;

const entry = "app.kerangka.json";

function run(operations: Record<string, unknown>[], text = model) {
  const sources = { [entry]: { format: "json" as const, text } };
  const snapshot: SourceSnapshot = { entry, sources, revision: sourceRevision(sources), excluded: 0 };
  const result = applyDraftOperations(snapshot, {
    expectedRevision: snapshot.revision,
    operations: operations as unknown as DraftOperation[],
  });
  const after = result.sources[entry]!.text;
  return { result, text: after, json: JSON.parse(after), errors: result.diagnostics.filter((item) => item.severity === "error") };
}

describe("canvas model edits", () => {
  it("adds a table with its own key and keeps every other byte", () => {
    const { result, text, json, errors } = run([
      { op: "addEntity", entity: "Customer", fields: { id: "uuid!", name: "string!" } },
    ]);
    expect(errors).toEqual([]);
    expect(result.applied).toEqual(["addEntity Customer"]);
    expect(json.entities.Customer).toEqual({ fields: { id: "uuid!", name: "string!" } });
    expect(text.startsWith(model.slice(0, model.lastIndexOf("    }\n  }\n}")))).toBe(true);
    expect(() => compile(text, { sourceFile: entry })).not.toThrow();
  });

  it("refuses a table name that is taken or not an identifier", () => {
    const taken = run([{ op: "addEntity", entity: "Request", fields: { id: "uuid!" } }]);
    expect(taken.text).toBe(model);
    expect(taken.errors.map((item) => item.code)).toEqual(["STUDIO_ENTITY_EXISTS"]);
    const invalid = run([{ op: "addEntity", entity: "1Bad name", fields: { id: "uuid!" } }]);
    expect(invalid.text).toBe(model);
    expect(invalid.errors.map((item) => item.code)).toEqual(["STUDIO_ENTITY_NAME"]);
  });

  it("creates the entities container when the model has none yet", () => {
    const empty = `{\n  "kerangka": "0.1",\n  "app": "blank"\n}\n`;
    const { json, errors } = run([{ op: "addEntity", entity: "Note", fields: { id: "uuid!" } }], empty);
    expect(errors).toEqual([]);
    expect(json.entities).toEqual({ Note: { fields: { id: "uuid!" } } });
  });

  it("removes a column with its separator", () => {
    const { result, text, json, errors } = run([{ op: "removeEntityField", entity: "Request", field: "note" }]);
    expect(errors).toEqual([]);
    expect(result.applied).toEqual(["removeEntityField Request.note"]);
    expect(Object.keys(json.entities.Request.fields)).toEqual(["id", "title", "days"]);
    expect(text).toBe(model.replace('        "note": "string",\n', ""));
  });

  it("removes the last column without leaving a trailing comma", () => {
    const { text, json } = run([{ op: "removeEntityField", entity: "Request", field: "days" }]);
    expect(Object.keys(json.entities.Request.fields)).toEqual(["id", "title", "note"]);
    expect(text).toContain('"note": "string"\n      }');
  });

  it("refuses to remove a column that is not there", () => {
    const { text, errors } = run([{ op: "removeEntityField", entity: "Request", field: "missing" }]);
    expect(text).toBe(model);
    expect(errors.map((item) => item.code)).toEqual(["STUDIO_FIELD_MISSING"]);
  });

  it("reports a removed column that is still referenced instead of hiding it", () => {
    const { errors } = run([{ op: "removeEntityField", entity: "Request", field: "title" }]);
    expect(errors.length).toBeGreaterThan(0);
    expect(errors.every((item) => item.code !== "STUDIO_OPERATION_FAILED")).toBe(true);
  });

  it("replaces a rule by id and appends a new one", () => {
    const { result, json, errors } = run([
      { op: "setEntityRule", entity: "Request", rule: { id: "title-not-blank", field: "title", check: "len(trim(title)) > 2", message: "Title is too short" } },
      { op: "setEntityRule", entity: "Request", rule: { id: "days-limit", field: "days", check: "days <= 20", message: "At most 20 days" } },
    ]);
    expect(errors).toEqual([]);
    expect(result.applied).toEqual(["setEntityRule Request.title-not-blank", "setEntityRule Request.days-limit"]);
    expect(json.entities.Request.rules).toEqual([
      { id: "title-not-blank", field: "title", check: "len(trim(title)) > 2", message: "Title is too short" },
      { id: "days-limit", field: "days", check: "days <= 20", message: "At most 20 days" },
    ]);
  });

  it("creates the rules list when an entity has none", () => {
    const bare = model.replace(/      "rules": \[\n.*\n      \],\n/, "");
    expect(bare).not.toContain('"rules"');
    const { json, errors } = run([{ op: "setEntityRule", entity: "Request", rule: { id: "r1", check: "days > 0", message: "Days" } }], bare);
    expect(errors).toEqual([]);
    expect(json.entities.Request.rules).toEqual([{ id: "r1", check: "days > 0", message: "Days" }]);
  });

  it("returns compiler diagnostics for a rule that does not parse", () => {
    const { errors } = run([{ op: "setEntityRule", entity: "Request", rule: { id: "bad", check: "days >", message: "Broken" } }]);
    expect(errors.length).toBeGreaterThan(0);
  });

  it("removes a rule by id and refuses an unknown one", () => {
    const removed = run([{ op: "removeEntityRule", entity: "Request", rule: "title-not-blank" }]);
    expect(removed.errors).toEqual([]);
    expect(removed.json.entities.Request.rules).toEqual([]);
    const missing = run([{ op: "removeEntityRule", entity: "Request", rule: "nope" }]);
    expect(missing.text).toBe(model);
    expect(missing.errors.map((item) => item.code)).toEqual(["STUDIO_RULE_MISSING"]);
  });

  it("sets an access grant as a role list or as per-role conditions", () => {
    const { result, json, errors } = run([
      { op: "setEntityPermission", entity: "Request", operation: "update", grant: ["manager"] },
      { op: "setEntityPermission", entity: "Request", operation: "read", grant: { employee: "createdBy == actor.id", manager: "true", guest: "false" } },
      { op: "setEntityPermission", entity: "Request", operation: "create", grant: "everyone" },
    ]);
    expect(errors).toEqual([]);
    expect(result.applied).toEqual(["setEntityPermission Request.update", "setEntityPermission Request.read", "setEntityPermission Request.create"]);
    expect(json.entities.Request.permissions.update).toEqual(["manager"]);
    // The text "true" would be a condition, which a list cannot apply.
    expect(json.entities.Request.permissions.read).toEqual({ employee: "createdBy == actor.id", manager: true, guest: false });
    expect(json.entities.Request.permissions.create).toBe("everyone");
  });

  it("creates the permissions block when an entity has none", () => {
    const bare = model.replace(/,\n      "permissions": \{[\s\S]*?\n      \}\n/, "\n");
    expect(bare).not.toContain('"permissions"');
    const { json, errors } = run([{ op: "setEntityPermission", entity: "Request", operation: "delete", grant: ["manager"] }], bare);
    expect(errors).toEqual([]);
    expect(json.entities.Request.permissions).toEqual({ delete: ["manager"] });
  });

  it("refuses an edit on a table that does not exist", () => {
    const { text, errors } = run([{ op: "setEntityRule", entity: "Ghost", rule: { id: "x", check: "true", message: "x" } }]);
    expect(text).toBe(model);
    expect(errors.map((item) => item.code)).toEqual(["STUDIO_OPERATION_TARGET"]);
  });
});

describe("transition edits", () => {
  const flow = JSON.stringify({
    kerangka: "0.1",
    app: "flow",
    entities: {
      Request: {
        fields: { id: "string!", status: "string!", note: "string" },
        workflow: {
          field: "status",
          states: ["open", "done"],
          transitions: { finish: { label: "Finish", from: "open", to: "done", when: "note != null", do: [{ set: { note: "'ok'" } }], emit: ["Finished"] } },
        },
      },
    },
  });
  const edit = (change: Record<string, unknown>) =>
    run([{ op: "setTransition", entity: "Request", transition: "finish", from: ["open"], to: "done", ...change }], flow).json.entities.Request.workflow
      .transitions.finish;

  it("keeps what the form does not show", () => {
    expect(edit({ roles: ["clerk"] })).toEqual({
      label: "Finish",
      from: "open",
      to: "done",
      do: [{ set: { note: "'ok'" } }],
      emit: ["Finished"],
      roles: ["clerk"],
    });
  });

  it("tells a transition for everyone from one for nobody", () => {
    expect(edit({})).not.toHaveProperty("roles");
    expect(edit({ roles: [] })).toHaveProperty("roles", []);
    expect(edit({ roles: "everyone" })).toHaveProperty("roles", "everyone");
  });
});
