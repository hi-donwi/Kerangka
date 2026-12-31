import { describe, expect, it } from "vitest";
import { drawnColumns, isDrawn } from "./drawn-columns";

const document = {
  root: { type: "Column", children: [{ type: "DataTable", props: { columns: [{ key: "number" }, { key: "customer.name" }] } }] },
};

describe("drawn columns", () => {
  it("reads the keys of the list's table", () => {
    expect(drawnColumns(document)).toEqual(["number", "customer.name"]);
    expect(drawnColumns({ root: { type: "Column" } })).toBeUndefined();
  });

  it("counts a reference as drawn under its naming field, and a dotted column only as written", () => {
    const drawn = drawnColumns(document)!;
    expect(isDrawn("customer.name", drawn)).toBe(true);
    expect(isDrawn("customer", drawn)).toBe(true);
    expect(isDrawn("customer.tier", drawn)).toBe(false);
    expect(isDrawn("total", drawn)).toBe(false);
  });
});
