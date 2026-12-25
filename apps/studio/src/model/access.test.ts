import { describe, expect, it } from "vitest";
import { compile } from "@kerangka/compiler";
import { buildAccessInfo } from "../../../../packages/studio-server/src/access-info.js";
import {
  cellText,
  diffAccess,
  explainCell,
  filterCallers,
  filterEntities,
  grantOperation,
  grantTargets,
  grantWarning,
  includedRoles,
  nextGrant,
  rowTitle,
} from "./access.js";

const source = {
  kerangka: "0.1",
  app: "access-model",
  roles: { clerk: {}, manager: { includes: ["clerk"] } },
  traits: { owned: { fields: { owner: "string" }, permissions: { delete: ["manager"] } } },
  entities: {
    Invoice: {
      traits: ["owned"],
      fields: { id: "uuid!", note: "string" },
      permissions: { create: ["clerk"], read: "everyone", update: { clerk: "note != ''" } },
    },
    Line: { fields: { id: "uuid!" } },
  },
};

const read = (document: unknown) => buildAccessInfo(compile(JSON.stringify(document), { sourceFile: "app.kerangka.json" }), document);
const info = read(source);
const row = (entity: string, name: string) => info.entities.find((item) => item.name === entity)!.rows.find((item) => item.name === name)!;

describe("reading the matrix", () => {
  it("names each answer and row in words", () => {
    expect([1, 0, "a == b"].map((cell) => cellText(cell as 0 | 1 | string))).toEqual(["Yes", "No", "If"]);
    expect(rowTitle({ kind: "field", name: "salary.read" })).toBe("Field salary: read");
    expect(rowTitle({ kind: "operation", name: "read" })).toBe("Read");
  });

  it("says why a caller may or may not", () => {
    const why = (name: string, caller: string | null, entity = "Invoice") => explainCell(info, entity, row(entity, name), caller, false);
    expect(includedRoles(info, "manager")).toEqual(["clerk"]);
    expect(why("create", "clerk")).toEqual(["Named in the permissions of Invoice."]);
    expect(why("create", "manager")).toEqual(["Through the included role clerk, named in the permissions of Invoice."]);
    expect(why("read", null)).toEqual(["Everyone may, as the permissions of Invoice say."]);
    expect(why("delete", "clerk")).toEqual(["Not named in the permissions of trait owned."]);
    expect(why("delete", "clerk", "Line")).toEqual(["The model is open and no permission is written for this, so it does not limit anyone."]);
  });

  it("filters entities and roles", () => {
    expect(filterEntities(info, "lin").map((item) => item.name)).toEqual(["Line"]);
    expect(filterCallers(info, "man").map((index) => info.callers[index])).toEqual([null, "manager"]);
  });

  it("lists where two matrices differ", () => {
    const changes = diffAccess(info, read({ ...source, access: "closed" }));
    expect(changes.every((change) => change.entity === "Line" && change.before === "Allowed" && change.after === "Denied")).toBe(true);
    expect(changes).toHaveLength(12);
    expect(diffAccess(info, info)).toEqual([]);
  });
});

describe("writing a grant", () => {
  it("keeps a list until a condition needs a map, and writes always as true", () => {
    expect(nextGrant(["clerk"], "manager", { kind: "allowed" })).toEqual(["clerk", "manager"]);
    expect(nextGrant(["clerk"], "manager", { kind: "when", condition: " a == b " })).toEqual({ clerk: "true", manager: "a == b" });
    expect(nextGrant(["clerk"], "manager", { kind: "when", condition: " " })).toEqual(["clerk", "manager"]);
  });

  it("keeps the other entries of a map, a denial included", () => {
    expect(nextGrant({ clerk: false, manager: "a == b" }, "manager", { kind: "allowed" })).toEqual({ clerk: "false", manager: "true" });
    expect(nextGrant({ clerk: true }, "clerk", { kind: "none" })).toEqual([]);
  });

  it("asks before a change reaches further than one role", () => {
    expect(grantWarning("everyone", ["clerk"], "clerk", false)).toContain("Everyone may now");
    expect(grantWarning(undefined, ["clerk"], "clerk", false)).toContain("everyone may now");
    expect(grantWarning(undefined, ["clerk"], "clerk", true)).toBeNull();
    expect(grantWarning(["clerk"], [], "clerk", false)).toBe("No role is left, so nobody may.");
    expect(grantWarning(["clerk"], ["clerk", "manager"], "manager", false)).toBeNull();
  });

  it("writes where the grant stands, so a trait is not copied into the entity", () => {
    const [target] = grantTargets(row("Invoice", "delete"));
    expect(target!.declared.trait).toBe("owned");
    expect(grantOperation("Invoice", row("Invoice", "delete"), target!.declared, ["clerk"])).toEqual({
      op: "setTraitPermission",
      trait: "owned",
      operation: "delete",
      grant: ["clerk"],
    });
    const [fresh] = grantTargets(row("Line", "read"));
    expect(grantOperation("Line", row("Line", "read"), fresh!.declared, ["clerk"])).toEqual({
      op: "setEntityPermission",
      entity: "Line",
      operation: "read",
      grant: ["clerk"],
    });
  });
});
