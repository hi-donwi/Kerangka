import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import type { Inspection, ScreenInfo } from "../../../../packages/studio-server/src/contracts.js";
import {
  ANY_ROLE,
  addEntry,
  buildFrontendFlow,
  flowScreenId,
  moveEntry,
  navigationInput,
  removeEntry,
  roleLabel,
  screenAccess,
  setEntryRole,
  showToEveryRole,
} from "./frontend.js";
import { readModel } from "./source.js";

// The reference model, varied per test. Screens are shaped like the server's: hashed ids,
// view names as labels, and only the form screen carries its entity.
const reference = JSON.parse(
  readFileSync(new URL("../../../../packages/cli/test/fixtures/studio/approval.kerangka.json", import.meta.url), "utf8"),
) as Record<string, any>;

/** The model, and with `read` the grants that the compiler makes of its `permissions.read`. */
function modelWith(change: (document: Record<string, any>) => void, read?: Record<string, unknown>, readConditions?: Record<string, string>) {
  const document = structuredClone(reference);
  change(document);
  const entities = [{ name: "Request", fields: [], operations: [], permissions: { read }, readConditions }];
  const inspection = { roles: [], navigation: [], screens: [], entities } as unknown as Inspection;
  return readModel({ format: "json", text: JSON.stringify(document, null, 2) }, read ? inspection : null);
}

const screens = [
  { id: "page-0a", label: "requests", kind: "list", route: "/requests", pointer: "/views/requests" },
  { id: "page-0b", label: "request", kind: "form", route: "/request/:id", pointer: "/views/request", entity: "Request" },
] as ScreenInfo[];

const linkIds = (flow: ReturnType<typeof buildFrontendFlow>) => flow.links.map((link) => `${link.kind} ${link.from}->${link.to}`);

describe("frontend flow (ADR-0052)", () => {
  it("draws the session, the roles, and the list that opens the form when no navigation is declared", () => {
    const flow = buildFrontendFlow(screens, modelWith(() => {}));
    expect(flow.roles).toEqual([
      { name: "employee", label: "employee", views: [] },
      { name: "manager", label: "manager", views: [] },
    ]);
    expect(linkIds(flow)).toEqual([
      "session gate->role:employee",
      "session gate->role:manager",
      "opens screen:requests->screen:request",
    ]);
    expect(flow.screens.map((screen) => [screen.id, screen.entity, screen.navigable, screen.entry, screen.reachable])).toEqual([
      ["requests", "Request", true, -1, false],
      ["request", "Request", false, -1, false],
    ]);
    expect(flow.screens[0]!.requirement).toEqual({ entity: "Request", operation: "read", conditional: false });
    expect(flow.screens[1]!.requirement).toEqual({ entity: "Request", operation: "create", conditional: true });
    expect(flow.screens[1]!.transitions.map((transition) => transition.name)).toEqual(["submit", "approve", "reject"]);
    expect(flow.dangling).toEqual([]);
  });

  it("routes each role by its filtered navigation, reaches the opened form, and names dangling entries", () => {
    const model = modelWith((document) => {
      document.navigation = [{ view: "requests", roles: ["manager"] }, "ghost"];
    });
    const flow = buildFrontendFlow(screens, model);
    expect(flow.roles.map((role) => [role.name, role.views])).toEqual([
      ["employee", []],
      ["manager", ["requests"]],
    ]);
    expect(flow.links.find((link) => link.kind === "lands")).toEqual({
      id: "route:manager:requests",
      from: "role:manager",
      to: "screen:requests",
      kind: "lands",
      order: 1,
    });
    expect(flow.screens.map((screen) => [screen.id, screen.entry, screen.reachable])).toEqual([
      ["requests", 0, true],
      ["request", -1, true],
    ]);
    expect(flow.dangling).toEqual(["ghost"]);
  });

  it("marks a route the host will refuse, and reads a grant written true as a grant", () => {
    const read = { employee: "len(title) > 3", manager: true };
    const model = modelWith((document) => {
      document.entities.Request.permissions.read = read;
      document.navigation = ["requests"];
    }, read);
    const flow = buildFrontendFlow(screens, model);
    const routes = flow.links.filter((link) => link.kind === "lands");
    expect(routes.map((link) => [link.from, link.refused])).toEqual([
      ["role:employee", "'employee' may read Request only under a condition that a list cannot evaluate."],
      ["role:manager", undefined],
    ]);
    const list = flow.screens[0]!;
    expect(screenAccess(list, "manager", model)).toEqual({ kind: "allowed" });
  });

  it("lets a role with a condition list, where the compiler wrote it into the read filter", () => {
    const own = "employeeId == actor.id";
    const change = (document: Record<string, any>) => {
      document.entities.Request.permissions.read = { employee: own, manager: true };
    };
    const compiled = modelWith(change, { employee: true, manager: true }, { employee: own });
    expect(compiled.entities[0]!.access.read).toEqual({ employee: own, manager: "true" });
    for (const model of [compiled, modelWith(change)]) {
      const list = buildFrontendFlow(screens, model).screens[0]!;
      expect(screenAccess(list, "employee", model)).toEqual({ kind: "allowed" });
      expect(screenAccess(list, "guest", model).kind).toBe("refused");
    }
  });

  it("lets a form open on a conditional create, which is decided on submit", () => {
    const model = modelWith(() => {});
    const form = buildFrontendFlow(screens, model).screens[1]!;
    expect(screenAccess(form, "employee", model)).toEqual({ kind: "on-submit" });
    expect(screenAccess(form, "manager", model)).toEqual({
      kind: "refused",
      reason: "'manager' is not granted create on Request.",
    });
    expect(screenAccess({ requirement: undefined }, "manager", model)).toEqual({ kind: "open" });
  });

  it("asks for the roles of a create that the model declares, in the source and in the inspection", () => {
    const model = modelWith((document) => {
      document.entities.Request.actions = { create: { roles: ["manager"] } };
      document.entities.Request.permissions.create = ["employee", "manager"];
    });
    const form = buildFrontendFlow(screens, model).screens[1]!;
    const refused = { kind: "refused", reason: "'employee' is not granted create on Request." };
    expect(screenAccess(form, "employee", model)).toEqual(refused);
    expect(screenAccess(form, "manager", model)).toEqual({ kind: "allowed" });

    const operations = [{ name: "create", kind: "action", roles: ["manager"], guarded: false }];
    const inspection = { roles: [], navigation: [], screens: [], entities: [{ name: "Request", fields: [], operations }] };
    const inspected = readModel(undefined, inspection as unknown as Parameters<typeof readModel>[1]);
    expect(screenAccess(form, "employee", inspected)).toEqual(refused);
    expect(screenAccess(form, "manager", inspected)).toEqual({ kind: "allowed" });
  });

  it("draws one role for a model that declares none", () => {
    const model = modelWith((document) => {
      delete document.roles;
      delete document.entities.Request.permissions;
      document.navigation = ["requests"];
    });
    const flow = buildFrontendFlow(screens, model);
    expect(flow.roles).toEqual([{ name: ANY_ROLE, label: "Any signed-in user", views: ["requests"] }]);
    expect(roleLabel(ANY_ROLE)).toBe("Any signed-in user");
    expect(screenAccess(flow.screens[0]!, ANY_ROLE, model)).toEqual({ kind: "allowed" });
  });

  it("names a screen by its view id, or an authored page by its own id", () => {
    expect(flowScreenId({ id: "page-0a", kind: "list", label: "requests" })).toBe("requests");
    expect(flowScreenId({ id: "page-0c", kind: "authored", label: "pages/help.uidl.json" })).toBe("page-0c");
  });
});

describe("navigation edits", () => {
  const declared = ["employee", "manager", "auditor"];

  it("writes an unfiltered entry as its view id", () => {
    expect(navigationInput([{ view: "home" }, { view: "approvals", roles: ["manager"] }])).toEqual([
      "home",
      { view: "approvals", roles: ["manager"] },
    ]);
  });

  it("filters an entry per role in declared order, and drops the filter when every role sees it", () => {
    const hidden = setEntryRole([{ view: "requests" }], 0, "employee", false, declared);
    expect(hidden).toEqual([{ view: "requests", roles: ["manager", "auditor"] }]);
    expect(setEntryRole([{ view: "requests", roles: ["auditor"] }], 0, "employee", true, declared)).toEqual([
      { view: "requests", roles: ["employee", "auditor"] },
    ]);
    expect(setEntryRole(hidden, 0, "employee", true, declared)).toEqual([{ view: "requests" }]);
  });

  it("removes an entry hidden from its last role, and leaves an out-of-range index alone", () => {
    const entries = [{ view: "home" }, { view: "approvals", roles: ["manager"] }];
    expect(setEntryRole(entries, 1, "manager", false, declared)).toEqual([{ view: "home" }]);
    expect(setEntryRole(entries, 5, "manager", false, declared)).toEqual(entries);
  });

  it("moves, adds, removes, and unfilters entries without touching the others", () => {
    const entries = [{ view: "home" }, { view: "approvals", roles: ["manager"] }, { view: "reports" }];
    expect(moveEntry(entries, 1, -1).map((entry) => entry.view)).toEqual(["approvals", "home", "reports"]);
    expect(moveEntry(entries, 2, 1)).toEqual(entries);
    expect(moveEntry(entries, 0, -1)).toEqual(entries);
    expect(addEntry(entries, "audit").at(-1)).toEqual({ view: "audit" });
    expect(removeEntry(entries, 0).map((entry) => entry.view)).toEqual(["approvals", "reports"]);
    expect(showToEveryRole(entries, 1)[1]).toEqual({ view: "approvals" });
    expect(entries[1]).toEqual({ view: "approvals", roles: ["manager"] });
  });
});
