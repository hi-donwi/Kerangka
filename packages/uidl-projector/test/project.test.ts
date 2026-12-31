import { describe, expect, it } from "vitest";
import * as fs from "node:fs";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { DocumentSchema } from "uidl-runtime";
import { compile } from "@kerangka/compiler";
import { RecipeProjector, ScreenNotFoundError, fieldMeta, type Screen } from "../src/index.js";

const here = path.dirname(fileURLToPath(import.meta.url));
const invoicing = compile(fs.readFileSync(path.resolve(here, "../../../examples/invoicing.kerangka.json"), "utf8"));

type Node = { id: string; type: string; props?: Record<string, unknown>; events?: Record<string, unknown[]>; children?: Node[]; visibility?: unknown };

function find(node: Node, predicate: (n: Node) => boolean): Node | undefined {
  if (predicate(node)) return node;
  for (const child of node.children ?? []) {
    const hit = find(child, predicate);
    if (hit) return hit;
  }
  return undefined;
}

const root = (screen: Screen) => screen.root as unknown as Node;
const json = (value: unknown) => JSON.stringify(value);

describe("RecipeProjector.views", () => {
  it("lists declared views in order, dashboards included, then scaffolds", () => {
    expect(new RecipeProjector(invoicing).views()).toEqual([
      { id: "home", kind: "dashboard", route: "/" },
      { id: "invoices", kind: "list", entity: "Invoice", route: "/invoices", references: [{ field: "customer", entity: "Customer", fields: ["name"] }] },
      { id: "invoice", kind: "form", entity: "Invoice", route: "/invoice/:id", sections: [["number","customer","issuedOn","dueDate"],["lines"],["total","status"]] },
      { id: "customer-list", kind: "list", entity: "Customer", route: "/customer-list" },
      { id: "customer-form", kind: "form", entity: "Customer", route: "/customer-form/:id" },
    ]);
  });
});

describe("RecipeProjector.list", () => {
  const screen = new RecipeProjector(invoicing).list("invoices");

  const columnsOf = (s: Screen) => find(root(s), (n) => n.type === "DataTable")?.props?.columns as Array<{ key: string; label: string; format: string }>;

  it("reads the entity through a $query and keeps the declared columns", () => {
    expect(screen.id).toBe("invoices");
    expect(screen.route).toBe("/invoices");
    expect(json(screen.dataSources)).toContain('"collection":"Invoice"');
    expect(columnsOf(screen).map((c) => c.key)).toEqual(["number", "customer.name", "dueDate", "total", "status"]);
  });

  it("reads a field of a reference from the key the bridge fills, and sorts by a stored column", () => {
    expect(columnsOf(screen)[1]).toMatchObject({ key: "customer.name", label: "Customer", format: "text" });
    expect(json(screen.dataSources)).toContain('"sort":[{"field":{"$bind":"state.sortField"}');
    expect((screen as unknown as { state: Record<string, unknown> }).state.sortField).toBe("number");
  });

  describe("reference columns", () => {
    const kir = compile(JSON.stringify({
      kerangka: "0.1", app: "reference-columns",
      entities: {
        Author: { fields: { name: "string!", born: "date", country: "string" } },
        Tag: { fields: { weight: "int" } },
        Note: { fields: { author: "ref(Author)", tag: "ref(Tag)", text: "string" } },
      },
      views: {
        notes: { list: "Note", columns: ["author", "tag", "text", "author.born", "author.country", "tag.weight", "text.length", "author.name.first"] },
      },
    }));
    const projector = new RecipeProjector(kir);
    const screen = projector.list("notes");

    it("shows a plain reference by its target's naming field, labelled by the reference", () => {
      expect(columnsOf(screen)[0]).toMatchObject({ key: "author.name", label: "Author" });
    });

    it("shows a plain reference by id when its target names nothing", () => {
      expect(columnsOf(screen)[1]).toMatchObject({ key: "tag", label: "Tag" });
    });

    it("prints a target field as its own type does, and leaves out what is not a reference's field", () => {
      expect(columnsOf(screen).map((c) => `${c.key}:${c.format}`)).toEqual([
        "author.name:text", "tag:text", "text:text", "author.born:date", "author.country:text", "tag.weight:integer",
      ]);
    });

    it("names the references once, with the target fields the columns read", () => {
      expect(projector.view("notes")).toMatchObject({
        references: [
          { field: "author", entity: "Author", fields: ["name", "born", "country"] },
          { field: "tag", entity: "Tag", fields: ["weight"] },
        ],
      });
    });

    it("sorts by the first stored column when a reference comes first", () => {
      expect((screen as unknown as { state: Record<string, unknown> }).state.sortField).toBe("tag");
    });

    it("gives a scaffolded list the same columns, five at most", () => {
      const scaffolded = new RecipeProjector(compile(JSON.stringify({
        kerangka: "0.1", app: "scaffolded-columns",
        entities: {
          Author: { fields: { name: "string!" } },
          Note: { fields: { author: "ref(Author)", a: "string", b: "string", c: "string", d: "string", e: "string" } },
        },
      })));
      expect(columnsOf(scaffolded.list("note-list")).map((c) => c.key)).toEqual(["author.name", "a", "b", "c", "d"]);
      expect(scaffolded.view("note-list")).toMatchObject({ references: [{ field: "author", entity: "Author", fields: ["name"] }] });
    });
  });

  it("opens a row at the route the bridge decorated it with, and creates through the form view", () => {
    expect(json(screen)).toContain('{"navigate":{"route":{"$bind":"event.route"}}}');
    expect(json(screen)).toContain('{"navigate":{"route":"/invoice/new"}}');
  });

  it("sits in the shell the model's navigation describes, with its own item marked", () => {
    const nav = find(root(screen), (n) => n.id.endsWith("-nav-invoices"));
    expect(nav?.props).toMatchObject({ variant: "primary", "aria-current": "page" });
    expect(find(root(screen), (n) => n.id.endsWith("-nav-home"))?.events?.onClick).toEqual([{ navigate: { route: "/" } }]);
  });

  it("exposes the model's pinned presentation preset without copying theme values", () => {
    const kir = compile(JSON.stringify({
      kerangka: "0.1",
      app: "projector-preset-reference",
      entities: { Workspace: { fields: { name: "string" } } },
      views: {
        workspace: {
          list: "Workspace",
          presentation: { preset: "dense-business", version: "0.1.0" },
        },
      },
    }));
    const projector = new RecipeProjector(kir);
    expect(projector.views()).toEqual(expect.arrayContaining([
      expect.objectContaining({ id: "workspace", presentationPreset: { id: "dense-business", version: "0.1.0" } }),
    ]));
    const screen = projector.list("workspace");
    expect(screen.presentationPreset).toEqual({ id: "dense-business", version: "0.1.0" });
    expect(json(screen)).not.toContain("surface-container");
  });
});

describe("RecipeProjector.form", () => {
  it("preserves meaningful section titles in per-request recipes", () => {
    const kir = compile(JSON.stringify({
      kerangka: "0.1", app: "named-sections",
      entities: { Record: { fields: { name: "string", status: "string" } } },
      views: { record: { form: "Record", sections: [["name"], ["status"]], sectionTitles: ["Identity", "Lifecycle"] } },
    }));
    const screen = new RecipeProjector(kir).form("record");
    expect(find(root(screen), node => node.props?.value === "Identity")).toBeDefined();
    expect(find(root(screen), node => node.props?.value === "Lifecycle")).toBeDefined();
  });

  it("shows the defaults the host evaluated on a create form, and only for expression defaults", () => {
    const state = (screen: Screen) => (screen as unknown as { state: Record<string, unknown> }).state;
    const created = new RecipeProjector(invoicing).form("invoice", undefined, undefined, { issuedOn: "2026-12-06", status: "sent" });
    // `today()` is the host's to evaluate; `draft` is a literal the model declares.
    expect(state(created).issuedOn).toBe("2026-12-06");
    expect(state(created).status).toBe("draft");
    expect(state(new RecipeProjector(invoicing).form("invoice")).issuedOn).toBe("");
  });

  it("shows the record, not the defaults, on an edit form", () => {
    const edited = new RecipeProjector(invoicing).form("invoice", { id: "INV-1", data: { id: "INV-1", issuedOn: "2025-01-01" } }, undefined, { issuedOn: "2026-12-06" });
    expect((edited as unknown as { state: Record<string, unknown> }).state.issuedOn).toBe("2025-01-01");
  });

  describe("system fields", () => {
    const entities = { Expense: { traits: ["std:auditable"], fields: { description: "string!", amount: "int" } } };
    const audited = compile(JSON.stringify({ kerangka: "0.1", app: "audited", entities }));
    const named = compile(JSON.stringify({
      kerangka: "0.1", app: "audited-named", entities,
      views: { sheet: { form: "Expense", sections: [["description", "createdAt"]] } },
    }));
    const columnKeys = (screen: Screen) =>
      (find(root(screen), (n) => n.type === "DataTable")?.props?.columns as Array<{ key: string }>).map((column) => column.key);
    const inputKeys = (screen: Screen) => Object.keys((screen as unknown as { state: Record<string, unknown> }).state).filter((key) => !key.startsWith("_"));

    it("leaves the audit fields out of a scaffolded form, since the server keeps them", () => {
      const keys = inputKeys(new RecipeProjector(audited).form("expense-form"));
      expect(keys).toEqual(expect.arrayContaining(["description", "amount"]));
      expect(keys.filter((key) => /^(created|updated)(At|By)$/.test(key))).toEqual([]);
    });

    it("shows one a model names, but read-only", () => {
      const screen = new RecipeProjector(named).form("sheet");
      const created = find(root(screen), (node) => json(node.props?.value) === json({ $bind: "state.createdAt" }));
      expect(created?.props?.disabled ?? created?.props?.readOnly).toBeTruthy();
      expect(find(root(screen), (node) => json(node.props?.value) === json({ $bind: "state.updatedAt" }))).toBeUndefined();
    });

    it("keeps the audit fields out of a scaffolded list's default columns", () => {
      expect(columnKeys(new RecipeProjector(audited).list("expense-list"))).toEqual(["description", "amount"]);
    });
  });

  describe("the title of an edit form", () => {
    const titleOf = (screen: Screen) => find(root(screen), (node) => node.id === "form-header-title")?.props?.value;

    it("names the record by its naming field, not its id", () => {
      const screen = new RecipeProjector(invoicing).form("customer-form", { id: "cust_17", data: { id: "cust_17", name: "Globex" } });
      expect(titleOf(screen)).toBe("Customer: Globex");
      expect(json(screen)).not.toContain("cust_17)");
    });

    it("falls back to the first required text field, cut short when long", () => {
      const kir = compile(JSON.stringify({
        kerangka: "0.1", app: "unnamed",
        entities: { Expense: { traits: ["std:auditable"], fields: { description: "string!", amount: "int" } } },
      }));
      const edit = (description: string) => titleOf(new RecipeProjector(kir).form("expense-form", { id: "e-1", data: { id: "e-1", description } }));
      expect(edit("Taxi")).toBe("Expense: Taxi");
      expect(edit("x".repeat(80))).toBe(`Expense: ${"x".repeat(59)}\u2026`);
    });

    it("keeps the recipe's own title when the record has no name to give", () => {
      const screen = new RecipeProjector(invoicing).form("customer-form", { id: "cust_17", data: { id: "cust_17", name: "  " } });
      expect(titleOf(screen)).toContain("cust_17");
    });

    it("leaves a create form's title alone", () => {
      expect(titleOf(new RecipeProjector(invoicing).form("customer-form"))).not.toContain(":");
    });
  });

  describe("embedded rows", () => {
    const rowsOf = (screen: Screen) => find(root(screen), (node) => node.type === "custom");
    const order = (screen: Screen) => {
      const ids: string[] = [];
      const visit = (node: Node) => {
        if (node.id.startsWith("row-") || node.type === "custom" || node.id === "form-actions") ids.push(node.id);
        node.children?.forEach(visit);
      };
      visit(root(screen));
      return ids.filter((id) => !/-(label|control)$/.test(id));
    };
    const lines = (screen: Screen) => (screen as unknown as { state: Record<string, unknown> }).state.lines;
    const saved = (screen: Screen) => {
      const save = find(root(screen), (node) => node.id === "save-btn");
      return (save?.events?.onClick?.[0] as { mutate: { payload: Record<string, unknown> } }).mutate.payload;
    };

    it("asks the host for an editor of the lines, with the columns the line declares", () => {
      const node = rowsOf(new RecipeProjector(invoicing).form("invoice"));
      expect(node?.props).toMatchObject({
        component: "EmbeddedRows",
        field: "lines",
        label: "Lines",
        addLabel: "Add line",
        value: { $bind: "state.lines" },
        columns: [
          { key: "description", label: "Description", kind: "text", required: true },
          { key: "qty", label: "Qty", kind: "number", required: true, min: 1 },
          { key: "unitPrice", label: "Unit price", kind: "decimal", required: true, min: 0 },
        ],
      });
    });

    it("puts it where the model's sections do: after the last field before it", () => {
      expect(order(new RecipeProjector(invoicing).form("invoice"))).toEqual([
        "row-number", "row-customer", "row-issuedOn", "row-dueDate", "rows-lines", "row-total", "row-status", "form-actions",
      ]);
    });

    it("starts a create form with no rows, and an edit form with the record's", () => {
      expect(lines(new RecipeProjector(invoicing).form("invoice"))).toEqual([]);
      const held = [{ description: "Widget", qty: 2, unitPrice: "5.00" }];
      const edited = new RecipeProjector(invoicing).form("invoice", { id: "INV-1", data: { id: "INV-1", lines: held } });
      expect(lines(edited)).toEqual(held);
      expect(lines(edited)).not.toBe(held);
    });

    it("sends the rows when the form creates or updates", () => {
      const sent = { lines: { $expr: { path: "state.lines" } } };
      expect(saved(new RecipeProjector(invoicing).form("invoice"))).toMatchObject(sent);
      expect(saved(new RecipeProjector(invoicing).form("invoice", { id: "INV-1", data: { id: "INV-1" } }))).toMatchObject(sent);
    });

    it("does not edit a list of plain values, a computed list, or one the sections leave out", () => {
      const kir = compile(JSON.stringify({
        kerangka: "0.1", app: "no-rows",
        entities: {
          Order: { fields: { code: "string!", tags: "list<string>", lines: "list(Row)", total: "int" } },
          Row: { embedded: true, fields: { sku: "string!" } },
        },
        views: { "order-form": { form: "Order", sections: [["code", "tags"]] } },
      }));
      const screen = new RecipeProjector(kir).form("order-form");
      expect(rowsOf(screen)).toBeUndefined();
      expect(saved(screen)).not.toHaveProperty("lines");
      expect((screen as unknown as { state: Record<string, unknown> }).state).not.toHaveProperty("lines");
    });

    it("appends the editor before the buttons when the model declares no sections", () => {
      const kir = compile(JSON.stringify({
        kerangka: "0.1", app: "unsectioned",
        entities: {
          Order: { fields: { code: "string!", lines: "list(Row)" } },
          Row: { embedded: true, fields: { sku: "string!", kind: "enum(a, b)", urgent: "bool", due: "date" } },
        },
      }));
      const screen = new RecipeProjector(kir).form("order-form");
      expect(order(screen)).toEqual(["row-code", "rows-lines", "form-actions"]);
      expect((rowsOf(screen)?.props?.columns as Array<{ key: string; kind: string }>).map((c) => [c.key, c.kind])).toEqual([
        ["sku", "text"], ["kind", "select"], ["urgent", "boolean"], ["due", "date"],
      ]);
    });
  });

  describe("date inputs", () => {
    const kir = compile(JSON.stringify({
      kerangka: "0.1", app: "instants",
      entities: { Task: { fields: { title: "string!", dueOn: "date", doneAt: "datetime", seenAt: "instant" } } },
    }));
    const screen = new RecipeProjector(kir).form("task-form");
    const textBox = (field: string) => find(root(screen), (node) => node.type === "TextField" && json(node.props?.value) === json({ $bind: `state.${field}` }));
    const picker = (field: string) => find(root(screen), (node) => node.type === "custom" && node.props?.field === field);

    it("gives a date the browser's own picker, and no `YYYY-MM-DD` hint to type against", () => {
      expect(textBox("dueOn")?.props).toMatchObject({ type: "date" });
      expect(textBox("dueOn")?.props).not.toHaveProperty("placeholder");
      expect(picker("dueOn")).toBeUndefined();
    });

    it("wraps a datetime's text box in a DateTimeInput the host can answer, and keeps the box as its child", () => {
      for (const field of ["doneAt", "seenAt"]) {
        const node = picker(field);
        expect(node?.type).toBe("custom");
        expect(node?.props).toMatchObject({
          component: "DateTimeInput",
          field,
          value: { $bind: `state.${field}` },
          error: { $bind: `state.formErrors.${field}` },
        });
        expect(node?.children).toHaveLength(1);
        expect(node?.children?.[0]).toMatchObject({ type: "TextField", props: { placeholder: "YYYY-MM-DDTHH:MM:SSZ" } });
        expect(node?.children?.[0]?.props).not.toHaveProperty("type");
      }
    });

    it("keeps the wrapped box where the field sits, under its label", () => {
      const control = find(root(screen), (node) => node.id === "row-doneAt-control");
      expect(control?.children?.map((child) => child.type)).toEqual(["custom"]);
    });

    it("draws a screen the runtime accepts", () => {
      expect(DocumentSchema.safeParse(screen).success).toBe(true);
    });

    it("leaves a form with no date field as the recipe drew it", () => {
      expect(json(new RecipeProjector(invoicing).form("customer-form"))).not.toContain("DateTimeInput");
    });

    it("lists a datetime as a datetime column of the rows editor, not a date", () => {
      const lines = compile(JSON.stringify({
        kerangka: "0.1", app: "visits",
        entities: {
          Trip: { fields: { name: "string!", stops: "list(Stop)" } },
          Stop: { embedded: true, fields: { on: "date", arrivedAt: "datetime", leftAt: "instant" } },
        },
      }));
      const rows = find(root(new RecipeProjector(lines).form("trip-form")), (node) => node.props?.component === "EmbeddedRows");
      expect((rows?.props?.columns as Array<{ key: string; kind: string }>).map((c) => [c.key, c.kind])).toEqual([
        ["on", "date"], ["arrivedAt", "datetime"], ["leftAt", "datetime"],
      ]);
    });
  });

  it("prints no heading for sections the model leaves untitled", () => {
    expect(json(new RecipeProjector(invoicing).form("invoice"))).not.toContain("section-");
  });

  it("offers referenced records by a naming field, else a unique text field, else the id", () => {
    const kir = compile(JSON.stringify({
      kerangka: "0.1", app: "reference-labels",
      entities: {
        Book: { fields: { code: "string! unique", title: "string!" } },
        Shelf: { fields: { note: "string", code: "string! unique" } },
        Reading: { fields: { note: "string!", serial: "int unique" } },
        Pick: { fields: { book: "ref(Book)", shelf: "ref(Shelf)", reading: "ref(Reading)" } },
      },
    }));
    const screen = new RecipeProjector(kir).form("pick-form");
    const labelKey = (field: string) =>
      find(root(screen), (node) => node.type === "Select" && json(node.props?.value) === json({ $bind: `state.${field}` }))?.props?.optionLabelKey;
    expect([labelKey("book"), labelKey("shelf"), labelKey("reading")]).toEqual(["title", "code", "id"]);
  });

  const projector = new RecipeProjector(invoicing);

  it("edits the given record with its version, and offers the workflow from its state", () => {
    const screen = projector.form("invoice", { id: "INV-1", data: { number: "INV-1", status: "draft" }, version: 3 });
    expect(screen.id).toBe("invoice-INV-1");
    expect(screen.route).toBe("/invoice/INV-1");
    expect(screen.state).toMatchObject({ id: "INV-1", number: "INV-1", status: "draft", _meta: { version: 3 } });

    const send = find(root(screen), (n) => n.id === "transition-send");
    expect(send?.events?.onClick).toEqual([
      expect.objectContaining({ mutate: expect.objectContaining({ operation: "transition", collection: "Invoice", transition: "send" }) }),
    ]);
    expect(json(send?.visibility)).toContain('"draft"');
  });

  it("creates without a record: no workflow buttons, and no expression shown as a default", () => {
    const screen = projector.form("invoice");
    expect(screen.id).toBe("invoice-new");
    expect(find(root(screen), (n) => n.id.startsWith("transition-"))).toBeUndefined();
    // `issuedOn` defaults to today(), which the engine evaluates on create.
    expect(screen.state?.issuedOn).toBe("");
  });

  it("turns an action without input into a button and leaves one that needs input out", () => {
    const kir = compile({
      kerangka: "0.1",
      app: "tasks",
      entities: {
        Task: {
          fields: { title: "string!", done: "bool = false" },
          actions: {
            complete: { when: "!done", run: { done: true } },
            rename: { input: { title: "string!" }, run: { title: "input.title" } },
          },
        },
      },
    } as never);
    const screen = new RecipeProjector(kir).form("task-form", { id: "t-1", data: { title: "x", done: false } });
    expect(find(root(screen), (n) => n.id === "action-complete")?.events?.onClick).toEqual([
      expect.objectContaining({ mutate: expect.objectContaining({ transition: "complete", collection: "Task" }) }),
    ]);
    expect(find(root(screen), (n) => n.id === "action-rename")).toBeUndefined();
  });

  it("refuses a screen the model does not have, or one of the other kind", () => {
    expect(() => projector.form("nope")).toThrow(ScreenNotFoundError);
    expect(() => projector.form("invoices")).toThrow(/is a list, not a form/);
    expect(() => projector.list("invoice")).toThrow(/is a form, not a list/);
  });
});

describe("RecipeProjector.dashboard", () => {
  const projector = new RecipeProjector(invoicing);
  const texts = (screen: Screen) => {
    const out: unknown[] = [];
    const walk = (n: Node) => { if (n.type === "Text") out.push(n.props?.value); n.children?.forEach(walk); };
    walk(root(screen));
    return out;
  };

  it("names each KPI of a dashboard view, in order", () => {
    expect(projector.kpis("home")).toEqual([
      { kpi: "Outstanding", sum: "Invoice.total", where: "status == 'sent'" },
      { kpi: "Overdue", count: "Invoice", where: "status == 'sent' && dueDate < today()" },
    ]);
    expect(() => projector.kpis("invoices")).toThrow(/is a list, not a dashboard/);
  });

  it("shows the values the host computed, printed as numbers", () => {
    const screen = projector.dashboard("home", [{ value: 300.3 }, { value: 1 }]);
    expect(screen.id).toBe("home");
    expect(screen.route).toBe("/");
    const value = (label: string) => {
      const cell = find(root(screen), (n) => n.type === "Column" && (n.children ?? []).some((c) => c.props?.value === label));
      return cell?.children?.[1]?.props;
    };
    expect(value("Outstanding")).toMatchObject({ value: "300.3", format: "currency" });
    expect(value("Overdue")).toMatchObject({ value: "1", format: "integer" });
  });

  it("leaves out a KPI the actor may not read, and marks one that could not be evaluated", () => {
    const screen = projector.dashboard("home", [{ withheld: true }, { error: "KPI 'Overdue' cannot be evaluated" }]);
    expect(texts(screen)).not.toContain("Outstanding");
    expect(texts(screen)).toContain("Overdue");
    expect(json(screen)).not.toContain("cannot be evaluated");
  });

  it("refuses values that do not line up with the KPIs", () => {
    expect(() => projector.dashboard("home", [{ value: 1 }])).toThrow(/2 KPIs/);
  });

  it("sits in the shell with home marked", () => {
    const screen = projector.dashboard("home", [{ value: 0 }, { value: 0 }]);
    expect(find(root(screen), (n) => n.id.endsWith("-nav-home"))?.props).toMatchObject({ "aria-current": "page" });
    expect(DocumentSchema.safeParse(screen).success).toBe(true);
  });
});

describe("every projected screen", () => {
  it("is a valid UIDL document with unique node ids", () => {
    const projector = new RecipeProjector(invoicing);
    const screens = [
      ...projector.views().filter((v) => v.kind === "dashboard").map((v) => projector.dashboard(v.id, projector.kpis(v.id).map(() => ({ value: 1 })))),
      ...projector.views().filter((v) => v.kind === "list").map((v) => projector.list(v.id)),
      ...projector.views().filter((v) => v.kind === "form").flatMap((v) => [projector.form(v.id), projector.form(v.id, { id: "x-1", data: {} })]),
    ];
    for (const screen of screens) {
      expect(DocumentSchema.safeParse(screen).success, screen.id).toBe(true);
      const ids: string[] = [];
      const walk = (n: Node) => { ids.push(n.id); n.children?.forEach(walk); };
      walk(root(screen));
      expect(new Set(ids).size, screen.id).toBe(ids.length);
    }
  });
});

describe("fieldMeta", () => {
  const f = (type: string, extra: Record<string, unknown> = {}) => fieldMeta("amountDue", { type, required: false, ...extra } as never);

  it("maps each Kerangka type to a widget", () => {
    expect(f("string")?.widget).toBe("TextField");
    expect(f("text")?.widget).toBe("Textarea");
    expect(f("bool")?.widget).toBe("Checkbox");
    expect(f("decimal")?.widget).toBe("Currency");
    expect(f("date")?.widget).toBe("Date");
    expect(f("datetime")?.widget).toBe("Date");
    expect(f("instant")?.widget).toBe("Date");
    expect(f("enum", { values: ["draft", "sent"] })).toMatchObject({ widget: "Select", options: [{ value: "draft", label: "Draft" }, { value: "sent", label: "Sent" }] });
    expect(f("ref", { target: "Customer" })).toMatchObject({ widget: "Link", options: { doctype: "Customer" } });
    expect(f("list")).toBeUndefined();
  });

  it("asks a datetime for the form it is stored in, and a date for a day", () => {
    expect(f("datetime")?.placeholder).toBe("YYYY-MM-DDTHH:MM:SSZ");
    expect(f("instant")?.placeholder).toBe("YYYY-MM-DDTHH:MM:SSZ");
    expect(f("date")).not.toHaveProperty("placeholder");
  });

  it("labels from the name, marks computed fields read-only, and keeps only literal defaults", () => {
    expect(f("string")?.label).toEqual({ id: "Amount due", en: "Amount due" });
    expect(f("decimal", { compute: { $expr: "+" } })?.readOnly).toBe(true);
    expect(f("enum", { values: ["a"], default: "a" })?.default).toBe("a");
    expect(f("date", { default: "today()" })).not.toHaveProperty("default");
    expect(f("string", { default: "actor.id" })).not.toHaveProperty("default");
  });
});

describe("navigation for a viewer (ADR-0052)", () => {
  const kir = compile(JSON.stringify({
    kerangka: "0.1",
    app: "leave",
    roles: ["employee", "manager"],
    entities: {
      Request: { fields: { reason: "string" } },
      Approval: { fields: { note: "string" }, permissions: { read: ["manager"] } },
    },
    views: {
      requests: { list: "Request" },
      approvals: { list: "Approval" },
      home: { dashboard: [{ kpi: "Requests", count: "Request" }] },
    },
    navigation: [{ view: "approvals", roles: ["manager"] }, { view: "requests", roles: ["employee", "manager"] }, "home"],
  }));
  const projector = new RecipeProjector(kir);
  const navIds = (screen: Screen) => [...new Set([...JSON.stringify(screen).matchAll(/"id":"[^"]*-nav-([a-z]+)"/g)].map(([, id]) => id))];

  it("lists every item without a viewer, and only the viewer's items with one", () => {
    expect(projector.navigation().map((item) => item.view)).toEqual(["approvals", "requests", "home"]);
    expect(projector.navigation({ roles: ["employee"] })).toEqual([
      { view: "requests", route: "/requests" },
      { view: "home", route: "/" },
    ]);
    expect(projector.navigation({ roles: [] })).toEqual([{ view: "home", route: "/" }]);
  });

  it("lands each role on the first item it sees", () => {
    expect(projector.landing({ roles: ["manager"] })).toEqual({ view: "approvals", route: "/approvals" });
    expect(projector.landing({ roles: ["employee"] })).toEqual({ view: "requests", route: "/requests" });
    expect(projector.landing({ roles: [] })).toEqual({ view: "home", route: "/" });
    expect(new RecipeProjector(compile(JSON.stringify({ kerangka: "0.1", app: "bare", entities: { Thing: { fields: { name: "string" } } } }))).landing({ roles: [] })).toBeUndefined();
  });

  it("filters the shell of every screen kind for the viewer", () => {
    const employee = { roles: ["employee"] };
    expect(navIds(projector.list("requests", employee))).toEqual(["requests", "home"]);
    expect(navIds(projector.list("requests", { roles: ["manager"] }))).toEqual(["approvals", "requests", "home"]);
    expect(navIds(projector.dashboard("home", [{ value: 1 }], employee))).toEqual(["requests", "home"]);
    expect(navIds(projector.form("request-form", undefined, employee))).toEqual(["requests", "home"]);
    expect(navIds(projector.list("requests"))).toEqual(["approvals", "requests", "home"]);
    expect(DocumentSchema.safeParse(projector.list("requests", employee)).success).toBe(true);
  });
});

describe("amounts and whole numbers", () => {
  const kir = compile(JSON.stringify({
    kerangka: "0.1", app: "amounts",
    entities: { Item: { fields: { name: "string!", price: "decimal(12,2)!", fee: "decimal(12,2) = 5", quantity: "int", ratio: "float" } } },
  }));
  const projector = new RecipeProjector(kir);
  const stateOf = (screen: Screen) => (screen as unknown as { state: Record<string, unknown> }).state;

  it("starts a new form with an amount blank, not zero, unless the model gives it a default", () => {
    const state = stateOf(projector.form("item-form"));
    expect(state.price).toBe("");
    expect(Number(state.fee)).toBe(5);
  });

  it("keeps a stored amount in an edit form, and starts one the record never held blank", () => {
    const state = stateOf(projector.form("item-form", { id: "1", data: { name: "A", price: "12.50" } }));
    expect(state.price).toBe("12.50");
    const without = stateOf(projector.form("item-form", { id: "1", data: { name: "A" } }));
    expect(without.price).toBe("");
  });

  it("shows a whole number without decimal places in a list", () => {
    const table = find(root(projector.list("item-list")), (n) => n.type === "DataTable");
    const columns = table?.props?.columns as Array<{ key: string; format: string }>;
    expect(Object.fromEntries(columns.map((c) => [c.key, c.format]))).toMatchObject({ quantity: "integer", ratio: "number" });
  });
});
