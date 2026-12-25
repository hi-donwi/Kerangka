import { describe, expect, it } from "vitest";
import { compile, CompilerError, verifyDocument } from "../src/index.js";

/** A model with one entity, `Memo`, and the roles `clerk` and `admin`. */
const model = (memo: object, rest: object = {}) => ({
  kerangka: "0.1",
  app: "permissions",
  roles: ["clerk", "admin"],
  entities: { Memo: { fields: { title: "string!", ownerId: "string", status: "enum(draft, final) = draft" }, ...memo } },
  ...rest,
});

const refused = (source: object) => {
  try {
    compile(source as never);
  } catch (error) {
    return (error as CompilerError).diagnostics.map(({ code, path, hint }) => ({ code, path, hint }));
  }
  return [];
};

/** What `verify` says about permissions, without the roles that can do nothing. */
const found = (source: object) =>
  verifyDocument(compile(source as never))
    .findings.filter(({ code }) => code !== "PERMISSION_ROLE_CAN_DO_NOTHING")
    .map(({ severity, code, path, message }) => ({ severity, code, path, message }));

const everything = { create: ["clerk"], read: ["clerk"], update: ["clerk"], delete: ["admin"] };

describe("an operation in `permissions`", () => {
  it("is one of the four", () => {
    expect(refused(model({ permissions: { raed: ["admin"] } }))).toEqual([
      { code: "UNKNOWN_KEY", path: "/entities/Memo/permissions/raed", hint: "Valid operations: create, read, update, delete." },
    ]);
  });

  it("is no action and no transition, which name their roles themselves", () => {
    const actions = { publish: { roles: ["admin"], do: [{ set: { status: "final" } }] } };
    const workflow = { field: "status", initial: "draft", transitions: { finish: { from: "draft", to: "final" } } };
    expect(refused(model({ actions, permissions: { publish: ["admin"] } }))[0]!.hint).toBe(
      `The action 'publish' says who may run it: write "roles" there.`
    );
    expect(refused(model({ workflow, permissions: { finish: ["admin"] } }))[0]!.hint).toBe(
      `The transition 'finish' says who may run it: write "roles" there.`
    );
  });

  it("is checked in a trait as well", () => {
    expect(refused(model({ traits: ["t"] }, { traits: { t: { permissions: { reed: ["admin"] } } } }))).toEqual([
      { code: "UNKNOWN_KEY", path: "/traits/t/permissions/reed", hint: "Did you mean 'read'?" },
    ]);
  });
});

describe("the condition of a permission", () => {
  const update = (condition: string) => model({ permissions: { update: { clerk: condition } } });

  it("reads the fields of the record, what every record has, and the actor", () => {
    for (const condition of ["status == 'draft'", "record.ownerId == actor.id", "createdBy == actor.id", "id != 'm-1'"]) {
      expect(refused(update(condition)), condition).toEqual([]);
    }
  });

  it("is refused when it names a field that is not there, because `!=` would let everyone through", () => {
    expect(refused(update("ownrId != actor.id"))).toEqual([
      { code: "UNKNOWN_FIELD", path: "/entities/Memo/permissions/update/clerk", hint: "Did you mean 'ownerId'?" },
    ]);
  });

  it("is refused when it cannot be read", () => {
    expect(refused(update("status == "))).toMatchObject([
      { code: "EXPRESSION_ERROR", path: "/entities/Memo/permissions/update/clerk" },
    ]);
  });

  it("is reported where a trait wrote it, against the fields of the entity", () => {
    const traits = { owned: { permissions: { update: { clerk: "owner == actor.id" } } } };
    expect(refused(model({ traits: ["owned"] }, { traits }))).toMatchObject([
      { code: "UNKNOWN_FIELD", path: "/traits/owned/permissions/update/clerk" },
    ]);
  });
});

describe("verify", () => {
  it("has nothing to say when each operation names its roles", () => {
    expect(found(model({ permissions: everything }))).toEqual([]);
  });

  it("warns of each operation that a model with roles leaves open", () => {
    const { read: _read, delete: _delete, ...half } = everything;
    expect(found(model({ permissions: half }))).toEqual([
      {
        severity: "warning",
        code: "PERMISSION_OPERATION_OPEN",
        path: "/entities/Memo/permissions",
        message: "Every caller may read and delete 'Memo', because nothing says who may.",
      },
    ]);
    expect(found(model({}))).toMatchObject([
      { path: "/entities/Memo", message: "Every caller may create, read, update and delete 'Memo', because nothing says who may." },
    ]);
  });

  it("counts an empty list, a trait, an action of that name and a filter on the actor as an answer", () => {
    const traits = { closed: { permissions: { update: [], delete: [] } } };
    const memo = {
      traits: ["closed"],
      actions: { create: { roles: ["clerk"], do: [] } },
      readFilter: "ownerId == actor.id",
    };
    expect(found(model(memo, { traits }))).toEqual([]);
    expect(found(model({ ...memo, readFilter: "status == 'final'" }, { traits }))).toMatchObject([
      { message: "Every caller may read 'Memo', because nothing says who may." },
    ]);
  });

  it("warns of an action and a transition that name no role, unless the guard asks who it is", () => {
    const actions = { publish: { do: [{ set: { status: "final" } }] }, claim: { when: "ownerId == actor.id", do: [] } };
    const transitions = { finish: { from: "draft", to: "final" }, reopen: { from: "final", to: "draft", roles: ["admin"] } };
    const memo = { permissions: everything, actions, workflow: { field: "status", initial: "draft", transitions } };
    expect(found(model(memo))).toEqual(
      [
        ["action 'Memo.publish'", "actions/publish"],
        ["transition 'Memo.finish'", "workflow/transitions/finish"],
      ].map(([what, path]) => ({
        severity: "warning",
        code: "PERMISSION_OPERATION_OPEN",
        path: `/entities/Memo/${path}`,
        message: `Every caller may run the ${what}, because nothing says who may.`,
      }))
    );
  });

  it("asks nothing of a model without roles, or of a record inside another one", () => {
    expect(found(model({}, { roles: undefined }))).toEqual([]);
    expect(found(model({ embedded: true }))).toEqual([]);
    expect(found(model({ permissions: { read: ["clerk"] } }, { roles: undefined }))).toMatchObject([
      { code: "PERMISSION_OPERATION_OPEN" },
    ]);
  });

  it("refuses a role that the model does not list, wherever it is named", () => {
    const source = model({
      permissions: { ...everything, read: ["admni"], update: { clrk: true } },
      actions: { publish: { roles: ["editor"], do: [{ set: { status: "final" } }] } },
    });
    expect(found(source)).toEqual([
      {
        severity: "error",
        code: "PERMISSION_UNKNOWN_ROLE",
        path: "/entities/Memo/actions/publish/roles",
        message: "Action 'Memo.publish' names the role 'editor', which 'roles' does not list.",
      },
      {
        severity: "error",
        code: "PERMISSION_UNKNOWN_ROLE",
        path: "/entities/Memo/permissions/read",
        message: "The permission to read 'Memo' names the role 'admni', which 'roles' does not list.",
      },
      {
        severity: "error",
        code: "PERMISSION_UNKNOWN_ROLE",
        path: "/entities/Memo/permissions/update",
        message: "The permission to update 'Memo' names the role 'clrk', which 'roles' does not list.",
      },
    ]);
  });

  it("knows `system`, which is who the host is when it runs a timer", () => {
    const workflow = {
      field: "status",
      initial: "draft",
      terminal: ["final"],
      transitions: { finish: { from: "draft", to: "final", roles: ["system"] } },
    };
    expect(found(model({ workflow, permissions: { ...everything, create: ["system"] } }))).toEqual([]);
  });
});
