/**
 * Navigation entries with a role filter, and the landing page they give each role (ADR-0052).
 * The filter is presentation: the compiler checks that it names declared views and roles, and
 * the verifier warns when it shows a role a screen that role's permissions would refuse.
 */

import { describe, expect, it } from "vitest";
import {
  compile,
  landingView,
  modelSchema,
  navigationEntries,
  UIDLGenerator,
  validateModelStructure,
  verifyDocument,
  visibleNavigation,
} from "../src/index.js";

const leave = (navigation: unknown[]) => ({
  kerangka: "0.1",
  app: "leave",
  roles: ["employee", "manager"],
  entities: {
    Request: {
      fields: { reason: "string" },
      permissions: {
        read: ["employee", "manager"],
        create: { employee: true, manager: "reason != ''" },
      },
    },
    Approval: {
      fields: { note: "string" },
      permissions: { read: { manager: true, employee: "len(note) == 0" } },
    },
  },
  views: {
    home: { dashboard: [{ kpi: "Requests", count: "Request" }] },
    requests: { list: "Request" },
    request: { form: "Request" },
    approvals: { list: "Approval" },
  },
  navigation,
});

const structural = (navigation: unknown[]) => validateModelStructure(leave(navigation));
const warnings = (navigation: unknown[]) =>
  verifyDocument(compile(JSON.stringify(leave(navigation))))
    .warnings.filter((finding) => finding.code === "NAVIGATION_ROLE_CANNOT_OPEN");

describe("navigation entries", () => {
  it("reads a view id as an entry shown to every role, and an object as a filtered entry", () => {
    expect(navigationEntries(["home", { view: "approvals", roles: ["manager"] }, { view: "requests" }])).toEqual([
      { view: "home" },
      { view: "approvals", roles: ["manager"] },
      { view: "requests" },
    ]);
  });

  it("drops an entry with no view, and narrows a malformed filter instead of widening it", () => {
    expect(navigationEntries([42, null, { roles: ["manager"] }, { view: "approvals", roles: "manager" }])).toEqual([
      { view: "approvals", roles: [] },
    ]);
    expect(navigationEntries(undefined)).toEqual([]);
  });

  it("shows a viewer the unfiltered entries and the entries for its roles, in order", () => {
    const navigation = [{ view: "approvals", roles: ["manager"] }, { view: "requests", roles: ["employee"] }, "home"];
    expect(visibleNavigation(navigation, { roles: ["employee"] }).map((e) => e.view)).toEqual(["requests", "home"]);
    expect(visibleNavigation(navigation, { roles: [] }).map((e) => e.view)).toEqual(["home"]);
    expect(visibleNavigation(navigation).map((e) => e.view)).toEqual(["approvals", "requests", "home"]);
  });

  it("lands each role on the first entry it sees, and a role that sees none nowhere", () => {
    const navigation = [{ view: "approvals", roles: ["manager"] }, { view: "requests", roles: ["employee", "manager"] }];
    expect(landingView(navigation, { roles: ["manager"] })).toBe("approvals");
    expect(landingView(navigation, { roles: ["employee"] })).toBe("requests");
    expect(landingView(navigation, { roles: ["auditor"] })).toBeUndefined();
  });
});

describe("navigation structure", () => {
  it("accepts view ids and object entries that name declared views and roles", () => {
    expect(structural(["home", { view: "approvals", roles: ["manager"] }, { view: "requests" }])).toEqual([]);
    expect(() => compile(JSON.stringify(leave(["home", { view: "approvals", roles: ["manager"] }])))).not.toThrow();
  });

  it("leaves a view id entry unchecked, as it always was", () => {
    expect(structural(["home", "customer-list"])).toEqual([]);
  });

  it("refuses an object entry that names an undeclared view", () => {
    expect(structural([{ view: "approval" }])).toEqual([
      expect.objectContaining({ code: "NAVIGATION_UNKNOWN_VIEW", path: "/navigation/0/view", hint: "Did you mean 'approvals'?" }),
    ]);
  });

  it("refuses an object entry that names an undeclared role", () => {
    expect(structural([{ view: "approvals", roles: ["manager", "managr"] }])).toEqual([
      expect.objectContaining({ code: "NAVIGATION_UNKNOWN_ROLE", path: "/navigation/0/roles/1", hint: "Did you mean 'manager'?" }),
    ]);
  });

  it("refuses an empty or malformed roles list, an entry without a view, and an unknown key", () => {
    const codes = (navigation: unknown[]) => structural(navigation).map((d) => `${d.code} ${d.path}`);
    expect(codes([{ view: "approvals", roles: [] }])).toEqual(["SCHEMA_INVALID /navigation/0/roles"]);
    expect(codes([{ view: "approvals", roles: "manager" }])).toEqual(["SCHEMA_INVALID /navigation/0/roles"]);
    expect(codes([{ roles: ["manager"] }])).toEqual(["SCHEMA_INVALID /navigation/0/view"]);
    expect(codes([{ view: "approvals", when: "actor.id != ''" }])).toEqual(["UNKNOWN_KEY /navigation/0/when"]);
    expect(codes([7])).toEqual(["SCHEMA_INVALID /navigation/0"]);
  });

  it("fails the compile on a navigation error", () => {
    expect(() => compile(JSON.stringify(leave([{ view: "nope" }])))).toThrow(/structural error/);
  });

  it("describes both entry forms in the published schema", () => {
    const properties = (modelSchema() as { properties: Record<string, { items?: { oneOf?: unknown[] } }> }).properties;
    expect(properties.navigation?.items?.oneOf).toHaveLength(2);
  });
});

describe("navigation permission warning", () => {
  it("warns when a list is shown to a role with a condition that a list cannot evaluate", () => {
    expect(warnings([{ view: "approvals", roles: ["manager", "employee"] }])).toEqual([
      expect.objectContaining({ severity: "warning", path: "/navigation/0/roles", message: expect.stringContaining("role 'employee'") }),
    ]);
  });

  it("accepts a list for a role with a condition that a list evaluates", () => {
    const model = leave([{ view: "approvals", roles: ["manager", "employee"] }]);
    model.entities.Approval.permissions.read.employee = "note == ''";
    expect(verifyDocument(compile(JSON.stringify(model))).warnings.map(({ code }) => code)).not.toContain("NAVIGATION_ROLE_CANNOT_OPEN");
  });

  it("accepts a conditional create grant for a form, which is decided when the form is submitted", () => {
    expect(warnings([{ view: "request", roles: ["employee", "manager"] }])).toEqual([]);
  });

  it("warns when a form is shown to a role that the declared create does not name", () => {
    const model = leave([{ view: "request", roles: ["employee", "manager"] }]);
    Object.assign(model.entities.Request, { actions: { create: { roles: ["manager"] }, read: { roles: ["manager"] } } });
    const { warnings } = verifyDocument(compile(JSON.stringify(model)));
    expect(warnings.filter(({ code }) => code.startsWith("NAVIGATION_"))).toEqual([
      expect.objectContaining({ code: "NAVIGATION_ROLE_CANNOT_OPEN", message: expect.stringContaining("role 'employee'") }),
    ]);
  });

  it("does not check dashboards or entries shown to every role", () => {
    expect(warnings(["approvals", { view: "home", roles: ["employee"] }])).toEqual([]);
  });
});

describe("the static Navbar", () => {
  it("lists object entries too, unfiltered, because a static document has no actor", () => {
    const documents = UIDLGenerator.generate(compile(JSON.stringify(leave([{ view: "approvals", roles: ["manager"] }, "requests"]))));
    const navbar = JSON.stringify(documents.request);
    expect(navbar).toContain('"nav-approvals"');
    expect(navbar).toContain('"nav-requests"');
  });
});
