/**
 * Focused tests for M1-K04: verified ActorContext projection and parameterized action forms.
 * Acceptance: U45 (recipe parity / no Node imports), U63 (fail-closed surface & scope rules).
 */

import { describe, expect, it } from "vitest";
import { DocumentSchema } from "uidl-runtime";
import { compile } from "@kerangka/compiler";
import { ActorContextError, type ActorContext } from "@kerangka/ports";
import { RecipeProjector, ScreenNotFoundError, type Screen } from "../src/index.js";

type Node = {
  id: string;
  type: string;
  props?: Record<string, unknown>;
  events?: Record<string, Array<{ mutate?: Record<string, unknown> }>>;
  children?: Node[];
};

function find(node: Node, predicate: (n: Node) => boolean): Node | undefined {
  if (predicate(node)) return node;
  for (const child of node.children ?? []) {
    const hit = find(child, predicate);
    if (hit) return hit;
  }
  return undefined;
}

const makeActor = (overrides: Partial<ActorContext> = {}): ActorContext => ({
  actorKind: "workforce",
  principalId: "user-1",
  orgId: "org-alpha",
  workspaceId: "ws-main",
  portalTenantId: null,
  portalAppId: null,
  linkedPartyId: null,
  roles: ["warehouse-staff"],
  unitIds: ["unit-1"],
  policyVersion: "2026-12-29",
  permissions: ["stock:read", "stock:write"],
  ...overrides,
});

const inventoryKir = compile(
  JSON.stringify({
    kerangka: "0.1",
    app: "warehouse-ops",
    access: "closed",
    roles: ["warehouse-staff", "inventory-manager", "viewer"],
    entities: {
      StockItem: {
        fields: {
          sku: "string!",
          quantity: "int!",
          unitCost: "decimal(12,2)",
          internalNote: "string",
        },
        permissions: {
          read: ["warehouse-staff", "inventory-manager", "viewer"],
          update: ["inventory-manager"],
        },
        actions: {
          restock: {
            roles: ["warehouse-staff", "inventory-manager"],
            input: { amount: "int! >= 1", reason: "string" },
            when: "quantity >= 0",
            run: { quantity: "quantity + input.amount" },
          },
          secretAudit: {
            roles: ["inventory-manager"],
            input: { note: "string!" },
            when: "internalNote != ''",
            run: { internalNote: "input.note" },
          },
          unrestrictedPing: {
            roles: "everyone",
            input: { message: "string" },
            run: { internalNote: "input.message" },
          },
          unscopedAction: {
            input: { code: "string!" },
            run: { internalNote: "input.code" },
          },
        },
      },
    },
    views: {
      home: { dashboard: [{ kpi: "SKUs", count: "StockItem" }] },
      stockList: { list: "StockItem", columns: ["sku", "quantity", "unitCost"] },
      stockForm: { form: "StockItem" },
    },
    navigation: [
      { view: "home", roles: ["warehouse-staff", "inventory-manager", "viewer"] },
      { view: "stockList", roles: ["warehouse-staff", "inventory-manager"] },
    ],
  }),
);

describe("RecipeProjector verified ActorContext (M1-K04 / U45 / U63)", () => {
  const projector = new RecipeProjector(inventoryKir);

  it("projects list, form, and dashboard for a valid workforce actor", () => {
    const actor = makeActor({ roles: ["warehouse-staff"] });
    const listScreen = projector.projectList("stockList", {
      actor,
      surface: "workforce",
      hidden: ["unitCost"],
    });
    const formScreen = projector.projectForm(
      "stockForm",
      { actor, surface: "workforce", hidden: ["unitCost"], locked: ["sku"] },
      { id: "sku-1", data: { sku: "SKU-A", quantity: 10 }, version: 3 },
    );
    const dashScreen = projector.projectDashboard("home", [{ value: 12 }], {
      actor,
      surface: "workforce",
    });

    expect(DocumentSchema.safeParse(listScreen).success).toBe(true);
    expect(DocumentSchema.safeParse(formScreen).success).toBe(true);
    expect(DocumentSchema.safeParse(dashScreen).success).toBe(true);

    const listJson = JSON.stringify(listScreen);
    expect(listJson).not.toContain("unitCost");
    expect(listJson).not.toContain("org-alpha");
    expect(listJson).not.toContain("ws-main");
    expect(listJson).not.toContain("2026-12-29");
  });

  it("fails closed when ActorContext is missing or invalid", () => {
    expect(() =>
      projector.projectList("stockList", { actor: undefined as unknown as ActorContext }),
    ).toThrowError(ActorContextError);
    expect(() =>
      projector.projectForm("stockForm", { actor: undefined as unknown as ActorContext }),
    ).toThrowError(ActorContextError);
    expect(() =>
      projector.projectDashboard("home", [{ value: 1 }], { actor: undefined as unknown as ActorContext }),
    ).toThrowError(ActorContextError);

    const invalid = { ...makeActor(), orgId: "   " };
    try {
      projector.projectList("stockList", { actor: invalid });
      expect.unreachable("should have thrown");
    } catch (err) {
      expect(err).toBeInstanceOf(ActorContextError);
      expect((err as ActorContextError).code).toBe("TENANT_REQUIRED");
    }
  });

  it("enforces session surface boundaries fail-closed", () => {
    const portalActor = makeActor({
      actorKind: "portal_user",
      portalTenantId: "pt-1",
      portalAppId: "app-1",
      linkedPartyId: "party-1",
      roles: ["viewer"],
    });
    expect(() =>
      projector.projectList("stockList", { actor: portalActor, surface: "workforce" }),
    ).toThrowError(ActorContextError);

    const staffActor = makeActor({ actorKind: "workforce" });
    expect(() =>
      projector.projectList("stockList", { actor: staffActor, surface: "portal" }),
    ).toThrowError(ActorContextError);
  });

  it("denies closed entity views when actor lacks read role", () => {
    const outsider = makeActor({ roles: ["guest"] });
    try {
      projector.projectList("stockList", { actor: outsider, surface: "workforce" });
      expect.unreachable("should have thrown");
    } catch (err) {
      expect(err).toBeInstanceOf(ActorContextError);
      expect((err as ActorContextError).code).toBe("PERMISSION_DENIED");
    }
  });
});

describe("RecipeProjector parameterized action forms (M1-K04)", () => {
  const projector = new RecipeProjector(inventoryKir);

  it("compiles a parameterized action form using compileFormPage with mutate(transition)", () => {
    const actor = makeActor({ roles: ["warehouse-staff"] });
    const screen = projector.projectActionForm(
      {
        entity: "StockItem",
        action: "restock",
        record: {
          id: "item-1",
          version: 4,
          data: { sku: "SKU-1", unitCost: 99999, internalNote: "TOP-SECRET-COST" },
        },
        initialInput: { amount: 5, reason: "PO-100", internalNote: "SHOULD-DROP" },
      },
      { actor, surface: "workforce" },
    );

    expect(DocumentSchema.safeParse(screen).success).toBe(true);
    expect(screen.route).toBe("/stockitem/item-1/actions/restock");

    const serialized = JSON.stringify(screen);
    expect(serialized).not.toContain("TOP-SECRET-COST");
    expect(serialized).not.toContain("99999");
    expect(serialized).not.toContain("SHOULD-DROP");
    expect(serialized).not.toContain("quantity >= 0");
    expect(serialized).not.toContain("quantity + input.amount");

    const submitBtn = find(screen.root as unknown as Node, (n) => n.id === "save-btn");
    expect(submitBtn?.props?.label).toBe("Restock");
    expect(submitBtn?.events?.onClick?.[0]?.mutate).toMatchObject({
      operation: "transition",
      collection: "StockItem",
      transition: "restock",
      payload: {
        amount: { $expr: { path: "state.amount" } },
        reason: { $expr: { path: "state.reason" } },
      },
      version: { $expr: { path: "state._meta.version" } },
    });

    const state = (screen as unknown as { state: Record<string, unknown> }).state;
    expect(state.amount).toBe(5);
    expect(state.reason).toBe("PO-100");
    expect(state.internalNote).toBeUndefined();
    expect(state._meta).toEqual({ version: 4 });
  });

  it("denies unauthorized or unscoped actions fail-closed and allows everyone: true", () => {
    const staff = makeActor({ roles: ["warehouse-staff"] });
    expect(() =>
      projector.projectActionForm(
        { entity: "StockItem", action: "secretAudit", record: { id: "item-1", data: {} } },
        { actor: staff, surface: "workforce" },
      ),
    ).toThrowError(ActorContextError);

    expect(() =>
      projector.projectActionForm(
        { entity: "StockItem", action: "unscopedAction", record: { id: "item-1", data: {} } },
        { actor: staff, surface: "workforce" },
      ),
    ).toThrowError(ActorContextError);

    const pingScreen = projector.projectActionForm(
      { entity: "StockItem", action: "unrestrictedPing", record: { id: "item-1", data: {} } },
      { actor: staff, surface: "workforce" },
    );
    expect(DocumentSchema.safeParse(pingScreen).success).toBe(true);
  });

  it("throws ScreenNotFoundError for unknown entity or action", () => {
    expect(() =>
      projector.actionForm({ entity: "Missing", action: "restock", record: { id: "1", data: {} } }),
    ).toThrowError(ScreenNotFoundError);
    expect(() =>
      projector.actionForm({ entity: "StockItem", action: "missing", record: { id: "1", data: {} } }),
    ).toThrowError(ScreenNotFoundError);
  });

  it("rejects raw script markup in projected initial input", () => {
    const staff = makeActor({ roles: ["warehouse-staff"] });
    expect(() =>
      projector.projectActionForm(
        {
          entity: "StockItem",
          action: "restock",
          record: { id: "item-1", data: {} },
          initialInput: { reason: "<script>alert(1)</script>" },
        },
        { actor: staff, surface: "workforce" },
      ),
    ).toThrowError(ActorContextError);
  });
});
