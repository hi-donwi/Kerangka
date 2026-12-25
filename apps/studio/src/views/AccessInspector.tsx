import { useEffect, useState, type FormEvent } from "react";
import type { AccessInfo, AccessRowInfo } from "../../../../packages/studio-server/src/contracts.js";
import {
  callerName,
  cellSentence,
  currentChoice,
  declarationPlace,
  explainCell,
  grantOperation,
  grantTargets,
  grantWarning,
  nextGrant,
  rowTitle,
  type Choice,
  type GrantTarget,
} from "../model/access";
import { PanelHeader, Tag } from "../ui";
import type { Workspace } from "./workspace";

/** The right-hand panel of one cell: why the matrix answers so, and the grant behind it. */
export function CellInspector({
  workspace,
  info,
  entity,
  row,
  index,
  reason,
  onBack,
}: {
  workspace: Workspace;
  info: AccessInfo;
  entity: string;
  row: AccessRowInfo;
  index: number;
  /** Why nothing is edited, where that is so. */
  reason: string | null;
  onBack: () => void;
}) {
  const caller = info.callers[index] ?? null;
  const cell = row.cells[index] ?? 0;
  return (
    <>
      <PanelHeader eyebrow={`${entity}: ${rowTitle(row)}`} title={callerName(caller)}>
        <button type="button" className="button" onClick={onBack}>
          Roles
        </button>
      </PanelHeader>
      <div className="panel-body">
        <p>
          <Tag tone={cell === 0 ? "red" : cell === 1 ? "teal" : "orange"}>{typeof cell === "string" ? "Allowed when" : cellSentence(cell)}</Tag>
        </p>
        {typeof cell === "string" ? <code className="cell-condition">{cell}</code> : null}
        <ul className="plain-list detail-lines">
          {explainCell(info, entity, row, caller, workspace.model.closed).map((line) => (
            <li key={line}>{line}</li>
          ))}
        </ul>
        {reason ? <p className="callout-warn">{reason}</p> : null}
        {!reason && caller === null ? (
          <p className="muted">A caller with no role cannot be named. It may only where everyone may, or where nothing limits the model.</p>
        ) : null}
        {!reason && caller !== null
          ? grantTargets(row).map((target) => (
              <GrantForm
                key={`${entity}-${row.kind}-${row.name}-${caller}-${target.declared.of}`}
                workspace={workspace}
                entity={entity}
                row={row}
                role={caller}
                target={target}
              />
            ))
          : null}
      </div>
    </>
  );
}

function GrantForm({
  workspace,
  entity,
  row,
  role,
  target,
}: {
  workspace: Workspace;
  entity: string;
  row: AccessRowInfo;
  role: string;
  target: GrantTarget;
}) {
  const { declared } = target;
  const current = currentChoice(declared.grant, role);
  const written = current.kind === "when" ? current.condition : "";
  const [kind, setKind] = useState(current.kind);
  const [condition, setCondition] = useState(written);
  const [confirmed, setConfirmed] = useState(false);
  useEffect(() => {
    setKind(current.kind);
    setCondition(written);
    setConfirmed(false);
  }, [current.kind, written]);

  const place = declarationPlace(entity, row, declared);
  const title = `Grant in ${place}`;
  if (target.locked) {
    return (
      <section className="section">
        <h3>{title}</h3>
        <p className="muted">{target.locked}</p>
      </section>
    );
  }

  // A denial stays as it is until another choice is made.
  const choice: Choice | null = kind === "denied" ? null : kind === "when" ? { kind, condition } : { kind };
  const changed = choice !== null && (kind !== current.kind || (kind === "when" && condition.trim() !== written));
  const complete = kind !== "when" || condition.trim() !== "";
  const next = changed && complete ? nextGrant(declared.grant, role, choice) : null;
  const warning = next === null ? null : grantWarning(declared.grant, next, role, workspace.model.closed);
  const radios: { value: Choice["kind"]; label: string }[] = [
    { value: "none", label: "Not named" },
    { value: "allowed", label: "Allowed" },
    // An action or a transition names roles only; its guard is written with it.
    ...(declared.of === "permissions" ? [{ value: "when" as const, label: "Allowed when" }] : []),
  ];

  const submit = async (event: FormEvent) => {
    event.preventDefault();
    if (next === null) return;
    await workspace.apply(`Set ${role} on ${entity} ${rowTitle(row)}`, [grantOperation(entity, row, declared, next)]);
  };

  return (
    <form className="form section" aria-label={title} onSubmit={submit}>
      <h3>{title}</h3>
      {declared.origin === "trait" ? (
        <p className="muted">
          The trait {declared.trait} says this, for {declared.sharedBy?.join(", ")}. A change here applies to each of them.
        </p>
      ) : null}
      {declared.grant === "everyone" ? <p className="muted">It says everyone.</p> : null}
      {current.kind === "denied" ? <p className="muted">{role} is denied by name. Choosing another answer replaces that.</p> : null}
      <fieldset className="choices">
        <legend className="visually-hidden">{role}</legend>
        {radios.map((radio) => (
          <label key={radio.value} className="check">
            <input type="radio" name={`${declared.of}-grant`} checked={kind === radio.value} onChange={() => setKind(radio.value)} /> {radio.label}
          </label>
        ))}
      </fieldset>
      {kind === "when" ? (
        <label className="form-row">
          <span>Condition</span>
          <input value={condition} onChange={(event) => setCondition(event.target.value)} spellCheck={false} />
        </label>
      ) : null}
      {declared.of === "roles" ? <p className="muted">A condition for this is its guard, written as when.</p> : null}
      {warning ? (
        <label className="check callout-warn">
          <input type="checkbox" checked={confirmed} onChange={(event) => setConfirmed(event.target.checked)} /> {warning} Apply it.
        </label>
      ) : null}
      <div className="form-actions">
        <button type="submit" className="button primary" disabled={workspace.busy || next === null || (warning !== null && !confirmed)}>
          Apply
        </button>
      </div>
    </form>
  );
}
