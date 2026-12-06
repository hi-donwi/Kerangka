/**
 * A `date` is `YYYY-MM-DD` and a `datetime` is a UTC instant ending in `Z`
 * (spec/semantics/temporal.md section 2). The engine used to store whatever text a field was
 * given, so `"next friday"` was saved as a due date and sorted as text beside real ones.
 */

import { describe, expect, it } from "vitest";
import { compile } from "@kerangka/compiler";
import { Engine } from "../src/index.js";

const engine = new Engine(
  compile({
    kerangka: "0.1",
    app: "temporal-validation",
    entities: {
      Task: { fields: { title: "string!", dueOn: "date", doneAt: "datetime", seenAt: "instant", reviews: "list(Review)" } },
      Review: { embedded: true, fields: { on: "date!", at: "datetime" } },
    },
  } as never),
);

const errorsOf = (record: Record<string, unknown>) =>
  engine.validate("Task", { title: "A", ...record }).errors?.map((e) => [e.field, e.code]) ?? [];

describe("date and datetime on write", () => {
  it("accepts a day and an instant in their wire form", () => {
    expect(errorsOf({ dueOn: "2026-12-06", doneAt: "2026-12-06T04:50:10.000Z", seenAt: "2026-12-06T04:50:10Z" })).toEqual([]);
    expect(errorsOf({ doneAt: "2026-12-06T04:50:10.123456789Z" })).toEqual([]);
    expect(errorsOf({ dueOn: "2024-02-29" })).toEqual([]);
  });

  it("accepts a field left out, null, or blank as a form sends it", () => {
    expect(errorsOf({})).toEqual([]);
    expect(errorsOf({ dueOn: null, doneAt: null })).toEqual([]);
    expect(errorsOf({ dueOn: "", doneAt: "", seenAt: "" })).toEqual([]);
  });

  it("reads a blank date as no value, so the record holds null and not an empty string", () => {
    expect(engine.decodeRecord("Task", { title: "A", dueOn: "", doneAt: "", seenAt: "" })).toEqual({ title: "A", dueOn: null, doneAt: null, seenAt: null });
    expect(engine.applyDefaults("Task", { title: "A", dueOn: "" }).dueOn).toBeNull();
    expect(engine.compute("Task", { title: "A", dueOn: "" }).dueOn).toBeNull();
    expect(engine.decodeRecord("Task", { title: "A", reviews: [{ on: "2026-12-06", at: "" }] }).reviews).toEqual([{ on: "2026-12-06", at: null }]);
    expect(engine.decodeRecord("Task", { title: "" }).title).toBe("");
  });

  it("accepts a Date object, which a SQL adapter returns for a stored column", () => {
    expect(errorsOf({ dueOn: new Date("2026-12-06T00:00:00Z"), doneAt: new Date("2026-12-06T04:50:10Z") })).toEqual([]);
  });

  it("refuses text that is not a day", () => {
    for (const bad of ["next friday", "06/12/2026", "2026-12-6", "2026-13-01", "2026-02-30", "2026-12-06T00:00:00Z", 20261206, true]) {
      expect(errorsOf({ dueOn: bad }), String(bad)).toEqual([["dueOn", "TYPE_MISMATCH"]]);
    }
  });

  it("refuses an instant that is not UTC, not whole, or not on the calendar", () => {
    for (const bad of [
      "2026-12-06",
      "2026-12-06T04:50Z",
      "2026-12-06 04:50:10Z",
      "2026-12-06T04:50:10",
      "2026-12-06T04:50:10+07:00",
      "2026-12-06t04:50:10z",
      "2026-12-06T24:00:00Z",
      "2026-12-06T04:60:00Z",
      "2026-02-30T04:50:10Z",
      "2026-12-06T04:50:10.Z",
      1796539896000,
    ]) {
      expect(errorsOf({ doneAt: bad }), String(bad)).toEqual([["doneAt", "TYPE_MISMATCH"]]);
    }
    expect(errorsOf({ seenAt: "yesterday" })).toEqual([["seenAt", "TYPE_MISMATCH"]]);
  });

  it("refuses a Date object that is not a time", () => {
    expect(errorsOf({ dueOn: new Date("nope") })).toEqual([["dueOn", "TYPE_MISMATCH"]]);
  });

  it("says what the field wants", () => {
    const messages = engine.validate("Task", { title: "A", dueOn: "soon", doneAt: "later" }).errors?.map((e) => e.message);
    expect(messages).toEqual([
      `Field 'dueOn' must be a date written YYYY-MM-DD, such as "2026-12-06"`,
      `Field 'doneAt' must be a UTC datetime written YYYY-MM-DDTHH:MM:SSZ, such as "2026-12-06T04:50:10.000Z"`,
    ]);
  });

  it("checks the dates of embedded rows and names the cell", () => {
    const result = engine.validate("Task", {
      title: "A",
      reviews: [{ on: "2026-12-06" }, { on: "tomorrow", at: "noon" }],
    });
    expect(result.errors?.map((e) => [e.field, e.code])).toEqual([
      ["reviews.1.on", "TYPE_MISMATCH"],
      ["reviews.1.at", "TYPE_MISMATCH"],
    ]);
  });

  it("still reports a missing required date as missing, not as a bad one", () => {
    expect(engine.validate("Task", { title: "A", reviews: [{ on: "" }] }).errors?.map((e) => [e.field, e.code])).toEqual([
      ["reviews.0.on", "REQUIRED_FIELD"],
    ]);
  });

  it("accepts the defaults today() and now() produce", () => {
    const defaults = new Engine(
      compile({
        kerangka: "0.1",
        app: "temporal-defaults",
        entities: { Note: { fields: { text: "string!", on: "date = today()", at: "datetime = now()" } } },
      } as never),
    );
    const record = defaults.applyDefaults("Note", { text: "x" }, undefined, "2026-12-06T04:50:10.123Z");
    expect(record.on).toBeTypeOf("string");
    expect(defaults.validate("Note", record).valid).toBe(true);
  });
});
