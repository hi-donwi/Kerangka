import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import type { Inspection, ScreenInfo } from "../../../../packages/studio-server/src/contracts.js";
import { groupEndpoints, readEndpoints } from "./endpoints.js";
import { buildErd } from "./erd.js";
import { buildPipeline, describeGrant } from "./pipeline.js";
import { findEntity, readModel, type Runners } from "./source.js";
import { primaryKey, snakeCase, tableColumns, tableStatement } from "./sql.js";
import { buildSystemMap } from "./system-map.js";

// The reference model and what the generator really emits for it. A server test keeps
// these snapshots honest, so a generator change cannot leave the canvas reading stale output.
const read = (path: string) => readFileSync(new URL(path, import.meta.url), "utf8");
const sourceText = read("../../../../packages/cli/test/fixtures/studio/approval.kerangka.json");
const openapi = read("./fixtures/approval.openapi.json");
const postgres = read("./fixtures/approval.postgres.sql");
const model = readModel({ format: "json", text: sourceText }, null);
const request = findEntity(model, "Request")!;

describe("model source", () => {
  it("reads authored constraints, rules, grants, and the workflow", () => {
    expect(model.editable).toBe(true);
    expect(model.roles).toEqual(["employee", "manager"]);
    expect(request.fields.map((field) => field.name)).toEqual(["id", "employeeId", "title", "days", "status"]);
    const days = request.fields.find((field) => field.name === "days")!;
    expect(days.definition).toMatchObject({ type: "int", required: true, min: 1, max: 30 });
    const status = request.fields.find((field) => field.name === "status")!;
    expect(status.definition).toMatchObject({ type: "enum", values: ["draft", "submitted", "approved", "rejected"], default: "draft" });
    expect(request.rules).toEqual([
      { id: "title-not-blank", field: "title", check: "len(trim(title)) > 0", message: "Title must not be blank", editable: true },
    ]);
    expect(request.permissions).toEqual({
      create: { employee: "employeeId == actor.id && status == 'draft'" },
      read: ["employee", "manager"],
      update: [],
      delete: [],
    });
    expect(request.workflow?.transitions.find((item) => item.name === "approve")).toEqual({
      name: "approve",
      from: ["submitted"],
      to: "approved",
      roles: ["manager"],
      runners: ["manager"],
      when: "employeeId != actor.id",
    });
    expect(model.views).toEqual([
      { name: "requests", kind: "list", entity: "Request", open: "request", columns: ["title", "employeeId", "days", "status"] },
      {
        name: "request",
        kind: "form",
        entity: "Request",
        sections: [["employeeId", "title"], ["days"]],
        sectionTitles: ["Identity", "Request"],
      },
    ]);
    expect(model.navigation).toEqual([]);
  });

  it("reads who may do what from the compiled model, and what to edit from the source", () => {
    const text = JSON.stringify({
      roles: { clerk: {}, manager: { includes: ["clerk"] } },
      access: "closed",
      entities: {
        Memo: {
          fields: { id: "string!" },
          permissions: { read: "everyone", create: ["clerk"] },
          workflow: { field: "status", transitions: { send: { from: "a", to: "b", roles: ["clerk"] }, back: { from: "b", to: "a" }, end: { from: "b", to: "c", roles: "everyone" } } },
        },
      },
    });
    const compiled = {
      entities: [
        {
          name: "Memo",
          permissions: { create: ["clerk", "manager"], update: [], delete: [] },
          everyone: ["read"],
          operations: [
            { name: "send", kind: "transition", roles: ["clerk", "manager"], guarded: false },
            { name: "back", kind: "transition", roles: [], guarded: false },
            { name: "end", kind: "transition", guarded: false },
          ],
        },
      ],
    } as unknown as Inspection;
    const read = (inspection: Inspection | null) => {
      const { closed, roles, entities } = readModel({ format: "json", text }, inspection);
      const memo = entities[0]!;
      return { closed, roles, written: memo.permissions, access: memo.access, runners: memo.workflow!.transitions.map((item) => item.runners) };
    };
    const written = { read: "everyone", create: ["clerk"] };
    const head = { closed: true, roles: ["clerk", "manager"], written };
    expect(read(compiled)).toEqual({
      ...head,
      access: { read: "everyone", create: ["clerk", "manager"], update: [], delete: [] },
      runners: [["clerk", "manager"], [], "everyone"],
    });
    // A draft that does not compile shows what its source says.
    expect(read(null)).toEqual({ ...head, access: { ...written, update: [], delete: [] }, runners: [["clerk"], [], "everyone"] });
  });

  it("marks a field it cannot read instead of dropping it", () => {
    const broken = readModel({ format: "json", text: JSON.stringify({ entities: { A: { fields: { x: 7 } } } }) }, null);
    expect(broken.entities[0]!.fields[0]).toMatchObject({ name: "x", invalid: true });
  });

  it("falls back to the inspection, read-only, for a YAML entry", () => {
    const inspection = {
      roles: ["staff"],
      screens: [
        { id: "page-1a", label: "ticket", kind: "form", route: "/ticket/:id", pointer: "/views/ticket", entity: "Ticket" },
        { id: "page-1b", label: "pages/help.uidl.json", kind: "authored", route: "", pointer: "" },
      ],
      entities: [
        {
          name: "Ticket",
          pointer: "/entities/Ticket",
          fields: [{ name: "id", type: "string", required: true, computed: false }],
          operations: [{ name: "close", kind: "transition", roles: ["staff"], from: ["open"], to: "closed", guarded: false }],
          workflow: { states: ["open", "closed"], terminal: ["closed"] },
          permissions: { read: ["staff"] },
        },
      ],
    } as unknown as Inspection;
    const yaml = readModel({ format: "yaml", text: "app: x" }, inspection);
    expect(yaml.editable).toBe(false);
    expect(yaml.entities[0]).toMatchObject({ name: "Ticket", permissions: { read: ["staff"] } });
    expect(yaml.entities[0]!.workflow?.transitions[0]).toMatchObject({ name: "close", from: ["open"], to: "closed" });
    expect(yaml.views).toEqual([
      { name: "ticket", kind: "form", entity: "Ticket" },
      { name: "page-1b", kind: "other", entity: undefined },
    ]);
  });
});

describe("generated endpoints", () => {
  const endpoints = readEndpoints(openapi);

  it("reads every generated route with its kind and responses", () => {
    expect(endpoints.map((item) => `${item.method} ${item.path} ${item.kind}`)).toEqual([
      "GET /api/request list",
      "POST /api/request create",
      "GET /api/request/events stream",
      "GET /api/request/{id} get",
      "PUT /api/request/{id} update",
      "PATCH /api/request/{id} update",
      "DELETE /api/request/{id} delete",
      "POST /api/request/{id}/actions/submit action",
      "POST /api/request/{id}/actions/approve action",
      "POST /api/request/{id}/actions/reject action",
    ]);
    const submit = endpoints.find((item) => item.id === "request_submit")!;
    expect(submit).toMatchObject({ entity: "Request", operation: "submit", responses: ["200", "400", "403", "404", "409", "413", "422", "501"], hasBody: false });
    expect(endpoints.find((item) => item.kind === "create")!.hasBody).toBe(true);
    expect(endpoints.find((item) => item.kind === "list")!.query).toContain("limit");
    expect(groupEndpoints(endpoints)).toHaveLength(1);
  });

  it("returns nothing for a contract it cannot read", () => {
    expect(readEndpoints("not json")).toEqual([]);
    expect(readEndpoints("{}")).toEqual([]);
  });
});

describe("request pipeline", () => {
  const endpoints = readEndpoints(openapi);
  const pipeline = (id: string) => buildPipeline(endpoints.find((item) => item.id === id)!, request, "request");

  it("draws create as access, validation, and insert with declared refusals", () => {
    const steps = pipeline("createRequest").steps;
    expect(steps.map((step) => step.kind)).toEqual(["request", "access", "validate", "change", "respond"]);
    expect(steps[0]!.detail).toContain("Body: id, employeeId, title, days, status");
    expect(steps[1]).toMatchObject({ permission: "create", refusal: { status: "403" }, editable: true });
    expect(steps[1]!.detail).toEqual(["employee if employeeId == actor.id && status == 'draft'"]);
    expect(steps[2]!.refusal).toEqual({ status: "400", label: "Invalid input" });
    expect(steps[2]!.detail).toContain("Rule title-not-blank: Title must not be blank");
    expect(steps[3]!.detail).toEqual(["INSERT INTO request"]);
    expect(steps[4]!.detail).toEqual(["201 Created"]);
  });

  it("draws a transition as role access, a state check, and a state change", () => {
    const steps = pipeline("request_approve").steps;
    expect(steps.map((step) => `${step.kind}:${step.title}`)).toEqual([
      "request:Request",
      "load:Find record",
      "access:Access",
      "validate:State check",
      "change:Change state",
      "respond:Respond",
    ]);
    expect(steps[2]!.detail).toEqual(["manager", "Guard: employeeId != actor.id"]);
    expect(steps[2]).toMatchObject({ transition: "approve", refusal: { status: "403" } });
    expect(steps[3]!.detail).toEqual(["Must be submitted"]);
    expect(steps[4]!.detail).toEqual(["status to approved"]);
  });

  it("reads a transition for everyone as open, one with no role as closed, and one without states as never running", () => {
    const approve = request.workflow!.transitions.find((transition) => transition.name === "approve")!;
    const stepsFor = (runners: Runners) => {
      const entity = { ...request, workflow: { ...request.workflow!, transitions: [{ ...approve, runners, from: [] }] } };
      return buildPipeline(endpoints.find((item) => item.id === "request_approve")!, entity, "request").steps;
    };
    const steps = stepsFor("everyone");
    expect(steps.find((step) => step.kind === "access")!.detail).toEqual(["Everyone", "Guard: employeeId != actor.id"]);
    expect(stepsFor([]).find((step) => step.kind === "access")!.detail).toEqual(["Nobody", "Guard: employeeId != actor.id"]);
    expect(steps.find((step) => step.kind === "validate")!.detail).toEqual(["Never: no starting state is declared"]);
  });

  it("draws a refusal only where the contract declares the response", () => {
    const get = pipeline("getRequest").steps;
    const undeclared = { ...endpoints.find((item) => item.id === "getRequest")!, responses: ["200", "404"] };
    expect(buildPipeline(undeclared, request, "request").steps.find((step) => step.kind === "access")!.refusal).toBeUndefined();
    expect(get.find((step) => step.kind === "load")!.refusal).toEqual({ status: "404", label: "Not found" });
    expect(pipeline("updateRequest").steps.find((step) => step.kind === "access")!.detail).toEqual(["Nobody"]);
  });

  it("words a grant the way a reviewer reads it", () => {
    expect(describeGrant(undefined)).toEqual(["Everyone: not declared"]);
    expect(describeGrant("everyone")).toEqual(["Everyone"]);
    expect(describeGrant({ clerk: "ownerId == actor.id", guest: "false" })).toEqual(["clerk if ownerId == actor.id"]);
    expect(describeGrant([])).toEqual(["Nobody"]);
    expect(describeGrant({ manager: "true" })).toEqual(["manager"]);
  });
});

describe("tables", () => {
  it("reads the generated statement, its columns, and its key", () => {
    expect(snakeCase("LeaveRequest")).toBe("leave_request");
    expect(snakeCase("employeeId")).toBe("employee_id");
    expect(snakeCase("HTTPLog")).toBe("http_log");
    const statement = tableStatement(postgres, "request")!;
    // The generator quotes every identifier; the reader accepts either form.
    expect(statement.startsWith('CREATE TABLE IF NOT EXISTS "request" (')).toBe(true);
    expect(statement.endsWith(");")).toBe(true);
    expect(tableColumns(statement).map((column) => column.name)).toEqual([
      "id", "employee_id", "title", "days", "status", "created_at", "updated_at", "created_by", "updated_by",
      "version", "deleted", "deleted_at",
    ]);
    expect(primaryKey(statement)).toEqual(["id"]);
    expect(tableStatement(postgres, "missing")).toBeUndefined();
  });

  it("joins model fields to their columns and marks generator columns as system", () => {
    const erd = buildErd(model, postgres);
    const table = erd.tables[0]!;
    expect(table).toMatchObject({ entity: "Request", table: "request", ruleCount: 1 });
    const byName = Object.fromEntries(table.columns.map((column) => [column.name, column]));
    expect(byName.employeeId).toMatchObject({ column: "employee_id", typeLabel: "string", required: true, system: false });
    expect(byName.id!.key).toBe(true);
    expect(byName.days!.sql).toBe('"days" INTEGER NOT NULL CHECK ("days" >= 1 AND "days" <= 30)');
    expect(byName.status).toMatchObject({ typeLabel: "enum", values: ["draft", "submitted", "approved", "rejected"] });
    expect(byName.created_at).toMatchObject({ system: true, required: true });
    expect(erd.relations).toEqual([]);
  });

  it("draws a relation for a reference and a list of references", () => {
    const text = JSON.stringify({
      entities: {
        Customer: { fields: { id: "uuid!" } },
        Order: { fields: { id: "uuid!", customer: { type: "ref", target: "Customer" }, items: "list(ref(Customer))" } },
      },
    });
    const erd = buildErd(readModel({ format: "json", text }, null), "");
    expect(erd.relations.map((item) => `${item.from}.${item.field}->${item.to}`)).toContain("Order.customer->Customer");
    expect(erd.tables[1]!.columns.find((column) => column.name === "customer")!.typeLabel).toBe("ref Customer");
  });
});

describe("system map", () => {
  it("links screens to the API they call and the API to its table", () => {
    // Shaped like the server's screens: hashed ids, view names as labels, and a pointer
    // into the source. Only the form screen carries its entity.
    const screens = [
      { id: "page-0a", label: "requests", kind: "list", route: "/requests", pointer: "/views/requests" },
      { id: "page-0b", label: "request", kind: "form", route: "/request/:id", pointer: "/views/request", entity: "Request" },
      { id: "page-0c", label: "pages/help.uidl.json", kind: "authored", route: "", pointer: "" },
    ] as ScreenInfo[];
    const endpoints = readEndpoints(openapi);
    const map = buildSystemMap(screens, model, endpoints, buildErd(model, postgres));
    expect(map.screens.map((screen) => screen.entity)).toEqual(["Request", "Request", undefined]);
    expect(map.apis).toEqual([
      {
        entity: "Request",
        count: 10,
        methods: [
          { method: "GET", count: 3 },
          { method: "POST", count: 4 },
          { method: "PUT", count: 1 },
          { method: "PATCH", count: 1 },
          { method: "DELETE", count: 1 },
        ],
        actions: ["submit", "approve", "reject"],
      },
    ]);
    expect(map.links.map((link) => `${link.from}->${link.to}`)).toEqual([
      "screen:page-0a->api:Request",
      "screen:page-0b->api:Request",
      "api:Request->table:Request",
    ]);
  });
});
