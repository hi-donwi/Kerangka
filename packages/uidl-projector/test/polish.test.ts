import { describe, expect, it } from "vitest";
import { compile } from "@kerangka/compiler";
import { RecipeProjector, type Screen, type Viewer } from "../src/index.js";
import { humanize } from "../src/labels.js";

type Node = { id: string; type: string; props?: Record<string, unknown>; children?: Node[] };

const all = (node: Node): Node[] => [node, ...(node.children ?? []).flatMap(all)];
const nodes = (screen: Screen) => all(screen.root as unknown as Node);
const table = (screen: Screen) => nodes(screen).find((node) => node.type === "DataTable")!.props!;
const columns = (screen: Screen) => table(screen).columns as Array<{ key: string; format: string }>;

const kir = compile(
  JSON.stringify({
    kerangka: "0.1",
    app: "polish",
    entities: {
      PurchaseOrder: {
        fields: {
          notes: "text",
          status: "enum(draft, sent, void) = draft",
          total: "decimal(12,2)",
          weight: "decimal(12,4)",
          contactEmail: "email",
          name: "string!",
        },
        workflow: {
          field: "status",
          transitions: { void: { from: ["draft", "sent"], to: "void" }, send: { from: "draft", to: "sent" } },
        },
      },
    },
    views: {
      order: { form: "PurchaseOrder", actions: ["send", "void"] },
      orders: { list: "PurchaseOrder", filters: ["status", "name"] },
    },
  }),
);
const projector = new RecipeProjector(kir);

describe("labels", () => {
  it("are sentence case and keep acronyms", () => {
    expect(humanize("unitPrice")).toBe("Unit price");
    expect(humanize("PurchaseOrder")).toBe("Purchase order");
    expect(humanize("totalVAT")).toBe("Total VAT");
    expect(humanize("my-tasks")).toBe("My tasks");
  });
});

describe("a scaffolded list", () => {
  const list = new RecipeProjector({ ...kir, views: {} }).list("purchaseorder-list");

  it("puts the naming field first and the status last, without long text", () => {
    expect(columns(list).map((column) => column.key)).toEqual(["name", "total", "weight", "contactEmail", "status"]);
  });

  it("groups two-place decimals, keeps other precision, and prints the status as a badge", () => {
    expect(columns(list).map((column) => column.format)).toEqual(["text", "currency", "number", "text", "status"]);
  });

  it("names one record on the create button, says what to do when empty, and counts no rows", () => {
    const create = nodes(list).find((node) => node.id === "create-new-btn");
    expect(create?.props?.label).toBe("+ New purchase order");
    expect(table(list).showIndex).toBe(false);
    expect(table(list).emptyMessage).toContain("Nothing to show.");
  });

  it("words the create button in Indonesian", () => {
    const create = nodes(new RecipeProjector(kir, { lang: "id" }).list("orders")).find((node) => node.id === "create-new-btn");
    expect(create?.props?.label).toBe("+ Buat purchase order");
  });
});

describe("a declared filter", () => {
  const filtered = (withheld: Partial<Viewer> = {}) => {
    const { rows } = projector.list("orders", { roles: [], ...withheld }).dataSources as Record<string, { $query: { filters?: unknown[] } }>;
    return rows!.$query.filters;
  };

  it("offers the values of an enum and asks for nothing until one is chosen", () => {
    expect(filtered()).toEqual([{ field: "status", op: "eq", value: { $bind: "state.filter_status" }, omitWhenEmpty: true }]);
  });

  it("is left out for a viewer who may not read the field of every record", () => {
    expect(filtered({ hidden: ["status"] })).toBeUndefined();
    expect(filtered({ unsorted: ["status"] })).toBeUndefined();
  });
});

describe("a generated form", () => {
  const form = projector.form("order", { id: "PO-1", data: { status: "draft", name: "Synthetic" } });
  const bound = (path: string) => nodes(form).find((node) => (node.props?.value as { $bind?: string } | undefined)?.$bind === path);

  it("shows the workflow state without letting it change", () => {
    expect(bound("state.status")?.props?.disabled).toBe(true);
  });

  it("asks for an email address as one", () => {
    expect(bound("state.contactEmail")?.props?.valueType).toBe("email");
  });

  it("orders the transitions as the view lists its actions", () => {
    const ids = nodes(form).map((node) => node.id).filter((id) => id.startsWith("transition-"));
    expect(ids).toEqual(["transition-send", "transition-void"]);
  });

  it("asks before a step that no other step can undo, and only then", () => {
    const confirmed = (id: string) => nodes(form).find((node) => node.id === `transition-${id}`)?.props?.confirm;
    expect(confirmed("send")).toBeUndefined();
    expect(confirmed("void")).toEqual({ title: "Void", content: 'This cannot be undone. The final status is "Void".' });
  });
});
