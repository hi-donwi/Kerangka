/**
 * `accessMatrix` says what the engine decides: each cell is held against the answer of the engine
 * to an actor with exactly that role.
 */

import * as fs from "node:fs";
import { describe, expect, it } from "vitest";
import { accessMatrix, compile, writtenFilter, type AccessAnswer, type KIRDocument } from "@kerangka/compiler";
import { Engine } from "../src/index.js";

const examples = new URL("../../../examples/", import.meta.url);

const roles = {
  member: {},
  clerk: { includes: ["member"] },
  manager: { includes: ["clerk"] },
  auditor: {},
  outsider: {},
};
const fields = { id: "string", owner: "string", note: "string", status: "enum(draft, done) = draft" };

const edges = {
  grants: {
    read: ["member", "auditor"],
    create: "everyone",
    update: { member: "owner == actor.id", manager: true, auditor: false },
    delete: [],
  },
  includedConditions: {
    read: { member: "owner == actor.id", clerk: "status == 'draft'" },
    update: { member: "status == 'draft'", clerk: false },
    delete: { auditor: false },
  },
  // A list cannot apply `len`, so the role has to read one record at a time.
  unlistable: { read: { member: "len(note) > 3", auditor: true } },
  unsaid: {},
};

function edgeModel(access?: "closed") {
  return compile({
    kerangka: "0.1",
    app: "edges",
    ...(access ? { access } : {}),
    roles,
    multitenancy: { strategy: "discriminator" },
    traits: { kept: { permissions: { read: ["auditor"], delete: ["manager"] } } },
    entities: {
      ...Object.fromEntries(Object.entries(edges).map(([name, permissions]) => [name, { fields, permissions }])),
      Traited: { traits: ["kept"], fields, readFilter: "owner == actor.id" },
      Named: {
        fields: { ...fields, deletedAt: "datetime" },
        permissions: { create: ["clerk", "auditor"], update: "everyone", delete: { manager: true, auditor: "owner == actor.id" } },
        actions: {
          create: { roles: ["member"], do: [] },
          update: { roles: ["manager", "auditor"], when: "status == 'draft'", do: [] },
          delete: { roles: ["clerk", "auditor"], do: [] },
          open: { roles: "everyone", do: [] },
          shut: { roles: [], do: [] },
          plain: { do: [] },
        },
        workflow: {
          field: "status",
          transitions: { finish: { from: "draft", to: "done", roles: ["clerk"] } },
        },
      },
      Retired: {
        fields,
        permissions: { delete: [] },
        actions: { delete: { roles: ["clerk"], do: [{ set: { status: "'done'" } }] } },
      },
      Fielded: {
        fields: {
          ...fields,
          pay: { type: "int", permissions: { read: ["manager"], create: "everyone", update: [] } },
          grade: { type: "int", permissions: { read: { member: "owner == actor.id", auditor: true }, update: { clerk: "status == 'draft'" } } },
        },
        permissions: { read: ["member"], create: ["clerk"], update: { member: "owner == actor.id", manager: true } },
      },
      Line: { embedded: true, fields: { sku: "string" } },
    },
  } as never);
}

const models: [string, KIRDocument][] = [
  ...fs
    .readdirSync(examples)
    .filter((name) => name.endsWith(".kerangka.json"))
    .map((name): [string, KIRDocument] => [name, compile(fs.readFileSync(new URL(name, examples), "utf8"))]),
  ["an open model", edgeModel()],
  ["a closed model", edgeModel("closed")],
];

/** The engine's answer for one cell, in the words of the matrix. */
function decided(kir: KIRDocument, entity: string, kind: string, name: string, role: string | null): AccessAnswer {
  const engine = new Engine(kir);
  const actor = { id: "u", tenantId: "t", roles: role === null ? [] : [role] };
  const operation = (op: string): AccessAnswer => {
    const answer = engine.canOperate(entity, op, actor);
    if (!answer.allowed) {
      expect(["PERMISSION_DENIED", "PERMISSION_NEEDS_RECORD"]).toContain(answer.code);
      return answer.code === "PERMISSION_NEEDS_RECORD" ? "conditional" : "denied";
    }
    if (op !== "read") return "allowed";
    // A condition that a list applies is in the read filter: it holds this caller back or not.
    const declared = kir.entities[entity]!;
    const unconditioned = new Engine({
      ...kir,
      entities: { ...kir.entities, [entity]: { ...declared, readFilter: writtenFilter(declared) } },
    });
    const where = (one: Engine) => {
      const scope = one.authorizeRead(entity, actor);
      return scope.allowed ? JSON.stringify(scope.where) : scope.code;
    };
    return where(engine) === where(unconditioned) ? "allowed" : "conditional";
  };

  // A field is asked about for a record that the actor may have.
  if (kind === "field") {
    const [field, op] = name.split(".") as [string, "create" | "read" | "update"];
    const answers = [operation(op)];
    const { allowed, code } = engine.canUseField(entity, field, op, actor);
    answers.push(allowed ? "allowed" : code === "PERMISSION_NEEDS_RECORD" ? "conditional" : "denied");
    return answers.includes("denied") ? "denied" : answers.includes("conditional") ? "conditional" : "allowed";
  }

  // An action with the name of an operation is that operation, and `can` asks the same of it.
  const isOperation = kind === "action" && ["create", "update", "delete"].includes(name) && !kir.entities[entity]!.workflow?.transitions?.[name];
  if (kind === "operation" || isOperation) return operation(name);
  // Roles are asked first, so any other refusal means that they let the caller by.
  return engine.can(entity, name, { status: "draft" }, {}, actor).code === "PERMISSION_DENIED" ? "denied" : "allowed";
}

describe.each(models)("the access matrix of %s", (_name, kir) => {
  it("answers each cell as the engine does", () => {
    const matrix = accessMatrix(kir);
    for (const entity of matrix.entities) {
      for (const row of entity.rows) {
        for (const cell of row.cells) {
          const at = `${entity.name} ${row.kind} ${row.name} ${cell.role}`;
          expect(`${at}: ${cell.answer}`).toBe(`${at}: ${decided(kir, entity.name, row.kind, row.name, cell.role)}`);
        }
      }
    }
  });
});

describe("the access matrix", () => {
  const rowOf = (kir: KIRDocument, entity: string, name: string, kind = "operation") =>
    accessMatrix(kir).entities.find((one) => one.name === entity)!.rows.find((row) => row.name === name && row.kind === kind)!;
  const answers = (kir: KIRDocument, entity: string, name: string) =>
    Object.fromEntries(rowOf(kir, entity, name).cells.map((cell) => [String(cell.role), cell.condition ?? cell.answer]));

  it("has no role first, then the roles of the model, and leaves embedded entities out", () => {
    const matrix = accessMatrix(edgeModel());
    expect(matrix.callers).toEqual([null, ...Object.keys(roles)]);
    expect(matrix.entities.map((entity) => entity.name)).not.toContain("Line");
    expect(matrix.entities[0]!.rows.map((row) => row.name)).toEqual(["create", "read", "update", "delete"]);
  });

  it("shows the conditions as written, joined where a role has several", () => {
    expect(answers(edgeModel(), "includedConditions", "read")).toEqual({
      null: "denied",
      member: "owner == actor.id",
      clerk: "(status == 'draft') || (owner == actor.id)",
      manager: "(status == 'draft') || (owner == actor.id)",
      auditor: "denied",
      outsider: "denied",
    });
  });

  it("has a row for each operation that a field restricts, narrowed by that of the entity", () => {
    const kir = edgeModel();
    const rows = accessMatrix(kir).entities.find((one) => one.name === "Fielded")!.rows.map((row) => `${row.kind} ${row.name}`);
    expect(rows).toEqual([
      ...["create", "read", "update", "delete"].map((name) => `operation ${name}`),
      ...["pay.read", "pay.update", "grade.read", "grade.update"].map((name) => `field ${name}`),
    ]);
    const answers = (name: string) =>
      Object.fromEntries(rowOf(kir, "Fielded", name, "field").cells.map((cell) => [String(cell.role), cell.condition ?? cell.answer]));
    const own = "owner == actor.id && actor.id != null";
    const denied = { null: "denied", auditor: "denied", outsider: "denied" };
    expect(answers("pay.read")).toEqual({ ...denied, member: "denied", clerk: "denied", manager: "allowed" });
    expect(answers("grade.read")).toEqual({ ...denied, member: own, clerk: own, manager: own });
    expect(answers("grade.update")).toEqual({
      ...denied,
      member: "denied",
      clerk: "(owner == actor.id) && (status == 'draft')",
      manager: "status == 'draft'",
    });
    expect(rowOf(kir, "Fielded", "pay.update", "field").source).toBe("nobody");
  });

  it("says where an answer comes from, and what narrows it", () => {
    const [open, shut] = [edgeModel(), edgeModel("closed")];
    expect(rowOf(open, "grants", "create").source).toBe("everyone");
    expect(rowOf(open, "grants", "delete").source).toBe("nobody");
    expect(rowOf(open, "unsaid", "read").source).toBe("unsaid");
    expect(rowOf(shut, "unsaid", "read").source).toBe("nobody");
    expect(rowOf(open, "unlistable", "read").notes).toEqual(["conditions-cannot-list"]);
    expect(rowOf(open, "Traited", "read").notes).toEqual(["read-filter"]);
    expect(rowOf(open, "Named", "read").notes).toEqual(["deleted-hidden"]);
    expect(rowOf(open, "Named", "update").notes).toEqual(["guard"]);
    expect(accessMatrix(open).entities.every((entity) => entity.tenantScoped)).toBe(true);
  });
});
