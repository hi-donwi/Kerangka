import { describe, expect, it } from "vitest";
import type { StudioResponse } from "../../../../packages/studio-server/src/contracts.js";
import { normalizeField } from "../../../../packages/compiler/src/shorthand.js";
import { definitionFromForm, emptyForm, formFromDefinition, type FieldForm } from "./field-form.js";
import { canRedo, canUndo, current, openHistory, pendingEdits, push, rebase, redo, undo, unsaved } from "./history.js";

const form = (patch: Partial<FieldForm>): FieldForm => ({ ...emptyForm(), name: "note", ...patch });

describe("column editor", () => {
  it("writes a plain column in shorthand", () => {
    expect(definitionFromForm(form({ type: "string", required: true }))).toEqual({ ok: true, definition: "string!" });
    expect(definitionFromForm(form({ type: "text" }))).toEqual({ ok: true, definition: "text" });
  });

  it("writes constraints in the object form the compiler accepts", () => {
    expect(definitionFromForm(form({ type: "int", required: true, min: "1", max: "30", defaultValue: "5" }))).toEqual({
      ok: true,
      definition: { type: "int", required: true, min: 1, max: 30, default: 5 },
    });
    expect(definitionFromForm(form({ type: "enum", values: "draft, sent", defaultValue: "draft" }))).toEqual({
      ok: true,
      definition: { type: "enum", values: ["draft", "sent"], default: "draft" },
    });
    expect(definitionFromForm(form({ type: "ref", target: "Customer", required: true }))).toEqual({
      ok: true,
      definition: { type: "ref", required: true, target: "Customer" },
    });
    expect(definitionFromForm(form({ type: "bool", defaultValue: "false", unique: true }))).toEqual({
      ok: true,
      definition: { type: "bool", unique: true, default: false },
    });
  });

  it("refuses a form the compiler would reject, with a reason", () => {
    const reasons = [
      form({ name: "1st" }),
      form({ name: "__proto__" }),
      form({ type: "enum", values: "" }),
      form({ type: "enum", values: "a, a" }),
      form({ type: "enum", values: "a, b", defaultValue: "c" }),
      form({ type: "ref", target: "" }),
      form({ type: "int", min: "1.5" }),
      form({ type: "decimal", min: "5", max: "1" }),
      form({ type: "bool", defaultValue: "yes" }),
    ].map((item) => definitionFromForm(item));
    expect(reasons.every((result) => !result.ok)).toBe(true);
  });

  it("keeps keys the form does not manage", () => {
    const previous = { type: "decimal", precision: 12, scale: 2, renamedFrom: "amt" };
    expect(definitionFromForm(form({ type: "decimal" }), previous)).toEqual({
      ok: true,
      definition: { type: "decimal", precision: 12, scale: 2, renamedFrom: "amt" },
    });
  });

  it("keeps what a column had written that the form does not show", () => {
    const edited = (raw: string | Record<string, unknown>, patch: Partial<FieldForm> = {}) => {
      const loaded = formFromDefinition("note", normalizeField(raw as never));
      return definitionFromForm({ ...loaded, description: "Seen.", ...patch }, raw);
    };
    const saved = (definition: Record<string, unknown>) => ({ ok: true, definition: { ...definition, description: "Seen." } });

    expect(edited("decimal(12,2)! >= 0")).toEqual(saved({ type: "decimal", required: true, precision: 12, scale: 2, min: 0 }));
    expect(edited({ type: "decimal(12,2)", renamedFrom: "amt" })).toEqual(saved({ type: "decimal", precision: 12, scale: 2, renamedFrom: "amt" }));
    expect(edited({ type: "string", min: 3, max: 80 })).toEqual(saved({ type: "string", min: 3, max: 80 }));
    expect(edited({ type: "json", default: { open: true } })).toEqual(saved({ type: "json", default: { open: true } }));
    const permissions = { read: ["manager"] };
    expect(edited({ type: "int", max: 5, permissions }, { max: "" })).toEqual(saved({ type: "int", permissions }));
    // The precision of a number says nothing about a text.
    expect(edited("decimal(12,2)", { type: "string" })).toEqual(saved({ type: "string" }));
  });

  it("round-trips a definition through the form", () => {
    const loaded = formFromDefinition("days", { type: "int", required: true, min: 1, max: 30 });
    expect(loaded).toMatchObject({ name: "days", type: "int", required: true, min: "1", max: "30" });
    expect(definitionFromForm(loaded)).toEqual({ ok: true, definition: { type: "int", required: true, min: 1, max: 30 } });
  });
});

const response = (revision: string) => ({ bundle: { revision } }) as unknown as StudioResponse;

describe("draft history", () => {
  it("undoes and redoes whole snapshots and counts edits since disk", () => {
    let history = openHistory(response("disk"));
    expect(unsaved(history)).toBe(false);
    history = push(history, { label: "Add column", response: response("a") });
    history = push(history, { label: "Add rule", response: response("b") });
    expect(pendingEdits(history)).toBe(2);
    expect(unsaved(history)).toBe(true);
    history = undo(history);
    expect(current(history).label).toBe("Add column");
    expect(canRedo(history)).toBe(true);
    history = push(history, { label: "Edit access", response: response("c") });
    expect(canRedo(history)).toBe(false);
    expect(history.entries.map((entry) => entry.label)).toEqual(["Opened", "Add column", "Edit access"]);
    history = redo(undo(undo(history)));
    expect(current(history).label).toBe("Add column");
  });

  it("starts again from a save", () => {
    const history = rebase(response("saved"));
    expect(canUndo(history)).toBe(false);
    expect(unsaved(history)).toBe(false);
  });
});
