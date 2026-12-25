import { useEffect, useMemo, useState, type FormEvent } from "react";
import type { AccessInfo } from "../../../../packages/studio-server/src/contracts.js";
import { blockingUsages, findUsages, type Usage } from "../../../../packages/studio-server/src/usages.js";
import { PlusIcon, TrashIcon } from "../icons";
import { diffAccess, type AccessChange } from "../model/access";
import { PanelHeader, Tag, count } from "../ui";
import { Usages, type UsageItem } from "./Usages";
import type { Workspace } from "./workspace";

/** Every place of the JSON sources that names a role. */
function roleUsages(workspace: Workspace, role: string): Usage[] {
  return Object.entries(workspace.sources).flatMap(([path, source]) => {
    if (source.format !== "json" || (path !== workspace.entry && !path.endsWith(".uidl.json"))) return [];
    try {
      return findUsages(JSON.parse(source.text), { kind: "role", name: role }, path);
    } catch {
      return [];
    }
  });
}

export function RolePanel({
  workspace,
  info,
  role,
  reason,
  onRole,
  onPlace,
}: {
  workspace: Workspace;
  info: AccessInfo;
  role: string | null;
  reason: string | null;
  onRole: (role: string | null) => void;
  onPlace: (usage: Usage) => void;
}) {
  if (role !== null && info.callers.includes(role)) {
    return <RoleEditor key={role} workspace={workspace} info={info} role={role} reason={reason} onRole={onRole} onPlace={onPlace} />;
  }
  return (
    <>
      <PanelHeader eyebrow="Access" title="Roles" />
      <div className="panel-body">
        {reason ? <p className="callout-warn">{reason}</p> : null}
        {info.callers.length === 1 ? <p className="muted">The model declares no roles yet.</p> : null}
        <ul className="plain-list role-list">
          {info.callers.map((name) => {
            if (name === null) return null;
            const declared = info.roles.find((item) => item.name === name);
            return (
              <li key={name}>
                <button type="button" className="link-button" onClick={() => onRole(name)}>
                  {name}
                </button>
                {declared ? null : <Tag tone="orange">NOT DECLARED</Tag>}
                {declared?.description ? <span>{declared.description}</span> : null}
                {declared?.includes.length ? <span className="muted">Includes {declared.includes.join(", ")}</span> : null}
              </li>
            );
          })}
        </ul>
        {reason ? null : <AddRole workspace={workspace} info={info} onRole={onRole} />}
        <AccessMode workspace={workspace} info={info} reason={reason} />
      </div>
    </>
  );
}

function Includes({ info, role, value, onChange }: { info: AccessInfo; role?: string; value: string[]; onChange: (next: string[]) => void }) {
  const others = info.roles.filter((item) => item.name !== role);
  if (!others.length) return null;
  return (
    <fieldset className="choices">
      <legend>Includes</legend>
      {others.map((item) => (
        <label key={item.name} className="check">
          <input
            type="checkbox"
            checked={value.includes(item.name)}
            onChange={(event) => onChange(event.target.checked ? [...value, item.name] : value.filter((name) => name !== item.name))}
          />{" "}
          {item.name}
        </label>
      ))}
    </fieldset>
  );
}

function AddRole({ workspace, info, onRole }: { workspace: Workspace; info: AccessInfo; onRole: (role: string) => void }) {
  const [name, setName] = useState("");
  const [description, setDescription] = useState("");
  const [includes, setIncludes] = useState<string[]>([]);
  const submit = async (event: FormEvent) => {
    event.preventDefault();
    const role = name.trim();
    const applied = await workspace.apply(`Add role ${role}`, [
      { op: "addRole", role, ...(description.trim() ? { description: description.trim() } : {}), ...(includes.length ? { includes } : {}) },
    ]);
    if (applied) onRole(role);
  };
  return (
    <form className="form section" aria-label="Add a role" onSubmit={submit}>
      <h3>Add a role</h3>
      <label className="form-row">
        <span>Name</span>
        <input value={name} onChange={(event) => setName(event.target.value)} spellCheck={false} />
      </label>
      <label className="form-row">
        <span>Description</span>
        <input value={description} onChange={(event) => setDescription(event.target.value)} />
      </label>
      <Includes info={info} value={includes} onChange={setIncludes} />
      <div className="form-actions">
        <button type="submit" className="button primary" disabled={workspace.busy || !name.trim()}>
          <PlusIcon size={14} /> Add role
        </button>
      </div>
    </form>
  );
}

function RoleEditor({
  workspace,
  info,
  role,
  reason,
  onRole,
  onPlace,
}: {
  workspace: Workspace;
  info: AccessInfo;
  role: string;
  reason: string | null;
  onRole: (role: string | null) => void;
  onPlace: (usage: Usage) => void;
}) {
  const declared = info.roles.find((item) => item.name === role);
  const [description, setDescription] = useState(declared?.description ?? "");
  const [includes, setIncludes] = useState(declared?.includes ?? []);
  const [name, setName] = useState(role);
  const [confirmed, setConfirmed] = useState(false);
  useEffect(() => {
    setDescription(declared?.description ?? "");
    setIncludes(declared?.includes ?? []);
    setConfirmed(false);
  }, [declared?.description, declared?.includes.join(",")]);

  const usages = useMemo(() => roleUsages(workspace, role), [workspace.sources, workspace.entry, role]);
  const blocking = blockingUsages(usages);
  const items: UsageItem[] = usages.map((usage) => ({
    key: `${usage.source}${usage.pointer}`,
    label: usage.label,
    where: `${usage.source} ${usage.pointer}`,
    ...(blocking.includes(usage) ? { detail: "Change this first: a delete cannot rewrite it." } : usage.removal ? { detail: `On delete: ${usage.removal}` } : {}),
    onOpen: () => onPlace(usage),
  }));

  const saveDetails = async (event: FormEvent) => {
    event.preventDefault();
    await workspace.apply(`Edit role ${role}`, [{ op: "setRole", role, description, includes }]);
  };
  const rename = async (event: FormEvent) => {
    event.preventDefault();
    const to = name.trim();
    if (await workspace.apply(`Rename role ${role} to ${to}`, [{ op: "renameRole", role, to }])) onRole(to);
  };
  const remove = async () => {
    if (await workspace.apply(`Delete role ${role}`, [{ op: "deleteRole", role, ...(usages.length ? { remove: true } : {}) }])) onRole(null);
  };
  const same = description === (declared?.description ?? "") && includes.join() === (declared?.includes ?? []).join();

  return (
    <>
      <PanelHeader eyebrow="Role" title={role}>
        <button type="button" className="button" onClick={() => onRole(null)}>
          Roles
        </button>
      </PanelHeader>
      <div className="panel-body">
        {reason ? <p className="callout-warn">{reason}</p> : null}
        {!declared ? <p className="muted">The model names this role and does not declare it.</p> : null}
        {!declared || reason ? (
          <>
            {declared?.description ? <p>{declared.description}</p> : null}
            {declared?.includes.length ? <p className="muted">Includes {declared.includes.join(", ")}</p> : null}
          </>
        ) : (
          <form className="form section" aria-label={`Details of ${role}`} onSubmit={saveDetails}>
            <label className="form-row">
              <span>Description</span>
              <input value={description} onChange={(event) => setDescription(event.target.value)} />
            </label>
            <Includes info={info} role={role} value={includes} onChange={setIncludes} />
            <div className="form-actions">
              <button type="submit" className="button primary" disabled={workspace.busy || same}>
                Apply
              </button>
            </div>
          </form>
        )}
        <section className="section">
          <h3>Used in</h3>
          <Usages name={role} items={items} />
        </section>
        {reason ? null : (
          <>
            <form className="form section" aria-label={`Rename ${role}`} onSubmit={rename}>
              <h3>Rename</h3>
              <label className="form-row">
                <span>New name</span>
                <input value={name} onChange={(event) => setName(event.target.value)} spellCheck={false} />
              </label>
              <p className="muted">Renaming changes the declaration and {count(usages.length, "place")} listed above, as one change.</p>
              <div className="form-actions">
                <button type="submit" className="button" disabled={workspace.busy || !name.trim() || name.trim() === role}>
                  Rename role
                </button>
              </div>
            </form>
            <section className="section">
              <h3>Delete</h3>
              {blocking.length ? (
                <p className="muted">{count(blocking.length, "condition names", "conditions name")} this role. Change them first.</p>
              ) : usages.length ? (
                <label className="check">
                  <input type="checkbox" checked={confirmed} onChange={(event) => setConfirmed(event.target.checked)} /> Remove it from{" "}
                  {count(usages.length, "place")} as well
                </label>
              ) : null}
              <div className="form-actions">
                <button
                  type="button"
                  className="button danger"
                  disabled={workspace.busy || blocking.length > 0 || (usages.length > 0 && !confirmed)}
                  onClick={() => void remove()}
                >
                  <TrashIcon size={14} /> Delete role
                </button>
              </div>
            </section>
          </>
        )}
      </div>
    </>
  );
}

const SHOWN_CHANGES = 100;

/** Open or closed, with what the switch changes shown first: the difference of the two matrices. */
function AccessMode({ workspace, info, reason }: { workspace: Workspace; info: AccessInfo; reason: string | null }) {
  const closed = workspace.model.closed;
  const [preview, setPreview] = useState<{ revision: string; changes: AccessChange[] } | null>(null);
  const [problem, setProblem] = useState<string | null>(null);
  const shown = preview?.revision === workspace.revision ? preview : null;
  const operation = { op: "setAccessMode" as const, closed: !closed };

  const look = async () => {
    setProblem(null);
    try {
      const next = await workspace.preview([operation]);
      if (!next.applied.length || !next.inspection?.access) {
        setProblem(next.diagnostics.find((item) => item.severity === "error")?.message ?? "The change cannot be shown.");
      } else setPreview({ revision: workspace.revision, changes: diffAccess(info, next.inspection.access) });
    } catch (error) {
      setProblem(error instanceof Error ? error.message : "The change cannot be shown.");
    }
  };

  return (
    <section className="section" aria-label="Access mode">
      <h3>Access mode: {closed ? "closed" : "open"}</h3>
      <p className="muted">
        {closed ? "Nobody may do what no permission names." : "Everyone may do what no permission limits."}
      </p>
      {reason ? null : (
        <button type="button" className="button" disabled={workspace.busy} onClick={() => void look()}>
          Show what {closed ? "opening" : "closing"} changes
        </button>
      )}
      {problem ? <p className="form-error" role="alert">{problem}</p> : null}
      {shown && !reason ? (
        <div role="status">
          <p>{count(shown.changes.length, "answer changes", "answers change")}.</p>
          <ul className="plain-list usage-list">
            {shown.changes.slice(0, SHOWN_CHANGES).map((change) => (
              <li key={`${change.entity}-${change.row}-${change.caller}`}>
                <span>
                  {change.entity}: {change.row}, {change.caller}
                </span>
                <span className="muted">
                  {change.before}, then {change.after}
                </span>
              </li>
            ))}
          </ul>
          {shown.changes.length > SHOWN_CHANGES ? <p className="muted">The first {SHOWN_CHANGES} are listed.</p> : null}
          <button
            type="button"
            className="button primary"
            disabled={workspace.busy}
            onClick={() => void workspace.apply(closed ? "Open the model" : "Close the model", [operation])}
          >
            {closed ? "Open the model" : "Close the model"}
          </button>
        </div>
      ) : null}
    </section>
  );
}
