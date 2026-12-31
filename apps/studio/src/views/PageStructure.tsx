import { useState } from "react";
import type { DraftOperation } from "../../../../packages/studio-server/src/contracts.js";
import { DownIcon, PlusIcon, TrashIcon, UpIcon } from "../icons";
import { isDrawn, screenColumns } from "../model/drawn-columns";
import type { FlowScreen } from "../model/frontend";
import {
  MAX_SECTIONS,
  MAX_SECTION_FIELDS,
  arrangeInSections,
  columnFields,
  defaultColumns,
  formFields,
  moveItem,
  placeField,
  removeSection,
  renameSection,
  sectionOf,
  shiftField,
  type FormLayout,
} from "../model/page-structure";
import { findEntity, type ModelEntity, type ModelView } from "../model/source";
import { Tag } from "../ui";
import type { Workspace } from "./workspace";

/**
 * A generated screen's structure: a list's columns and the form a row opens in, or a form's
 * sections. Each change is one draft operation on the view; the canvas keeps no copy.
 */
export function PageStructure({ workspace, screen }: { workspace: Workspace; screen: FlowScreen }) {
  const { model } = workspace;
  const view = model.views.find((item) => item.name === screen.id && item.kind === screen.kind);
  const entity = findEntity(model, screen.entity);
  if (screen.kind === "authored") return null;
  if (screen.kind === "dashboard")
    return (
      <section className="section" aria-label="Page structure">
        <h3>Page structure</h3>
        <p className="muted">A dashboard's KPIs are edited in the model source.</p>
      </section>
    );
  if (!view || !entity)
    return (
      <section className="section" aria-label="Page structure">
        <h3>Page structure</h3>
        <p className="muted">
          This screen is generated without a view of its own. Declare a {screen.kind} view for {screen.entity ?? "its entity"} to
          arrange it here.
        </p>
      </section>
    );
  const apply = (label: string, operation: DraftOperation) => void workspace.apply(label, [operation]);
  const locked = !workspace.canEdit || workspace.busy;
  return screen.kind === "list" ? (
    <ListStructure drawn={screenColumns(workspace.inspection?.screens, screen.id)} view={view} entity={entity} forms={model.views.filter((item) => item.kind === "form" && item.entity === entity.name)} locked={locked} apply={apply} />
  ) : (
    <FormStructure view={view} entity={entity} locked={locked} apply={apply} />
  );
}

interface EditProps {
  view: ModelView;
  entity: ModelEntity;
  locked: boolean;
  apply: (label: string, operation: DraftOperation) => void;
}

function ListStructure({ view, entity, forms, drawn, locked, apply }: EditProps & { forms: ModelView[]; drawn?: string[] }) {
  const declared = view.columns !== undefined;
  const columns = view.columns ?? drawn?.map((key) => key.split(".")[0]!) ?? defaultColumns(entity);
  const remaining = columnFields(entity).filter((field) => !columns.includes(field));
  const [adding, setAdding] = useState("");
  const pick = remaining.includes(adding) ? adding : (remaining[0] ?? "");
  const write = (next: string[]) => apply("Edit list columns", { op: "setListColumns", view: view.name, columns: next });
  return (
    <>
      <section className="section" aria-label="Columns">
        <h3>Columns</h3>
        <p className="muted">{declared ? "Declared on this view, in this order." : "None declared, so the list picks up to five fields."}</p>
        <ol className="structure-list">
          {columns.map((column, index) => (
            <li key={column} className="structure-row">
              <code>{column}</code>
              {drawn && !isDrawn(column, drawn) ? <Tag tone="orange">NOT DRAWN</Tag> : null}
              <span className="row-actions">
                <button
                  type="button"
                  className="icon-button"
                  aria-label={`Move column ${column} up`}
                  title="Move up"
                  disabled={locked || index === 0}
                  onClick={() => write(moveItem(columns, index, -1))}
                >
                  <UpIcon size={14} />
                </button>
                <button
                  type="button"
                  className="icon-button"
                  aria-label={`Move column ${column} down`}
                  title="Move down"
                  disabled={locked || index === columns.length - 1}
                  onClick={() => write(moveItem(columns, index, 1))}
                >
                  <DownIcon size={14} />
                </button>
                <button
                  type="button"
                  className="icon-button"
                  aria-label={`Remove column ${column}`}
                  title="Remove"
                  disabled={locked || columns.length === 1}
                  onClick={() => write(columns.filter((item) => item !== column))}
                >
                  <TrashIcon size={14} />
                </button>
              </span>
            </li>
          ))}
        </ol>
        {drawn && columns.some((column) => !isDrawn(column, drawn)) ? (
          <p className="muted">A column marked as not drawn stays in the model, and the generated list leaves it out.</p>
        ) : null}
        <div className="form-actions">
          {remaining.length ? (
            <>
              <select aria-label="Column to add" value={pick} disabled={locked} onChange={(event) => setAdding(event.target.value)}>
                {remaining.map((field) => (
                  <option key={field} value={field}>
                    {field}
                  </option>
                ))}
              </select>
              <button type="button" className="button" disabled={locked || !pick} onClick={() => write([...columns, pick])}>
                <PlusIcon size={14} /> Add column
              </button>
            </>
          ) : null}
          {declared ? (
            <button type="button" className="button" disabled={locked} onClick={() => write([])}>
              Use default columns
            </button>
          ) : null}
        </div>
      </section>
      <section className="section" aria-label="Row opens">
        <h3>A row opens</h3>
        <select
          aria-label="Form a row opens"
          value={view.open ?? ""}
          disabled={locked}
          onChange={(event) =>
            apply("Edit the form a row opens", { op: "setListOpen", view: view.name, open: event.target.value || null })
          }
        >
          <option value="">The first form of {entity.name}</option>
          {forms.map((form) => (
            <option key={form.name} value={form.name}>
              {form.name}
            </option>
          ))}
        </select>
      </section>
    </>
  );
}

function FormStructure({ view, entity, locked, apply }: EditProps) {
  const layout: FormLayout = { sections: view.sections ?? [], titles: view.sectionTitles ?? [] };
  const arranged = layout.sections.length > 0;
  const write = (next: FormLayout) =>
    apply("Edit form sections", { op: "setFormSections", view: view.name, sections: next.sections, sectionTitles: next.titles });
  const off = formFields(entity).filter((field) => sectionOf(layout, field) < 0);
  const placement = (field: string) => {
    const at = sectionOf(layout, field);
    return (
      <select
        aria-label={`Section of ${field}`}
        value={at < 0 ? "off" : String(at)}
        disabled={locked}
        onChange={(event) => {
          const value = event.target.value;
          write(placeField(layout, field, value === "off" || value === "new" ? value : Number(value)));
        }}
      >
        {layout.sections.map((section, index) => (
          <option key={index} value={String(index)} disabled={index !== at && section.length >= MAX_SECTION_FIELDS}>
            {layout.titles[index] || `Section ${index + 1}`}
          </option>
        ))}
        <option value="new" disabled={layout.sections.length >= MAX_SECTIONS}>
          New section
        </option>
        <option value="off">Not on the form</option>
      </select>
    );
  };
  return (
    <section className="section" aria-label="Sections">
      <h3>Sections</h3>
      {!arranged ? (
        <>
          <p className="muted">Not arranged, so the form shows every field in model order.</p>
          <div className="form-actions">
            <button type="button" className="button" disabled={locked} onClick={() => write(arrangeInSections(entity))}>
              Arrange in sections
            </button>
          </div>
        </>
      ) : (
        <>
          {layout.sections.map((section, index) => {
            const into = index === 0 ? 1 : index - 1;
            const merged = section.length + (layout.sections[into]?.length ?? 0);
            return (
              <div key={`${index}:${layout.titles[index]}`} className="structure-section">
                <div className="structure-head">
                  <SectionTitle layout={layout} index={index} locked={locked} onRename={write} />
                  <button
                    type="button"
                    className="icon-button"
                    aria-label={`Remove section ${layout.titles[index] || index + 1}`}
                    title={layout.sections.length > 1 ? "Remove; its fields join the next section up" : "Remove; the form shows every field"}
                    disabled={locked || (layout.sections.length > 1 && merged > MAX_SECTION_FIELDS)}
                    onClick={() => write(removeSection(layout, index))}
                  >
                    <TrashIcon size={14} />
                  </button>
                </div>
                <ol className="structure-list">
                  {section.map((field, position) => (
                    <li key={field} className="structure-row">
                      <code>{field}</code>
                      <span className="row-actions">
                        <button
                          type="button"
                          className="icon-button"
                          aria-label={`Move field ${field} up`}
                          title="Move up"
                          disabled={locked || position === 0}
                          onClick={() => write(shiftField(layout, field, -1))}
                        >
                          <UpIcon size={14} />
                        </button>
                        <button
                          type="button"
                          className="icon-button"
                          aria-label={`Move field ${field} down`}
                          title="Move down"
                          disabled={locked || position === section.length - 1}
                          onClick={() => write(shiftField(layout, field, 1))}
                        >
                          <DownIcon size={14} />
                        </button>
                        {placement(field)}
                      </span>
                    </li>
                  ))}
                </ol>
              </div>
            );
          })}
          {off.length ? (
            <div className="structure-section" role="group" aria-label="Not on the form">
              <p className="structure-head muted">Not on the form</p>
              <ol className="structure-list">
                {off.map((field) => (
                  <li key={field} className="structure-row">
                    <code>{field}</code>
                    <span className="row-actions">{placement(field)}</span>
                  </li>
                ))}
              </ol>
            </div>
          ) : null}
          <div className="form-actions">
            <button type="button" className="button" disabled={locked} onClick={() => write({ sections: [], titles: [] })}>
              Use default layout
            </button>
          </div>
        </>
      )}
    </section>
  );
}

/** A section title, sent when the field loses focus or Enter is pressed, never per keystroke. */
function SectionTitle({
  layout,
  index,
  locked,
  onRename,
}: {
  layout: FormLayout;
  index: number;
  locked: boolean;
  onRename: (next: FormLayout) => void;
}) {
  const current = layout.titles[index] ?? "";
  const [text, setText] = useState(current);
  const [problem, setProblem] = useState<string | null>(null);
  const commit = () => {
    if (text === current) return;
    const next = renameSection(layout, index, text);
    if (typeof next === "string") setProblem(next);
    else {
      setProblem(null);
      onRename(next);
    }
  };
  return (
    <div className="structure-title">
      <input
        aria-label={`Title of section ${index + 1}`}
        placeholder={`Section ${index + 1}, no heading`}
        value={text}
        disabled={locked}
        maxLength={64}
        spellCheck={false}
        onChange={(event) => setText(event.target.value)}
        onBlur={commit}
        onKeyDown={(event) => {
          if (event.key === "Enter") commit();
          if (event.key === "Escape") {
            setText(current);
            setProblem(null);
          }
        }}
      />
      {problem ? (
        <p className="callout-error" role="alert">
          {problem}
        </p>
      ) : null}
    </div>
  );
}
