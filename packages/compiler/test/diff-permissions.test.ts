/** `kerangka diff` compares what `permissions` allow, per caller, and not how it is written. */

import { describe, expect, it } from "vitest";
import { compile, diffModels, type KIRDocument } from "../src/index.js";

const roles = { clerk: {}, manager: { includes: ["clerk"] }, viewer: {} };

const model = (entity: object = {}, root: object = {}): KIRDocument =>
  compile({
    kerangka: "0.1",
    app: "shop",
    roles,
    ...root,
    entities: { Order: { fields: { id: "string", owner: "string", status: "string" }, ...entity } },
  } as never);

const changes = (before: KIRDocument, after: KIRDocument) =>
  diffModels(before, after)
    .changes.filter((change) => change.path.includes(".permissions."))
    .map((change) => `${change.classification} ${change.path.split(".").pop()}: ${change.message}`);

const all = { read: ["clerk", "viewer"], create: ["clerk"], update: ["clerk"], delete: [] };

describe("a change of permissions", () => {
  it("breaks where a caller loses access, and names who gains it", () => {
    expect(changes(model({ permissions: all }), model({ permissions: { ...all, read: ["clerk"], delete: ["manager"] } }))).toEqual([
      "breaking read: Role 'viewer' lost access to 'read' on 'Order'.",
      "compatible delete: Role 'manager' gained access to 'delete' on 'Order'.",
    ]);
  });

  it("breaks where an operation that everyone had is restricted", () => {
    expect(changes(model(), model({ permissions: { delete: ["manager"] } }))).toEqual([
      "breaking delete: Roles 'clerk', 'viewer' and callers without a role lost access to 'delete' on 'Order'.",
    ]);
  });

  it("breaks where a caller gets only conditionally what they had, or under another condition", () => {
    const only = (condition: string) => model({ permissions: { ...all, update: { clerk: condition } } });
    const own = "owner == actor.id && actor.id != null";
    expect(changes(model({ permissions: all }), only("owner == actor.id"))).toEqual([
      `breaking update: Roles 'clerk', 'manager' may now do 'update' on 'Order' only under the condition ${own}.`,
    ]);
    expect(changes(only("owner == actor.id"), only("status == 'open'"))).toEqual([
      `breaking update: Roles 'clerk', 'manager' may now do 'update' on 'Order' under another condition: status == 'open', was ${own}.`,
    ]);
    expect(changes(only("owner == actor.id"), model({ permissions: all }))).toEqual([
      "compatible update: Roles 'clerk', 'manager' gained access to 'update' on 'Order'.",
    ]);
    expect(changes(model({ permissions: { ...all, update: [] } }), only("owner == actor.id"))).toEqual([
      `compatible update: Roles 'clerk', 'manager' gained access to 'update' on 'Order', under the condition ${own}.`,
    ]);
  });

  it("compares the conditions for `read`, which are a part of the read filter", () => {
    const reads = (condition: string) => model({ permissions: { ...all, read: { clerk: condition, viewer: true } } });
    expect(changes(model({ permissions: all }), reads("owner == actor.id"))).toEqual([
      "breaking read: Roles 'clerk', 'manager' may now do 'read' on 'Order' only under the condition owner == actor.id.",
    ]);
  });

  it("is nothing where the meaning is the same", () => {
    const written = (read: unknown, update: string) => model({ permissions: { ...all, read, update: { clerk: update } } });
    expect(
      changes(
        written(["clerk", "viewer"], "owner == actor.id && status == 'open'"),
        written(["viewer", "manager", "clerk"], "('open' == status) && (actor.id==owner)")
      )
    ).toEqual([]);
    expect(changes(model(), model({ permissions: { read: "everyone" } }))).toEqual([]);
    const closed = { access: "closed" };
    expect(changes(model({}, closed), model({ permissions: { read: [], create: [], update: [], delete: [] } }, closed))).toEqual([]);
  });

  it("sees a model close and open", () => {
    const open = model({ permissions: { read: ["clerk", "manager", "viewer"] } });
    const shut = model({ permissions: { read: ["clerk", "viewer"] } }, { access: "closed" });
    const lost = ["create", "update", "delete"].map(
      (operation) => `breaking ${operation}: Roles 'clerk', 'manager', 'viewer' and callers without a role lost access to '${operation}' on 'Order'.`
    );
    expect(changes(open, shut)).toEqual(lost);
    expect(changes(shut, open)).toEqual(
      ["create", "update", "delete"].map(
        (operation) => `compatible ${operation}: Roles 'clerk', 'manager', 'viewer' and callers without a role gained access to '${operation}' on 'Order'.`
      )
    );
  });

  it("sees a role include that changes", () => {
    const after = model({ permissions: all }, { roles: { clerk: {}, manager: {}, viewer: {} } });
    expect(changes(model({ permissions: all }), after)).toEqual(
      ["create", "read", "update"].map((operation) => `breaking ${operation}: Role 'manager' lost access to '${operation}' on 'Order'.`)
    );
  });

  it("sees the permissions of a field, also where only another field had them", () => {
    const paid = (permissions?: object) =>
      model({ permissions: all, fields: { id: "string", owner: "string", status: "string", pay: { type: "int", ...(permissions ? { permissions } : {}) } } });
    const [open, managers] = [paid(), paid({ read: ["manager"], create: "everyone" })];
    expect(changes(open, managers)).toEqual([
      "breaking read: Roles 'clerk', 'viewer' and callers without a role lost access to 'read' of 'Order.pay'.",
    ]);
    expect(changes(managers, paid({ read: { clerk: "owner == actor.id", manager: true } }))).toEqual([
      "compatible read: Role 'clerk' gained access to 'read' of 'Order.pay', under the condition owner == actor.id && actor.id != null.",
    ]);
    expect(diffModels(open, managers).changes.map((change) => change.path)).toEqual(["entities.Order.fields.pay.permissions.read"]);
    // A field that comes or goes is told as such.
    expect(changes(model({ permissions: all }), managers)).toEqual([]);
  });

  it("sees the roles of an action that is an operation", () => {
    const after = model({ permissions: all, actions: { create: { roles: ["manager"], do: [] } } });
    expect(changes(model({ permissions: all }), after)).toEqual(["breaking create: Role 'clerk' lost access to 'create' on 'Order'."]);
  });
});
