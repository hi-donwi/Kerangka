import { describe, expect, it } from "vitest";
import {
  arrangeInSections,
  columnFields,
  defaultColumns,
  formFields,
  moveItem,
  placeField,
  removeSection,
  renameSection,
  shiftField,
  type FormLayout,
} from "./page-structure";
import { findEntity, readModel } from "./source";

const model = readModel(
  {
    format: "json",
    text: JSON.stringify({
      entities: {
        Order: {
          fields: {
            id: "uuid!",
            number: "string!",
            customer: { type: "ref", target: "Customer" },
            lines: "list(Line)",
            total: "decimal",
            status: "enum(open, paid) = open",
            note: "text",
            dueDate: "date",
          },
        },
      },
    }),
  },
  null,
);
const order = findEntity(model, "Order")!;
const layout: FormLayout = { sections: [["number", "customer"], ["total"]], titles: ["Who", "Money"] };

describe("list columns", () => {
  it("offers every field but a list, and defaults to the first five after id", () => {
    expect(columnFields(order)).toEqual(["id", "number", "customer", "total", "status", "note", "dueDate"]);
    expect(defaultColumns(order)).toEqual(["number", "customer", "total", "status", "note"]);
    expect(formFields(order)).toEqual(["number", "customer", "total", "status", "note", "dueDate"]);
  });

  it("moves an item and leaves the list alone at either end", () => {
    expect(moveItem(["a", "b", "c"], 2, -1)).toEqual(["a", "c", "b"]);
    expect(moveItem(["a", "b"], 0, -1)).toEqual(["a", "b"]);
    expect(moveItem(["a", "b"], 1, 1)).toEqual(["a", "b"]);
  });
});

describe("form sections", () => {
  it("arranges every form field into sections of at most sixteen", () => {
    expect(arrangeInSections(order)).toEqual({ sections: [formFields(order)], titles: ["Details"] });
  });

  it("moves a field between sections, into a new one, and off the form", () => {
    expect(placeField(layout, "customer", 1)).toEqual({ sections: [["number"], ["total", "customer"]], titles: ["Who", "Money"] });
    expect(placeField(layout, "status", "new")).toEqual({
      sections: [["number", "customer"], ["total"], ["status"]],
      titles: ["Who", "Money", "Section 3"],
    });
    // A section the move empties is dropped with its title.
    expect(placeField(layout, "total", "off")).toEqual({ sections: [["number", "customer"]], titles: ["Who"] });
    expect(placeField(layout, "total", 0)).toEqual({ sections: [["number", "customer", "total"]], titles: ["Who"] });
  });

  it("names a new section with a title no other section uses", () => {
    const taken = { sections: [["number"], ["total"]], titles: ["Section 3", "section  4"] };
    expect(placeField(taken, "note", "new").titles).toEqual(["Section 3", "section  4", "Section 5"]);
  });

  it("orders fields within a section", () => {
    expect(shiftField(layout, "customer", -1).sections).toEqual([["customer", "number"], ["total"]]);
    expect(shiftField(layout, "number", -1).sections).toEqual(layout.sections);
    expect(shiftField(layout, "status", 1)).toBe(layout);
  });

  it("renames a section and refuses a blank or repeated title", () => {
    expect(renameSection(layout, 1, "  Totals ")).toEqual({ sections: layout.sections, titles: ["Who", "Totals"] });
    expect(renameSection(layout, 1, " ")).toBe("A section needs a title.");
    expect(renameSection(layout, 1, "who")).toBe("Another section already has this title.");
    expect(renameSection(layout, 0, "Who")).toEqual(layout);
    expect(renameSection(layout, 0, "x".repeat(65))).toBe("A title has at most 64 characters.");
  });

  it("keeps a removed section's fields in its neighbour, and the last removal restores the default", () => {
    expect(removeSection(layout, 1)).toEqual({ sections: [["number", "customer", "total"]], titles: ["Who"] });
    expect(removeSection(layout, 0)).toEqual({ sections: [["number", "customer", "total"]], titles: ["Money"] });
    expect(removeSection({ sections: [["number"]], titles: ["Only"] }, 0)).toEqual({ sections: [], titles: [] });
  });
});
