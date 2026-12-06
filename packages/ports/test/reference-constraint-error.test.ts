import { describe, expect, it } from "vitest";
import { ReferenceConstraintError } from "../src/index.js";

describe("ReferenceConstraintError", () => {
  it("names a reference to a record that is not there", () => {
    const err = new ReferenceConstraintError("missing-target", "Invoice", "INV-1");
    expect(err).toBeInstanceOf(Error);
    expect(err.name).toBe("ReferenceConstraintError");
    expect(err.code).toBe("REFERENCE_CONSTRAINT");
    expect(err.kind).toBe("missing-target");
    expect(err.entityName).toBe("Invoice");
    expect(err.recordId).toBe("INV-1");
    expect(err.message).toBe("A reference on a record of Invoice points to a record that does not exist.");
  });

  it("names a record that is still referenced", () => {
    const err = new ReferenceConstraintError("in-use", "Customer", "cust-1");
    expect(err.kind).toBe("in-use");
    expect(err.message).toBe("Customer 'cust-1' is still referenced by other records and cannot be deleted.");
  });

  it("reads sensibly with no entity and takes an explicit message", () => {
    expect(new ReferenceConstraintError("missing-target").message).toBe(
      "A reference on a record points to a record that does not exist."
    );
    expect(new ReferenceConstraintError("in-use").message).toBe(
      "The record is still referenced by other records and cannot be deleted."
    );
    expect(new ReferenceConstraintError("in-use", "Customer", "c", "custom").message).toBe("custom");
  });
});
