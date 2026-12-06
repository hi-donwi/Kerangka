import { describe, expect, it } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";
import { EmbeddedRows, withCell } from "../src/EmbeddedRows.js";

const columns = [
  { key: "description", label: "Description", kind: "text" as const, required: true },
  { key: "qty", label: "Qty", kind: "number" as const, required: true, min: 1 },
  { key: "unitPrice", label: "Unit Price", kind: "decimal" as const, required: true },
  { key: "kind", label: "Kind", kind: "select" as const, options: [{ value: "goods", label: "Goods" }, { value: "service", label: "Service" }] },
  { key: "urgent", label: "Urgent", kind: "boolean" as const },
];
const render = (props: Record<string, unknown>) =>
  renderToStaticMarkup(<EmbeddedRows field="lines" label="Lines" addLabel="Add Line" columns={columns} {...props} />);

describe("EmbeddedRows", () => {
  it("says so, and offers to add, when there are no rows", () => {
    const html = render({ value: [] });
    expect(html).toContain("Nothing here yet.");
    expect(html).toContain("Add Line");
    expect(html).not.toContain("<table");
  });

  it("shows a row's cells under the column labels, a required one marked", () => {
    const html = render({ value: [{ description: "Widget", qty: 2, unitPrice: "5.00", kind: "service", urgent: true }] });
    expect(html).toContain("Description *");
    expect(html).toContain('value="Widget"');
    expect(html).toContain('value="2"');
    expect(html).toContain('value="5.00"');
    expect(html).toMatch(/<option value="service" selected/);
    expect(html).toMatch(/type="checkbox"[^>]*checked/);
    expect(html).toContain('aria-label="Remove Lines 1"');
  });

  it("shows the server's message under the cell it names, and only that cell", () => {
    const html = render({
      value: [{ description: "ok", qty: 1, unitPrice: "1.00" }, { description: "", qty: 0, unitPrice: "1.00" }],
      errors: { "lines.1.qty": "Field 'lines.1.qty' must be >= 1" },
    });
    expect(html).toContain("Field &#x27;lines.1.qty&#x27; must be &gt;= 1");
    expect(html.match(/aria-invalid="true"/g)).toHaveLength(1);
    expect(html).toContain('aria-label="Lines 2 Qty" aria-invalid="true"');
  });

  it("tolerates a value that is not a list of rows", () => {
    expect(render({ value: "nope", errors: "nope" })).toContain("Nothing here yet.");
  });
});

describe("withCell", () => {
  it("sets a cell without touching the row it came from", () => {
    const row = { description: "a" };
    expect(withCell(row, "qty", 3)).toEqual({ description: "a", qty: 3 });
    expect(row).toEqual({ description: "a" });
  });

  it("drops a blank cell, so the server sees it as missing rather than as an empty string", () => {
    expect(withCell({ description: "a", qty: 3 }, "qty", "")).toEqual({ description: "a" });
  });

  it("keeps false, which is a value", () => {
    expect(withCell({}, "urgent", false)).toEqual({ urgent: false });
  });
});
