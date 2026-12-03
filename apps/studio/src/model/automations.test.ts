import { describe, expect, it } from "vitest";
import type { AutomationInfo, AutomationOperation } from "../../../../packages/studio-server/src/contracts.js";
import { automationNode, buildAutomationGraph, listensTo, timerText } from "./automations";

const operation = (id: string, extra: Partial<AutomationOperation> = {}): AutomationOperation => {
  const [entity, name] = id.split(".") as [string, string];
  return { id, entity, operation: name, kind: "transition", pointer: `/entities/${entity}`, emits: [], calls: [], ...extra };
};

const info: AutomationInfo = {
  events: [
    { name: "RequestSubmitted", pointer: "/events/RequestSubmitted", fields: ["request"] },
    { name: "RequestApproved", pointer: "/events/RequestApproved", fields: ["request"] },
  ],
  operations: [
    operation("Request.submit", { emits: ["RequestSubmitted"] }),
    operation("Request.approve", { emits: ["RequestApproved"], calls: ["notifyRequester"] }),
    operation("Request.expire", { timer: { from: ["submitted"], after: "P7D" } }),
    operation("Reminder.create", { kind: "action" }),
  ],
  policies: [{ name: "remindManager", pointer: "/policies/remindManager", on: "RequestSubmitted", run: "Reminder.create", with: ["request"] }],
  schedules: [{ name: "weeklyDigest", pointer: "/schedules/weeklyDigest", cron: "0 8 * * 1", run: "Reminder.create" }],
  connectors: [{ name: "notifyRequester", pointer: "/extensions/notifyRequester", mode: "after-commit", input: ["request"] }],
};

const node = (graph: ReturnType<typeof buildAutomationGraph>, id: string) => graph.nodes.find((item) => item.id === id)!;

describe("automation graph", () => {
  it("links triggers to the operations they run, and operations to their events, policies, and connectors", () => {
    const graph = buildAutomationGraph(info);
    expect(graph.links.map((link) => `${link.from} ${link.kind} ${link.to}`).sort()).toEqual(
      [
        "operation:Request.approve calls connector:notifyRequester",
        "operation:Request.approve emits event:RequestApproved",
        "operation:Request.submit emits event:RequestSubmitted",
        "event:RequestSubmitted reacts policy:remindManager",
        "policy:remindManager runs operation:Reminder.create",
        "schedule:weeklyDigest runs operation:Reminder.create",
        "timer:Request.expire fires operation:Request.expire",
      ].sort(),
    );
    expect(node(graph, automationNode("timer", "Request.expire")).detail).toBe("after P7D in submitted");
    expect(graph.warnings).toBe(0);
  });

  it("puts each card to the right of everything that leads to it", () => {
    const graph = buildAutomationGraph(info);
    const layer = (id: string) => node(graph, id).layer;
    expect(layer("operation:Request.submit")).toBe(0);
    expect(layer("event:RequestSubmitted")).toBe(1);
    expect(layer("policy:remindManager")).toBe(2);
    expect(layer("operation:Reminder.create")).toBe(3);
    // A starting card sits beside the operation it runs, not at the far left.
    expect(layer("schedule:weeklyDigest")).toBe(2);
    expect(layer("timer:Request.expire")).toBe(0);
    expect(layer("operation:Request.expire")).toBe(1);
    // Rows are unique within a column.
    const slots = graph.nodes.map((item) => `${item.layer}:${item.row}`);
    expect(new Set(slots).size).toBe(slots.length);
  });

  it("says what is missing or unused, and keeps a loop from stretching the canvas", () => {
    const graph = buildAutomationGraph({
      events: [{ name: "Pinged", pointer: "/events/Pinged", fields: [] }],
      operations: [
        operation("Echo.ping", { emits: ["Pinged", "Ghost"], calls: ["undeclared"] }),
        operation("Task.archive", { kind: "missing", pointer: "" }),
      ],
      policies: [
        { name: "again", pointer: "/policies/again", on: "Pinged", run: "Echo.ping", with: [] },
        { name: "lost", pointer: "/policies/lost", on: "orders.Placed", run: "Task.archive", with: [] },
      ],
      schedules: [],
      connectors: [{ name: "unused", pointer: "/extensions/unused", input: [] }],
    });
    const notes = (id: string) => node(graph, id).notes.map((note) => `${note.tone}: ${note.text}`);
    expect(notes("policy:lost")).toEqual(["warn: Listens for orders.Placed, which no event of this model declares or emits."]);
    expect(notes("operation:Task.archive")).toEqual(["warn: Task.archive is not an operation of this model, so nothing runs."]);
    expect(notes("event:Ghost")).toContain("info: Emitted here but not declared under events, so its payload has no declared shape.");
    expect(notes("connector:undeclared")).toEqual(["warn: Called here but not declared under extensions."]);
    expect(notes("connector:unused")).toEqual(["info: No operation calls it."]);
    expect(graph.warnings).toBe(3);
    // Echo.ping -> Pinged -> again -> Echo.ping is a loop; every layer stays small.
    expect(Math.max(...graph.nodes.map((item) => item.layer))).toBeLessThanOrEqual(3);
  });

  it("matches events as the engine does", () => {
    expect(listensTo("*", "Anything")).toBe(true);
    expect(listensTo("Request*", "RequestSubmitted")).toBe(true);
    expect(listensTo("Request*", "OrderPlaced")).toBe(false);
    expect(listensTo("orders.OrderPlaced", "OrderPlaced")).toBe(true);
    expect(listensTo("OrderPlaced", "OrderShipped")).toBe(false);
    expect(timerText({ from: [], at: "remindAt" })).toBe("at remindAt");
  });

  it("is empty without an inspection", () => {
    expect(buildAutomationGraph(undefined)).toEqual({ nodes: [], links: [], warnings: 0 });
  });
});
