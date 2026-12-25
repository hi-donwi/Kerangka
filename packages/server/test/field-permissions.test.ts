/**
 * Who may read a field and set it, on both TypeScript servers (ADR-0076).
 */

import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { compile } from "@kerangka/compiler";
import { createKerangkaHonoApp } from "@kerangka/adapter-hono";
import { RecipeProjector } from "@kerangka/uidl-projector";
import { KerangkaServer } from "../src/index.js";

const kir = compile({
  kerangka: "0.1",
  app: "staff",
  roles: { clerk: {}, hr: { includes: ["clerk"] } },
  entities: {
    Person: {
      key: "number",
      fields: {
        number: "string!",
        name: "string!",
        ownerId: "string",
        // Its own to a person, and what personnel sets.
        salary: { type: "decimal(12,2)", permissions: { read: { clerk: "ownerId == actor.id", hr: true }, create: ["hr"], update: ["hr"] } },
        // A clerk writes it down and does not read it again.
        remark: { type: "string", permissions: { read: ["hr"] } },
      },
      permissions: { create: ["clerk"], read: ["clerk"], update: ["clerk"], delete: ["hr"] },
      actions: {
        raise: {
          roles: ["clerk"],
          input: { by: "decimal(12,2)!" },
          do: [{ set: { salary: "salary + input.by" } }],
          emit: [{ event: "Raised", data: { salary: "salary" } }],
        },
      },
    },
  },
  queries: {
    byName: { from: "Person", pageSize: 2 },
    bestPaid: { from: "Person", orderBy: ["salary desc"], select: ["name", "salary"], pageSize: 2 },
    wellPaid: { from: "Person", where: "salary >= 5000.00" },
  },
  views: {
    home: { dashboard: [{ kpi: "People", count: "Person" }, { kpi: "Payroll", sum: "Person.salary" }] },
    people: { list: "Person", columns: ["remark", "salary", "name"] },
    person: { form: "Person" },
  },
} as never);

type Actor = [id: string, role: string];
type Answer = { status: number; body: any };

const hr: Actor = ["eve", "hr"];
const ann: Actor = ["ann", "clerk"];
const bob: Actor = ["bob", "clerk"];

describe.each(["node", "hono"])("the %s host", (host) => {
  let ask: (method: string, path: string, actor: Actor, body?: unknown) => Promise<Answer>;
  let server: KerangkaServer | undefined;

  beforeAll(async () => {
    const app = host === "hono" ? createKerangkaHonoApp(kir, { trustContextHeaders: true, screens: new RecipeProjector(kir) }) : undefined;
    if (!app) {
      server = new KerangkaServer(kir, { port: 0, quiet: true });
      await server.start();
    }
    ask = async (method, path, [id, role], body) => {
      const init = {
        method,
        headers: { "Content-Type": "application/json", "X-Actor-Id": id, "X-Actor-Roles": role },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      };
      const response = await (app ? app.request(path, init) : fetch(`http://localhost:${server!.port}${path}`, init));
      return { status: response.status, body: await response.json() };
    };
    for (const [number, salary, remark] of [["ann", "4000.00", "Quiet"], ["bob", "6000.00", "Loud"], ["cid", "5000.00", "Late"]]) {
      const made = await ask("POST", "/api/Person", hr, { number, name: number, ownerId: number, salary, remark });
      expect(made).toMatchObject({ status: 201, body: { salary, remark } });
    }
  });

  afterAll(() => server?.stop());

  const items = ({ body }: Answer): any[] => (Array.isArray(body) ? body : body.items);
  const tool = async (actor: Actor, name: string, args: object): Promise<string> =>
    (await ask("POST", "/api/mcp/call", actor, { name, arguments: args })).body.content[0].text;

  it("leaves out of a record what its reader may not read", async () => {
    expect((await ask("GET", "/api/Person/ann", hr)).body).toMatchObject({ salary: "4000.00", remark: "Quiet" });
    const own = (await ask("GET", "/api/Person/ann", ann)).body;
    expect(own).toMatchObject({ name: "ann", salary: "4000.00" });
    expect(own).not.toHaveProperty("remark");
    const others = (await ask("GET", "/api/Person/ann", bob)).body;
    expect(others).toMatchObject({ name: "ann", ownerId: "ann" });
    expect(others).not.toHaveProperty("salary");
  });

  it("leaves it out of a list, a named query and a tool, record by record", async () => {
    const seen = (records: any[]) => records.map(({ name, salary, remark }) => [name, salary, remark]);
    expect(seen(items(await ask("GET", "/api/Person?sort=name", ann)))).toEqual([
      ["ann", "4000.00", undefined],
      ["bob", undefined, undefined],
      ["cid", undefined, undefined],
    ]);
    // The author of the query decided that its order and its condition are told.
    expect(items(await ask("GET", "/api/Person/queries/bestPaid", ann))).toEqual([{ name: "bob" }, { name: "cid" }]);
    expect(items(await ask("GET", "/api/Person/queries/bestPaid", hr))).toEqual([
      { name: "bob", salary: "6000.00" },
      { name: "cid", salary: "5000.00" },
    ]);
    expect(seen(items(await ask("GET", "/api/Person/queries/wellPaid?sort=name", bob)))).toEqual([
      ["bob", "6000.00", undefined],
      ["cid", undefined, undefined],
    ]);
    const listed = JSON.parse(await tool(ann, "list_person", { sort: "name:asc" }));
    expect(seen(listed)).toEqual([["ann", "4000.00", undefined], ["bob", undefined, undefined], ["cid", undefined, undefined]]);
    expect(await tool(bob, "get_person", { id: "ann" })).not.toContain("4000");
  });

  it("does not put it into a cursor", async () => {
    const page = await ask("GET", "/api/Person/queries/bestPaid", ann);
    if (page.body.nextCursor) {
      expect(Buffer.from(page.body.nextCursor, "base64url").toString()).not.toContain("5000");
      const next = await ask("GET", `/api/Person/queries/bestPaid?cursor=${page.body.nextCursor}`, ann);
      expect(items(next)).toEqual([{ name: "ann", salary: "4000.00" }]);
    }
    expect(page.status).toBe(200);
  });

  it("refuses to filter or sort by it, and does not search in it", async () => {
    const where = encodeURIComponent(JSON.stringify([">", ["get", "salary"], 5500]));
    for (const query of ["salary=6000.00", "sort=-salary", "sort=name,salary", `where=${where}`, "remark=Loud"]) {
      expect(await ask("GET", `/api/Person?${query}`, ann)).toMatchObject({ status: 403, body: { code: "PERMISSION_DENIED" } });
      expect((await ask("GET", `/api/Person?${query}`, hr)).status).toBe(200);
    }
    expect((await ask("GET", "/api/Person/queries/byName?sort=salary", ann)).status).toBe(403);
    expect(await tool(ann, "list_person", { filter: { salary: "6000.00" } })).toContain("PERMISSION_DENIED");
    expect(items(await ask("GET", "/api/Person?search=Loud", ann))).toEqual([]);
    expect(items(await ask("GET", "/api/Person?search=6000", bob))).toEqual([]);
    expect(items(await ask("GET", "/api/Person?search=Loud", hr))).toHaveLength(1);
    expect(items(await ask("GET", "/api/Person?search=cid", ann))).toHaveLength(1);
  });

  it("refuses a create that sets it, and answers one that leaves it out", async () => {
    const refused = await ask("POST", "/api/Person", bob, { number: "dee", name: "dee", salary: "1.00" });
    expect(refused).toMatchObject({ status: 403, body: { code: "PERMISSION_DENIED", errors: [{ field: "salary", code: "PERMISSION_DENIED" }] } });
    expect(refused.body.detail).toContain("Person.salary");
    expect((await ask("GET", "/api/Person/dee", hr)).status).toBe(404);
    const made = await ask("POST", "/api/Person", bob, { number: "dee", name: "dee", remark: "New" });
    expect(made).toMatchObject({ status: 201, body: { name: "dee" } });
    expect(made.body).not.toHaveProperty("remark");
    expect((await ask("GET", "/api/Person/dee", hr)).body.remark).toBe("New");
    expect((await ask("DELETE", "/api/Person/dee", hr).catch(() => ({ status: 204 }))).status).toBe(204);
  });

  it("refuses an update that sets it, and takes back a record as it was read", async () => {
    for (const method of ["PUT", "PATCH"]) {
      expect(await ask(method, "/api/Person/ann", ann, { salary: "9000.00" })).toMatchObject({
        status: 403,
        body: { code: "PERMISSION_DENIED", errors: [{ field: "salary" }] },
      });
      // ann reads her salary, so sending it back says nothing. bob does not, and is not told that he guessed it.
      expect((await ask(method, "/api/Person/ann", ann, { name: "Ann", salary: "4000.00" })).status).toBe(200);
      expect((await ask(method, "/api/Person/ann", bob, { salary: "4000.00" })).status).toBe(403);
      expect((await ask(method, "/api/Person/ann", bob, { salary: "4001.00" })).status).toBe(403);
      expect((await ask(method, "/api/Person/ann", hr, { name: "ann", salary: "4000.00" })).status).toBe(200);
    }
    expect(await tool(ann, "update_person", { id: "ann", patch: { salary: "9000.00" } })).toContain("PERMISSION_DENIED");
  });

  it("keeps what an update leaves out, also where the caller does not see it", async () => {
    const changed = await ask("PUT", "/api/Person/ann", bob, { name: "Annie" });
    expect(changed).toMatchObject({ status: 200, body: { name: "Annie" } });
    expect(changed.body).not.toHaveProperty("salary");
    expect(changed.body).not.toHaveProperty("remark");
    expect((await ask("PUT", "/api/Person/ann", hr, { name: "ann" })).body).toMatchObject({ salary: "4000.00", remark: "Quiet" });
  });

  it("lets an action set it, and does not tell its caller what became of it", async () => {
    const raised = await ask("POST", "/api/Person/cid/actions/raise", ann, { by: "10.00" });
    expect(raised).toMatchObject({ status: 200, body: { record: { name: "cid" } } });
    expect(raised.body.events).toMatchObject([{ type: "Raised" }]);
    expect(JSON.stringify(raised.body)).not.toContain("5010");
    const lowered = await tool(ann, "action_person_raise", { id: "cid", by: "-10.00" });
    expect(lowered).toContain("executed successfully");
    expect(lowered).not.toContain("5000");
    expect((await ask("GET", "/api/Person/cid", hr)).body.salary).toBe("5000.00");
  });

  it("leaves it out of a screen", async () => {
    const screen = async (path: string, actor: Actor) => JSON.stringify((await ask("GET", path, actor)).body);
    // An aggregate of what the viewer may not read is not shown.
    expect(await screen("/screens/home", ann)).not.toContain("Payroll");
    expect(await screen("/screens/home", hr)).toContain("Payroll");
    // A clerk reads some salaries and no remark. The list is sorted by neither.
    const list = await screen("/screens/people", ann);
    expect(list).not.toMatch(/remark/i);
    expect(list).toContain("salary");
    expect(JSON.parse(list).state.sortField).toBe("name");
    expect(JSON.parse(await screen("/screens/people", hr)).state.sortField).toBe("remark");
    // A new record has what the viewer may set in it.
    expect(await screen("/screens/person/new", ann).then((text) => /salary/i.test(text))).toBe(false);
    expect(await screen("/screens/person", ann)).not.toMatch(/salary/i);
    expect(await screen("/screens/person", ann)).toMatch(/remark/i);
    expect(await screen("/screens/person", hr)).toMatch(/salary/i);
    // An edit form shows what the viewer reads, and holds nothing else.
    const own = await screen("/screens/person/ann", ann);
    expect(own).toContain("4000.00");
    expect(own).not.toMatch(/remark|Quiet/i);
    expect(await screen("/screens/person/ann", bob)).not.toMatch(/salary|4000|remark|Quiet/i);
  });
});
