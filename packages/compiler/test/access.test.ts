import { describe, expect, it } from "vitest";
import { Engine } from "@kerangka/engine-ts";
import { compileExpression, printExpression, type ExprNode } from "@kerangka/k1";
import { compile, CompilerError, diffModels, verifyDocument } from "../src/index.js";

/** Who may do what, as a model writes it and as an engine reads it (ADR-0069). */
const model = (memo: object, rest: object = {}) =>
  ({
    kerangka: "0.1",
    app: "access",
    roles: { member: {}, clerk: { includes: ["member"] }, manager: { includes: ["clerk"] }, auditor: {} },
    entities: { Memo: { fields: { id: "string!", ownerId: "string", status: "enum(draft, final) = draft" }, ...memo } },
    ...rest,
  }) as never;

const memoOf = (memo: object, rest?: object) => compile(model(memo, rest)).entities.Memo!;

const refused = (source: never) => {
  try {
    compile(source);
  } catch (error) {
    return (error as CompilerError).diagnostics.map(({ code, path }) => `${code} ${path}`);
  }
  return [];
};

const found = (source: never) =>
  verifyDocument(compile(source))
    .findings.filter(({ code }) => code !== "PERMISSION_ROLE_CAN_DO_NOTHING")
    .map(({ severity, code, path }) => `${severity} ${code} ${path}`);

const every = { create: ["clerk"], read: ["clerk"], update: ["clerk"], delete: ["clerk"] };

describe("a role that includes others", () => {
  it("has every grant of a role that it includes, and not the other way round", () => {
    const { permissions, actions, workflow } = memoOf({
      permissions: { read: ["member"], create: ["manager"], update: ["auditor", "clerk"] },
      actions: { sign: { roles: ["clerk"], do: [] } },
      workflow: { field: "status", transitions: { finish: { from: "draft", to: "final", roles: ["manager"] } } },
    });
    expect(permissions).toEqual({ read: ["member", "clerk", "manager"], create: ["manager"], update: ["auditor", "clerk", "manager"] });
    expect(actions!.sign!.roles).toEqual(["clerk", "manager"]);
    expect(workflow!.transitions.finish!.roles).toEqual(["manager"]);
  });

  it("has either condition, everything if one role may always, and nothing where it is denied", () => {
    const { permissions } = memoOf({
      permissions: {
        update: { member: "ownerId == actor.id", clerk: "status == 'draft'" },
        create: { member: "ownerId == actor.id", clerk: true },
        delete: { member: true, manager: false },
      },
    });
    // An actor without an id owns no record, also not one without an owner.
    const own = "ownerId == actor.id && actor.id != null";
    const both = `status == 'draft' || ${own}`;
    expect(permissions).toEqual({
      update: { member: own, clerk: both, manager: both },
      create: { member: own, clerk: true, manager: true },
      delete: { member: true, manager: false, clerk: true },
    });
  });

  it("asks a guard whether the actor has what it is compared with, and leaves a negated comparison", () => {
    const guards = (when: unknown) => {
      const memo = memoOf({
        actions: { sign: { when, do: [] } },
        workflow: { field: "status", initial: "draft", transitions: { finish: { from: "draft", to: "final", when } } },
      } as never);
      expect(memo.workflow!.transitions.finish!.when).toEqual(memo.actions!.sign!.when);
      return printExpression(memo.actions!.sign!.when as ExprNode);
    };
    expect(guards("ownerId == actor.id && status == 'draft'")).toBe("ownerId == actor.id && actor.id != null && status == 'draft'");
    expect(guards(compileExpression("ownerId == actor.id"))).toBe("ownerId == actor.id && actor.id != null");
    for (const kept of ["!(ownerId == actor.id)", "ownerId != actor.id", "actor.id == null", "ownerId == status"]) expect(guards(kept)).toBe(kept);
  });

  it("decides as written in the engine", () => {
    const engine = new Engine(compile(model({ permissions: { update: { member: "ownerId == actor.id", clerk: "status == 'draft'" } } })));
    const may = (role: string, record: object) => engine.canOperate("Memo", "update", { id: "u", roles: [role] }, { id: "m", ...record }).allowed;
    expect(may("manager", { ownerId: "u", status: "final" })).toBe(true);
    expect(may("manager", { ownerId: "x", status: "draft" })).toBe(true);
    expect(may("manager", { ownerId: "x", status: "final" })).toBe(false);
    expect(may("member", { ownerId: "x", status: "draft" })).toBe(false);
    expect(engine.canOperate("Memo", "update", { roles: ["member"] } as never, { id: "m" }).allowed).toBe(false);
  });

  it("sees the navigation entries of a role that it includes", () => {
    const kir = compile(model({}, { views: { memos: { list: "Memo" } }, navigation: [{ view: "memos", roles: ["clerk"] }] }));
    expect(kir.navigation).toEqual([{ view: "memos", roles: ["clerk", "manager"] }]);
  });

  it("stays in the model as it was written, beside the list of names", () => {
    const kir = compile(model({}));
    expect(kir.roles).toEqual(["member", "clerk", "manager", "auditor"]);
    expect(kir.roleDefinitions!.manager).toEqual({ includes: ["clerk"] });
    expect(compile(model({}, { roles: ["clerk"] }))).not.toHaveProperty("roleDefinitions");
  });

  it("is refused where it includes a role that is not there, or one that includes it", () => {
    expect(refused(model({}, { roles: { clerk: { includes: ["membr"] }, member: {} } }))).toEqual(["ROLE_UNKNOWN /roles/clerk/includes/0"]);
    expect(refused(model({}, { roles: { a: { includes: ["b"] }, b: { includes: ["c"] }, c: { includes: ["a"] } } }))).toEqual(["ROLE_CYCLE /roles/a/includes"]);
    expect(refused(model({}, { roles: { a: { includes: ["a"] } } }))).toEqual(["ROLE_CYCLE /roles/a/includes"]);
    expect(refused(model({}, { roles: { a: 1, b: { include: [] }, c: { includes: "a" }, d: { description: 1 } } }))).toEqual([
      "SCHEMA_INVALID /roles/a",
      "UNKNOWN_KEY /roles/b/include",
      "SCHEMA_INVALID /roles/c/includes",
      "SCHEMA_INVALID /roles/d/description",
    ]);
    expect(refused(model({}, { roles: "clerk" }))).toEqual(["SCHEMA_INVALID /roles"]);
  });

  it("is warned of where a condition asks for the name of an included role", () => {
    const memo = (when: string) => model({ permissions: every, actions: { sign: { roles: ["member"], when, do: [] } } });
    expect(found(memo("contains(actor.roles, 'clerk')"))).toEqual(["warning PERMISSION_INCLUDED_ROLE_MISSED /entities/Memo/actions/sign/when"]);
    expect(found(memo("contains(actor.roles, 'manager') || ownerId == 'clerk'"))).toEqual([]);
    expect(found(model({ permissions: { ...every, update: { auditor: "contains(actor.roles, 'member')" } } }))).toEqual([
      "warning PERMISSION_INCLUDED_ROLE_MISSED /entities/Memo/permissions/update/auditor",
    ]);
  });
});

describe("a condition for `read`", () => {
  const roles = ["actor", "roles"];
  const has = (role: string) => ["in", ["literal", role], roles];
  const own = ["==", ["get", "ownerId"], ["actor", "id"]];

  it("is written into the read filter, where a list applies it", () => {
    const memo = memoOf({ permissions: { read: { member: "ownerId == actor.id", clerk: true, auditor: false } } });
    expect(memo.permissions).toEqual({ read: { member: true, clerk: true, auditor: false, manager: true } });
    expect(memo.readConditions).toEqual({ member: "ownerId == actor.id" });
    expect(memo.readFilter).toEqual(["or", ["not", has("member")], ["or", has("clerk"), has("manager")], ["and", has("member"), own]]);
  });

  it("adds to the read filter that the model has", () => {
    const { readFilter } = memoOf({ readFilter: "status == 'final'", permissions: { read: { auditor: "ownerId == actor.id" } } });
    expect(readFilter).toEqual(["and", ["==", ["get", "status"], ["literal", "final"]], ["or", ["not", has("auditor")], ["and", has("auditor"), own]]]);
  });

  it("may ask for a role, and name a field `state`", () => {
    const memo = {
      fields: { id: "string!", state: "string" },
      permissions: { read: { auditor: "state == 'open' || contains(actor.roles, 'lead')" } },
    };
    expect(memoOf(memo).readFilter).toEqual([
      "or",
      ["not", has("auditor")],
      ["and", has("auditor"), ["or", ["==", ["get", "state"], ["literal", "open"]], has("lead")]],
    ]);
  });

  it("stays with the permission, for all roles, where a list cannot evaluate one", () => {
    const memo = { permissions: { ...every, read: { member: "ownerId == actor.id", auditor: "len(ownerId) > 3", clerk: true } } };
    const { permissions, readFilter, readConditions } = memoOf(memo);
    expect(permissions!.read).toEqual({ member: "ownerId == actor.id && actor.id != null", auditor: "len(ownerId) > 3", clerk: true, manager: true });
    expect([readFilter, readConditions]).toEqual([undefined, undefined]);
    const [warning] = verifyDocument(compile(model(memo))).warnings.filter(({ code }) => code === "PERMISSION_READ_NOT_LISTED");
    expect(warning).toMatchObject({ path: "/entities/Memo/permissions/read" });
    expect(warning!.message).toMatch(/^'member' and 'auditor' may read one 'Memo' at a time, and cannot list them: a condition compares the result of 'len'/);
  });

  it("lets each role see its own records in the engine, and leaves a store only what is about them", () => {
    const engine = new Engine(
      compile(model({ permissions: { read: { member: "ownerId == actor.id", auditor: "status == 'final'", manager: true, clerk: false } } }))
    );
    const where = (...held: string[]) => (engine.authorizeRead("Memo", { id: "u", roles: held }) as { where: unknown }).where;
    const final = ["==", ["get", "status"], ["literal", "final"]];
    expect(where("member")).toEqual(own);
    expect(where("member", "auditor")).toEqual(["or", own, final]);
    expect(where("member", "manager")).toBeNull();
    // Whoever may not read at all is refused by the permission. An update finds its record.
    expect(where("clerk")).toBeNull();
    expect(engine.canOperate("Memo", "read", { roles: ["member"] }).allowed).toBe(true);
    expect(engine.canOperate("Memo", "read", { roles: ["clerk"] })).toMatchObject({ allowed: false, code: "PERMISSION_DENIED" });
    expect(engine.canOperate("Memo", "read", undefined)).toMatchObject({ allowed: false, code: "PERMISSION_DENIED" });
  });

  it("is no missed role for `verify`, which still warns of one in a filter that the model wrote", () => {
    const memo = (readFilter?: string) => model({ ...(readFilter ? { readFilter } : {}), permissions: { ...every, read: { member: "ownerId == actor.id" } } });
    expect(found(memo())).toEqual([]);
    expect(found(memo("in('clerk', actor.roles) || status == 'final'"))).toEqual([
      "warning PERMISSION_INCLUDED_ROLE_MISSED /entities/Memo/readFilter",
    ]);
  });
});

describe("the word `everyone`", () => {
  it("opens an operation, an action and a transition, and leaves no roles behind", () => {
    const memo = memoOf({
      permissions: { read: "everyone", create: ["clerk"] },
      actions: { ping: { roles: "everyone", do: [] } },
      workflow: { field: "status", transitions: { finish: { from: "draft", to: "final", roles: "everyone" } } },
    });
    expect(memo).toMatchObject({ everyone: ["read"], permissions: { create: ["clerk", "manager"] }, actions: { ping: { everyone: true } } });
    expect(memo.permissions).not.toHaveProperty("read");
    expect(memo.actions!.ping).not.toHaveProperty("roles");
    expect(memo.workflow!.transitions.finish).toMatchObject({ everyone: true });
    expect(memo.workflow!.transitions.finish).not.toHaveProperty("roles");
  });

  it("is an answer for `verify`, which warns of what nobody declares", () => {
    const memo = (who: object) => model({ permissions: { ...every, read: "everyone" }, actions: { ping: { ...who, do: [] } } });
    expect(found(memo({ roles: "everyone" }))).toEqual([]);
    expect(found(memo({}))).toEqual(["warning PERMISSION_OPERATION_OPEN /entities/Memo/actions/ping"]);
  });

  it("may come from a trait", () => {
    const traits = { shown: { permissions: { read: "everyone" } } };
    expect(memoOf({ traits: ["shown"] }, { traits })).toMatchObject({ everyone: ["read"] });
  });

  it("is no role, so it cannot be declared as one or stand among others", () => {
    expect(refused(model({}, { roles: ["everyone"] }))).toEqual(["ROLE_RESERVED /roles/0"]);
    expect(
      refused(model({ permissions: { read: ["clerk", "everyone"], update: { everyone: "ownerId == actor.id" } }, actions: { ping: { roles: ["everyone"], do: [] } } })).sort()
    ).toEqual([
      "ROLE_RESERVED /entities/Memo/actions/ping/roles/0",
      "ROLE_RESERVED /entities/Memo/permissions/read/1",
      "ROLE_RESERVED /entities/Memo/permissions/update/everyone",
    ]);
  });
});

describe("a closed model", () => {
  const closed = { access: "closed" };

  it("lets nobody do what it says nothing about", () => {
    const kir = compile(
      model(
        {
          permissions: { read: ["member"] },
          actions: { ping: { do: [] } },
          workflow: { field: "status", transitions: { finish: { from: "draft", to: "final" } } },
        },
        closed
      )
    );
    const { permissions, actions, workflow } = kir.entities.Memo!;
    expect(kir.access).toBe("closed");
    expect(permissions).toEqual({ read: ["member", "clerk", "manager"], create: [], update: [], delete: [] });
    expect(actions!.ping!.roles).toEqual([]);
    expect(workflow!.transitions.finish!.roles).toEqual([]);

    const engine = new Engine(kir);
    const actor = { id: "u", roles: ["manager"] };
    expect(engine.canOperate("Memo", "create", actor)).toMatchObject({ allowed: false, code: "PERMISSION_DENIED" });
    expect(engine.canOperate("Memo", "read", actor).allowed).toBe(true);
  });

  it("asks for the read permission beside a filter, which says which records and not who", () => {
    expect(memoOf({ readFilter: "ownerId == actor.id" }, closed).permissions!.read).toEqual([]);
    expect(memoOf({ readFilter: "ownerId == actor.id", permissions: { read: "everyone" } }, closed)).toMatchObject({ everyone: ["read"] });
  });

  it("takes the roles of an action named `create` as the answer for it", () => {
    const { permissions, actions } = memoOf({ actions: { create: { roles: ["clerk"], do: [] }, delete: { roles: "everyone", do: [] } } }, closed);
    expect(permissions).toEqual({ read: [], update: [] });
    expect(actions).toMatchObject({ create: { roles: ["clerk", "manager"] }, delete: { everyone: true } });
  });

  it("gives such an action the answer of `permissions` where it names no role", () => {
    const actions = Object.fromEntries(["create", "read", "update", "delete"].map((name) => [name, { do: [] }]));
    const rolesOf = (permissions: object) => {
      const memo = memoOf({ permissions, actions }, closed);
      return Object.entries(memo.actions!).map(([name, action]) => `${name}: ${action.everyone ? "everyone" : action.roles}`);
    };
    expect(rolesOf({})).toEqual(["create: ", "read: ", "update: ", "delete: "]);
    expect(rolesOf({ create: ["clerk"], read: ["clerk"], update: { member: true, clerk: false }, delete: "everyone" })).toEqual([
      "create: clerk,manager",
      "read: ",
      "update: member",
      "delete: everyone",
    ]);
    // A list of roles cannot hold a condition on the record.
    expect(rolesOf({ update: { member: "ownerId == actor.id", manager: true } })).toContain("update: ");
  });

  it("leaves a record inside another one alone", () => {
    expect(memoOf({ embedded: true }, closed)).not.toHaveProperty("permissions");
  });

  it("is told in `verify` which action nobody can run", () => {
    const { findings } = verifyDocument(compile(model({ permissions: every, actions: { ping: { do: [] } } }, closed)));
    expect(findings.find(({ code }) => code === "PERMISSION_ACTION_NO_ROLE")).toMatchObject({
      severity: "error",
      path: "/entities/Memo/actions/ping",
      message: "Action 'Memo.ping' names no role, and the model is closed, so nobody can run it.",
    });
  });

  it("is open or closed, and nothing else", () => {
    expect(refused(model({}, { access: "shut" }))).toEqual(["SCHEMA_INVALID /access"]);
    expect(compile(model({}, { access: "open" }))).not.toHaveProperty("access");
  });

  it("is a breaking change for the actions that everyone could run", () => {
    const memo = { actions: { ping: { do: [] } } };
    const { changes } = diffModels(compile(model(memo)), compile(model(memo, closed)));
    expect(changes.map(({ classification, message }) => `${classification}: ${message}`)).toContain(
      "breaking: Everyone could run action 'Memo.ping', and now nobody may."
    );
  });
});

it("a model that uses none of this compiles to what it was", () => {
  const kir = compile(model({ permissions: every, actions: { ping: { do: [] } } }, { roles: ["clerk"] }));
  expect(Object.keys(kir)).not.toEqual(expect.arrayContaining(["access"]));
  expect(kir.entities.Memo).toMatchObject({ permissions: every });
  expect(kir.entities.Memo).not.toHaveProperty("everyone");
  expect(Object.keys(kir.entities.Memo!.actions!.ping!)).toEqual(["then"]);
});
