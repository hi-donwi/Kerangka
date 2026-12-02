import { useEffect, useState, type FormEvent } from "react";
import { TrashIcon } from "../icons";
import { FIELD_TYPES, definitionFromForm, emptyForm, formFromDefinition, isNumericType, type FieldForm } from "../model/field-form";
import type { ModelField } from "../model/source";
import type { Workspace } from "./workspace";

/**
 * Edit one column, or add a new one.
 *
 * The form proposes a draft operation; the server applies it to the source and the
 * compiler answers. A column that is still referenced elsewhere comes back as a problem
 * on the draft, which the author can undo.
 */
export function FieldEditor({
  workspace,
  entity,
  field,
  onDone,
}: {
  workspace: Workspace;
  entity: string;
  field?: ModelField;
  onDone: (name?: string) => void;
}) {
  const creating = !field;
  const [form, setForm] = useState<FieldForm>(() => (field ? formFromDefinition(field.name, field.definition) : emptyForm()));
  const [error, setError] = useState<string | null>(null);
  const [confirmDelete, setConfirmDelete] = useState(false);

  useEffect(() => {
    setForm(field ? formFromDefinition(field.name, field.definition) : emptyForm());
    setError(null);
    setConfirmDelete(false);
  }, [field, entity]);

  const readOnly = !workspace.canEdit || field?.computed || field?.invalid || field?.definition.type === "list";
  const types = FIELD_TYPES.includes(form.type as (typeof FIELD_TYPES)[number]) ? [...FIELD_TYPES] : [form.type, ...FIELD_TYPES];
  const set = <K extends keyof FieldForm>(key: K, value: FieldForm[K]) => setForm((current) => ({ ...current, [key]: value }));
  const id = (name: string) => `field-${name}`;

  const submit = async (event: FormEvent) => {
    event.preventDefault();
    const built = definitionFromForm(form, field?.raw ?? null);
    if (!built.ok) {
      setError(built.error);
      return;
    }
    setError(null);
    const name = form.name.trim();
    const applied = await workspace.apply(creating ? `Add column ${entity}.${name}` : `Edit column ${entity}.${name}`, [
      { op: creating ? "addEntityField" : "setEntityField", entity, field: name, definition: built.definition },
    ]);
    if (applied) onDone(name);
  };

  const remove = async () => {
    if (!field) return;
    if (!confirmDelete) {
      setConfirmDelete(true);
      return;
    }
    const applied = await workspace.apply(`Delete column ${entity}.${field.name}`, [{ op: "removeEntityField", entity, field: field.name }]);
    if (applied) onDone();
  };

  if (readOnly && field) {
    const reason = !workspace.canEdit
      ? "This model is source-only here, so columns are shown but not edited."
      : field.computed
        ? "A computed column is edited in the source, where its expression lives."
        : field.definition.type === "list"
          ? "A list column is edited in the source."
          : "This column's definition could not be read. Fix it in the source.";
    return <p className="muted">{reason}</p>;
  }

  return (
    <form className="form" aria-label={creating ? `Add a column to ${entity}` : `Edit column ${field?.name}`} onSubmit={submit}>
      <div className="form-row">
        <label htmlFor={id("name")}>Column name</label>
        <input
          id={id("name")}
          value={form.name}
          disabled={!creating}
          autoComplete="off"
          spellCheck={false}
          onChange={(event) => set("name", event.target.value)}
        />
      </div>
      <div className="form-row">
        <label htmlFor={id("type")}>Type</label>
        <select id={id("type")} value={form.type} onChange={(event) => set("type", event.target.value)}>
          {types.map((type) => (
            <option key={type} value={type}>
              {type}
            </option>
          ))}
        </select>
      </div>
      <div className="form-checks">
        <label>
          <input type="checkbox" checked={form.required} onChange={(event) => set("required", event.target.checked)} /> Required
        </label>
        <label>
          <input type="checkbox" checked={form.unique} onChange={(event) => set("unique", event.target.checked)} /> Unique
        </label>
      </div>
      {form.type === "enum" ? (
        <div className="form-row">
          <label htmlFor={id("values")}>Values</label>
          <input
            id={id("values")}
            value={form.values}
            placeholder="draft, sent, paid"
            spellCheck={false}
            onChange={(event) => set("values", event.target.value)}
          />
        </div>
      ) : null}
      {form.type === "ref" ? (
        <div className="form-row">
          <label htmlFor={id("target")}>Points to</label>
          <select id={id("target")} value={form.target} onChange={(event) => set("target", event.target.value)}>
            <option value="">Choose a table</option>
            {workspace.model.entities.map((item) => (
              <option key={item.name} value={item.name}>
                {item.name}
              </option>
            ))}
          </select>
        </div>
      ) : null}
      {isNumericType(form.type) ? (
        <div className="form-pair">
          <div className="form-row">
            <label htmlFor={id("min")}>Minimum</label>
            <input id={id("min")} inputMode="decimal" value={form.min} onChange={(event) => set("min", event.target.value)} />
          </div>
          <div className="form-row">
            <label htmlFor={id("max")}>Maximum</label>
            <input id={id("max")} inputMode="decimal" value={form.max} onChange={(event) => set("max", event.target.value)} />
          </div>
        </div>
      ) : null}
      <div className="form-row">
        <label htmlFor={id("default")}>Default</label>
        <input id={id("default")} value={form.defaultValue} spellCheck={false} onChange={(event) => set("defaultValue", event.target.value)} />
      </div>
      <div className="form-row">
        <label htmlFor={id("description")}>Description</label>
        <input id={id("description")} value={form.description} onChange={(event) => set("description", event.target.value)} />
      </div>
      {error ? (
        <p className="form-error" role="alert">
          {error}
        </p>
      ) : null}
      <div className="form-actions">
        <button type="submit" className="button primary" disabled={workspace.busy}>
          {creating ? "Add column" : "Apply"}
        </button>
        <button type="button" className="button" onClick={() => onDone(field?.name)}>
          Cancel
        </button>
        {field ? (
          <button type="button" className="button danger" disabled={workspace.busy} onClick={() => void remove()}>
            <TrashIcon size={14} />
            {confirmDelete ? "Confirm delete" : "Delete column"}
          </button>
        ) : null}
      </div>
    </form>
  );
}
