import { useEffect, useState, type FormEvent } from "react";
import type { PermissionGrant, PermissionOperation } from "../../../../packages/studio-server/src/contracts.js";
import { ArrowIcon, PlusIcon, TrashIcon } from "../icons";
import { statusText } from "../model/endpoints";
import type { Pipeline, PipelineStep } from "../model/pipeline";
import type { ModelEntity, ModelRule, ModelTransition } from "../model/source";
import { PanelHeader, Tag } from "../ui";
import type { Workspace } from "./workspace";

/**
 * The right-hand panel of the API flow: what the picked step does, and the part of the
 * model that decides it. Every edit goes through the draft, so it can be undone.
 */
export function StepInspector({
  workspace,
  entity,
  pipeline,
  step,
}: {
  workspace: Workspace;
  entity: ModelEntity;
  pipeline: Pipeline;
  step: PipelineStep | null;
}) {
  const { endpoint } = pipeline;
  if (!step) {
    return (
      <>
        <PanelHeader eyebrow="Endpoint" title={endpoint.id} />
        <div className="panel-body">
          <p className="muted">Pick a step on the canvas to see the rule behind it and change it.</p>
          <h3>Responses</h3>
          <ul className="plain-list">
            {endpoint.responses.map((status) => (
              <li key={status}>
                <Tag tone={status.startsWith("2") ? "teal" : "red"}>{status}</Tag> {statusText(status)}
              </li>
            ))}
          </ul>
          <h3>Steps</h3>
          <ol className="plain-list">
            {pipeline.steps.map((item, index) => (
              <li key={index}>
                {item.title}
                {item.editable ? <span className="muted"> (editable)</span> : null}
              </li>
            ))}
          </ol>
        </div>
      </>
    );
  }

  const transition = step.transition ? entity.workflow?.transitions.find((item) => item.name === step.transition) : undefined;
  return (
    <>
      <PanelHeader eyebrow={`Step: ${step.kind}`} title={step.title} />
      <div className="panel-body">
        <ul className="plain-list detail-lines">
          {step.detail.map((line, index) => (
            <li key={index}>{line}</li>
          ))}
        </ul>
        {step.refusal ? (
          <p className="refusal-note">
            <Tag tone="red">{step.refusal.status}</Tag> Refused with {step.refusal.label.toLowerCase()} when this step fails.
          </p>
        ) : null}
        {!workspace.canEdit && step.editable ? <p className="muted">This model is source-only here, so the step is shown but not edited.</p> : null}
        {workspace.canEdit && step.permission ? (
          <GrantEditor key={`${entity.name}-${step.permission}`} workspace={workspace} entity={entity} operation={step.permission} />
        ) : null}
        {workspace.canEdit && transition ? (
          <TransitionEditor key={`${entity.name}-${transition.name}`} workspace={workspace} entity={entity} transition={transition} focus={step.kind} />
        ) : null}
        {workspace.canEdit && step.kind === "validate" && !step.transition ? <RulesEditor workspace={workspace} entity={entity} /> : null}
        {step.kind === "validate" && !step.transition ? (
          <button type="button" className="link-button" onClick={() => workspace.open("data", { entity: entity.name })}>
            Edit column constraints in Data <ArrowIcon size={14} />
          </button>
        ) : null}
        {!step.editable ? <p className="muted">{readOnlyReason(step)}</p> : null}
      </div>
    </>
  );
}

function readOnlyReason(step: PipelineStep): string {
  switch (step.kind) {
    case "request":
      return "The route and body come from the generated contract. Change the table to change them.";
    case "load":
      return "Records are found by the table key.";
    case "respond":
      return "Responses come from the generated contract.";
    default:
      return "This step is generated from the table and is not edited directly.";
  }
}

type RoleState = Record<string, { allowed: boolean; condition: string }>;

function grantState(roles: string[], grant: PermissionGrant | undefined): RoleState {
  const state: RoleState = {};
  const named = grant === "everyone" ? [] : (grant ?? []);
  for (const role of new Set([...roles, ...(Array.isArray(named) ? named : Object.keys(named))])) {
    if (Array.isArray(named)) state[role] = { allowed: named.includes(role), condition: "" };
    else {
      const condition = named[role];
      state[role] = { allowed: condition !== undefined && condition !== "false", condition: condition === "true" || condition === "false" ? "" : (condition ?? "") };
    }
  }
  return state;
}

/** Roles that may, though the source does not name them: they include a role that it does. */
function included(named: PermissionGrant | undefined, compiled: PermissionGrant | undefined): string[] {
  const names = (grant: PermissionGrant | undefined) => (grant === undefined || grant === "everyone" ? [] : Array.isArray(grant) ? grant : Object.keys(grant));
  const written = new Set(names(named));
  return names(compiled).filter((role) => !written.has(role));
}

function IncludedRoles({ roles }: { roles: string[] }) {
  if (roles.length === 0) return null;
  return (
    <p className="muted">
      Also allowed, by a role {roles.length === 1 ? "it includes" : "they include"}: {roles.join(", ")}.
    </p>
  );
}

function GrantEditor({ workspace, entity, operation }: { workspace: Workspace; entity: ModelEntity; operation: PermissionOperation }) {
  const grant = entity.permissions[operation];
  const [state, setState] = useState<RoleState>(() => grantState(workspace.model.roles, grant));
  const open = grant === "everyone" || (grant === undefined && !workspace.model.closed);
  const [everyone, setEveryone] = useState(open);
  useEffect(() => {
    setState(grantState(workspace.model.roles, grant));
    setEveryone(open);
  }, [grant, open, workspace.model.roles]);
  const roles = Object.keys(state);

  const submit = async (event: FormEvent) => {
    event.preventDefault();
    const allowed = roles.filter((role) => state[role]!.allowed);
    // A role that is denied what it includes stays denied, unless it is ticked.
    const denied = typeof grant === "object" && !Array.isArray(grant) ? roles.filter((role) => !state[role]!.allowed && grant[role] === "false") : [];
    const conditional = denied.length > 0 || allowed.some((role) => state[role]!.condition.trim());
    const named = conditional
      ? Object.fromEntries([...allowed.map((role) => [role, state[role]!.condition.trim() || "true"]), ...denied.map((role) => [role, "false"])])
      : allowed;
    const next: PermissionGrant = everyone ? "everyone" : named;
    await workspace.apply(`Set ${operation} access on ${entity.name}`, [
      { op: "setEntityPermission", entity: entity.name, operation, grant: next },
    ]);
  };

  return (
    <form className="form section" aria-label={`Who may ${operation} ${entity.name}`} onSubmit={submit}>
      <h3>Who may {operation}</h3>
      <label className="check">
        <input type="checkbox" checked={everyone} onChange={(event) => setEveryone(event.target.checked)} /> Everyone, with or without a role
      </label>
      {grant === undefined ? (
        <p className="muted">
          The table does not say who may {operation}. The model is {workspace.model.closed ? "closed, so nobody may" : "open, so everyone may"}.
        </p>
      ) : null}
      {roles.length === 0 ? <p className="muted">The model declares no roles yet.</p> : null}
      {roles.map((role) => (
        <div key={role} className="role-row">
          <label>
            <input
              type="checkbox"
              disabled={everyone}
              checked={!everyone && state[role]!.allowed}
              onChange={(event) => setState((current) => ({ ...current, [role]: { ...current[role]!, allowed: event.target.checked } }))}
            />{" "}
            {role}
          </label>
          {!everyone && state[role]!.allowed ? (
            <input
              aria-label={`Condition for ${role}`}
              placeholder="Always (or a condition, such as employeeId == actor.id)"
              value={state[role]!.condition}
              spellCheck={false}
              onChange={(event) => setState((current) => ({ ...current, [role]: { ...current[role]!, condition: event.target.value } }))}
            />
          ) : null}
        </div>
      ))}
      <IncludedRoles roles={included(grant, entity.access[operation])} />
      <div className="form-actions">
        <button type="submit" className="button primary" disabled={workspace.busy}>
          Apply access
        </button>
      </div>
    </form>
  );
}

function TransitionEditor({
  workspace,
  entity,
  transition,
  focus,
}: {
  workspace: Workspace;
  entity: ModelEntity;
  transition: ModelTransition;
  focus: PipelineStep["kind"];
}) {
  const states = entity.workflow?.states ?? [];
  const declared = transition.roles === "everyone" ? [] : (transition.roles ?? []);
  const [roles, setRoles] = useState<string[]>(declared);
  const [everyone, setEveryone] = useState(transition.runners === "everyone");
  const [when, setWhen] = useState(transition.when ?? "");
  const [from, setFrom] = useState<string[]>(transition.from);
  const [to, setTo] = useState(transition.to);
  const [error, setError] = useState<string | null>(null);
  const allRoles = [...new Set([...workspace.model.roles, ...declared])];
  const toggle = (list: string[], value: string, on: boolean) => (on ? [...new Set([...list, value])] : list.filter((item) => item !== value));

  const submit = async (event: FormEvent) => {
    event.preventDefault();
    if (!from.length) return setError("Pick at least one state the transition starts from.");
    if (!to) return setError("Pick the state the transition leads to.");
    setError(null);
    // What the source does not say stays unsaid while it still holds.
    const unsaid = transition.roles === undefined && (workspace.model.closed ? !everyone && roles.length === 0 : everyone);
    await workspace.apply(`Edit transition ${entity.name}.${transition.name}`, [
      {
        op: "setTransition",
        entity: entity.name,
        transition: transition.name,
        from,
        to,
        ...(unsaid ? {} : { roles: everyone ? "everyone" : roles }),
        ...(when.trim() ? { when: when.trim() } : {}),
      },
    ]);
  };

  return (
    <form className="form section" aria-label={`Transition ${transition.name}`} onSubmit={submit}>
      <h3>
        Transition <code>{transition.name}</code>
      </h3>
      <fieldset className={focus === "access" ? "is-focus" : ""}>
        <legend>Roles that may run it</legend>
        <label className="check">
          <input type="checkbox" checked={everyone} onChange={(event) => setEveryone(event.target.checked)} /> Everyone, with or without a role
        </label>
        {allRoles.map((role) => (
          <label key={role} className="check">
            <input type="checkbox" disabled={everyone} checked={!everyone && roles.includes(role)} onChange={(event) => setRoles((list) => toggle(list, role, event.target.checked))} /> {role}
          </label>
        ))}
        {!everyone && roles.length === 0 ? <p className="muted">No role is picked, so nobody may run it.</p> : null}
        <IncludedRoles roles={included(transition.roles, transition.runners)} />
        <label htmlFor="transition-when">Guard</label>
        <input id="transition-when" value={when} placeholder="No guard" spellCheck={false} onChange={(event) => setWhen(event.target.value)} />
      </fieldset>
      <fieldset className={focus === "validate" ? "is-focus" : ""}>
        <legend>Starts from</legend>
        {states.map((state) => (
          <label key={state} className="check">
            <input type="checkbox" checked={from.includes(state)} onChange={(event) => setFrom((list) => toggle(list, state, event.target.checked))} /> {state}
          </label>
        ))}
      </fieldset>
      <fieldset className={focus === "change" ? "is-focus" : ""}>
        <legend>Leads to</legend>
        <select aria-label="Leads to" value={to} onChange={(event) => setTo(event.target.value)}>
          {states.map((state) => (
            <option key={state} value={state}>
              {state}
            </option>
          ))}
        </select>
      </fieldset>
      {error ? (
        <p className="form-error" role="alert">
          {error}
        </p>
      ) : null}
      <div className="form-actions">
        <button type="submit" className="button primary" disabled={workspace.busy}>
          Apply transition
        </button>
      </div>
    </form>
  );
}

const RULE_ID = /^[A-Za-z0-9_-]{1,64}$/;

function RulesEditor({ workspace, entity }: { workspace: Workspace; entity: ModelEntity }) {
  const [editing, setEditing] = useState<string | "new" | null>(null);
  return (
    <section className="section" aria-label="Validation rules">
      <div className="section-head">
        <h3>Rules</h3>
        <button type="button" className="button" disabled={workspace.busy} onClick={() => setEditing("new")}>
          <PlusIcon size={14} /> Add rule
        </button>
      </div>
      {entity.rules.length === 0 && editing !== "new" ? <p className="muted">No rules yet. Column constraints still apply.</p> : null}
      <ul className="rule-list">
        {entity.rules.map((rule) => (
          <li key={rule.id}>
            {editing === rule.id ? (
              <RuleForm workspace={workspace} entity={entity} rule={rule} onDone={() => setEditing(null)} />
            ) : (
              <button type="button" className="rule-card" disabled={!rule.editable} onClick={() => setEditing(rule.id)}>
                <code>{rule.id}</code>
                <span>{rule.message}</span>
                <code className="muted">{rule.check}</code>
                {!rule.editable ? <Tag>source-only</Tag> : null}
              </button>
            )}
          </li>
        ))}
      </ul>
      {editing === "new" ? <RuleForm workspace={workspace} entity={entity} onDone={() => setEditing(null)} /> : null}
    </section>
  );
}

function RuleForm({ workspace, entity, rule, onDone }: { workspace: Workspace; entity: ModelEntity; rule?: ModelRule; onDone: () => void }) {
  const [id, setId] = useState(rule?.id ?? "");
  const [field, setField] = useState(rule?.field ?? "");
  const [check, setCheck] = useState(rule?.check ?? "");
  const [message, setMessage] = useState(rule?.message ?? "");
  const [error, setError] = useState<string | null>(null);
  const [confirm, setConfirm] = useState(false);

  const submit = async (event: FormEvent) => {
    event.preventDefault();
    if (!RULE_ID.test(id)) return setError("The rule id uses letters, digits, dashes, and underscores.");
    if (!rule && entity.rules.some((item) => item.id === id)) return setError(`A rule named ${id} already exists.`);
    if (!check.trim()) return setError("Write the check, such as days <= 20.");
    if (!message.trim()) return setError("Write the message a user sees when the check fails.");
    setError(null);
    const applied = await workspace.apply(`${rule ? "Edit" : "Add"} rule ${entity.name}.${id}`, [
      {
        op: "setEntityRule",
        entity: entity.name,
        rule: { id, ...(field ? { field } : {}), check: check.trim(), message: message.trim() },
      },
    ]);
    if (applied) onDone();
  };

  const remove = async () => {
    if (!rule) return;
    if (!confirm) return setConfirm(true);
    const applied = await workspace.apply(`Delete rule ${entity.name}.${rule.id}`, [{ op: "removeEntityRule", entity: entity.name, rule: rule.id }]);
    if (applied) onDone();
  };

  const prefix = `rule-${rule?.id ?? "new"}`;
  return (
    <form className="form rule-form" aria-label={rule ? `Edit rule ${rule.id}` : "Add a rule"} onSubmit={submit}>
      <div className="form-row">
        <label htmlFor={`${prefix}-id`}>Rule id</label>
        <input id={`${prefix}-id`} value={id} disabled={Boolean(rule)} spellCheck={false} onChange={(event) => setId(event.target.value)} />
      </div>
      <div className="form-row">
        <label htmlFor={`${prefix}-field`}>Shown on column</label>
        <select id={`${prefix}-field`} value={field} onChange={(event) => setField(event.target.value)}>
          <option value="">Whole record</option>
          {entity.fields.map((item) => (
            <option key={item.name} value={item.name}>
              {item.name}
            </option>
          ))}
        </select>
      </div>
      <div className="form-row">
        <label htmlFor={`${prefix}-check`}>Check</label>
        <input id={`${prefix}-check`} value={check} placeholder="days <= 20" spellCheck={false} onChange={(event) => setCheck(event.target.value)} />
      </div>
      <div className="form-row">
        <label htmlFor={`${prefix}-message`}>Message</label>
        <input id={`${prefix}-message`} value={message} placeholder="At most 20 days" onChange={(event) => setMessage(event.target.value)} />
      </div>
      {error ? (
        <p className="form-error" role="alert">
          {error}
        </p>
      ) : null}
      <div className="form-actions">
        <button type="submit" className="button primary" disabled={workspace.busy}>
          {rule ? "Apply rule" : "Add rule"}
        </button>
        <button type="button" className="button" onClick={onDone}>
          Cancel
        </button>
        {rule ? (
          <button type="button" className="button danger" disabled={workspace.busy} onClick={() => void remove()}>
            <TrashIcon size={14} />
            {confirm ? "Confirm delete" : "Delete rule"}
          </button>
        ) : null}
      </div>
    </form>
  );
}
