import { describe, expect, it } from "vitest";
import { compile } from "@kerangka/compiler";
import { DocumentSchema, validateUidlSemantic } from "uidl-runtime";
import { RecipeProjector, type Screen } from "../src/index.js";

type Node = { id: string; type: string; props?: Record<string, unknown>; children?: Node[] };

const all = (node: Node): Node[] => [node, ...(node.children ?? []).flatMap(all)];
const nodes = (screen: Screen) => all(screen.root as unknown as Node);
const find = (screen: Screen, id: string) => nodes(screen).find((node) => node.id === id);
const props = (screen: Screen, id: string) => find(screen, id)?.props;

const kir = compile(
  JSON.stringify({
    kerangka: "0.1",
    app: "defaults",
    multitenancy: { strategy: "discriminator", field: "tenantId" },
    entities: {
      Pelanggan: { fields: { tenantId: "string!", nama: "string!", aktif: "boolean = true", jarak: "decimal" } },
      Line: { embedded: true, fields: { qty: "int!" } },
      WorkOrder: {
        fields: {
          tenantId: "string!",
          summary: "string!",
          customer: "ref(Pelanggan)!",
          total: { type: "decimal(12,2)", compute: "sum(lines, qty)" },
          lines: "list(Line)",
          priority: "enum(low, high) = low",
          status: "enum(draft, done, cancelled) = draft",
          note: { type: "string", description: "Shown to the technician." },
        },
        workflow: {
          field: "status",
          transitions: { finish: { from: "draft", to: "done" }, cancel: { from: "draft", to: "cancelled" } },
        },
      },
    },
  }),
);

const id = new RecipeProjector(kir, { lang: "id" });
const en = new RecipeProjector(kir);
const stored = { id: "W-1", data: { tenantId: "t-1", summary: "Pump", status: "draft" } };

describe("a scaffolded list", () => {
  it("is titled by its entity, not by the id of its view", () => {
    expect(en.list("workorder-list").name).toBe("Work order");
  });

  it("offers the status first, then the other choice fields, as filters", () => {
    const { rows } = en.list("workorder-list").dataSources as Record<string, { $query: { filters: Array<{ field: string }> } }>;
    expect(rows!.$query.filters.map((filter) => filter.field)).toEqual(["status", "priority"]);
  });

  it("offers no filter on a field the viewer may not read of every record", () => {
    const list = en.list("workorder-list", { roles: [], hidden: ["priority"], unsorted: ["status"] });
    expect(JSON.stringify(list.dataSources)).not.toContain("filter_");
  });

  it("prints a boolean in words of the screen's language", () => {
    const columns = props(id.list("pelanggan-list"), "list-Pelanggan-table")?.columns as Array<{ key: string; valueLabels?: unknown }>;
    expect(columns.find((column) => column.key === "aktif")?.valueLabels).toEqual({ true: "Ya", false: "Tidak" });
  });
});

describe("a decimal that is no amount", () => {
  it("is grouped in lists and dashboard sums, keeping its digits", () => {
    const columns = props(id.list("pelanggan-list"), "list-Pelanggan-table")?.columns as Array<{ key: string; format?: string }>;
    expect(columns.find((column) => column.key === "jarak")?.format).toBe("decimal");
    const home = new RecipeProjector({
      ...kir,
      views: { home: { dashboard: [{ kpi: "Distance", sum: "Pelanggan.jarak" }] } },
    }).dashboard("home", [{ value: 1250.5 }]);
    expect(JSON.stringify(home)).toContain('"format":"decimal"');
  });
});

describe("the title of a form", () => {
  it("names one record in sentence case when it is created", () => {
    expect(props(en.form("workorder-form"), "form-header-title")?.value).toBe("New work order");
    expect(id.form("workorder-form").name).toBe("Buat work order");
  });

  it("never names a record by the tenant scope or by a hidden field", () => {
    expect(en.form("workorder-form", stored).name).toBe("Work order: Pump");
    const unnamed = en.form("workorder-form", stored, { roles: [], hidden: ["summary"] });
    expect(JSON.stringify([unnamed.name, props(unnamed, "form-header-title")?.value])).not.toMatch(/t-1|Pump/);
  });

  it("names a referenced record by an Indonesian naming field when nothing else names it", () => {
    expect(en.view("workorder-list")).toMatchObject({ references: [{ field: "customer", fields: ["nama"] }] });
  });
});

describe("a destructive step", () => {
  const edit = en.form("workorder-form", stored);

  it("is drawn as one, keeps its place, and does not read like the form's cancel button", () => {
    expect(props(edit, "transition-cancel")).toMatchObject({ label: "Cancel work order", variant: "danger" });
    const ids = nodes(edit).map((node) => node.id).filter((node) => node.startsWith("transition-"));
    expect(ids).toEqual(["transition-finish", "transition-cancel"]);
  });
});

describe("a field", () => {
  const create = en.form("workorder-form");

  it("shows the model's description as help, and asks for a reference in sentence case", () => {
    expect(JSON.stringify(find(create, "row-note"))).toContain("Shown to the technician.");
    expect(JSON.stringify(find(create, "row-customer"))).toContain("Select customer");
  });

  it("puts a computed total after the rows it adds up when the model declares no sections", () => {
    const sectioned = new RecipeProjector({ ...kir, views: { job: { form: "WorkOrder" } } }).form("job");
    const order = nodes(sectioned).map((node) => node.id);
    expect(order.indexOf("row-total")).toBeGreaterThan(order.indexOf("rows-lines"));
  });
});

describe("every screen with these defaults", () => {
  it("is a valid UIDL document", () => {
    const screens = [id.list("workorder-list"), id.list("pelanggan-list"), en.form("workorder-form"), en.form("workorder-form", stored)];
    for (const screen of screens) {
      expect(DocumentSchema.safeParse(screen).success, screen.id).toBe(true);
      expect(validateUidlSemantic(screen as never).valid, screen.id).toBe(true);
    }
  });
});
