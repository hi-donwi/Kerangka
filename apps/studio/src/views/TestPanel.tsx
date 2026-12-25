import { useState, type FormEvent } from "react";
import { PlayIcon } from "../icons";
import type { Endpoint } from "../model/endpoints";
import type { ModelEntity } from "../model/source";
import { runScenarioRequest } from "../studio-api";
import { Tag } from "../ui";
import type { Workspace } from "./workspace";

interface ScenarioOutcome {
  ok: boolean;
  record?: Record<string, unknown>;
  error?: string;
  code?: string;
  events: unknown[];
  diagnostics: Array<{ message: string }>;
}

/** A starting record for a test run: synthetic data when there is some, then the model's defaults. */
function sampleRecord(workspace: Workspace, entity: ModelEntity | undefined, endpoint: Endpoint): Record<string, unknown> {
  const synthetic = workspace.inspection?.synthetic[endpoint.entity]?.[0];
  const record: Record<string, unknown> = synthetic ? { ...synthetic } : {};
  if (!synthetic && entity) {
    for (const field of entity.fields) {
      if (field.computed) continue;
      const definition = field.definition;
      if (definition.default !== undefined) record[field.name] = definition.default;
      else if (definition.type === "enum") record[field.name] = definition.values?.[0] ?? "";
      else if (["int", "integer", "decimal", "float"].includes(definition.type)) record[field.name] = definition.min ?? 1;
      else if (definition.type === "bool" || definition.type === "boolean") record[field.name] = false;
      else record[field.name] = `sample-${field.name}`;
    }
  }
  const transition = entity?.workflow?.transitions.find((item) => item.name === endpoint.operation);
  const stateField = entity?.workflow?.field;
  if (transition && stateField && transition.from[0]) record[stateField] = transition.from[0];
  return record;
}

/**
 * Run one transition or action against the engine, on the draft as it is now.
 *
 * The run uses synthetic records and never touches a database. It answers what the
 * engine would do for this actor and this record.
 */
export function TestPanel({ workspace, endpoint, entity }: { workspace: Workspace; endpoint: Endpoint; entity: ModelEntity | undefined }) {
  const runnable = endpoint.kind === "action" && Boolean(endpoint.operation);
  const transition = entity?.workflow?.transitions.find((item) => item.name === endpoint.operation);
  const [role, setRole] = useState((transition && transition.runners !== "everyone" ? transition.runners[0] : undefined) ?? workspace.model.roles[0] ?? "");
  const [actorId, setActorId] = useState(() => {
    const record = sampleRecord(workspace, entity, endpoint);
    const owner = Object.entries(record).find(([key]) => /Id$/.test(key) && key !== "id");
    return typeof owner?.[1] === "string" ? owner[1] : "user-1";
  });
  const [recordText, setRecordText] = useState(() => JSON.stringify(sampleRecord(workspace, entity, endpoint), null, 2));
  const [outcome, setOutcome] = useState<ScenarioOutcome | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [running, setRunning] = useState(false);

  if (!runnable) {
    return (
      <section className="test-panel" aria-label="Test this endpoint">
        <h2>Test</h2>
        <p className="muted">Test runs on transition and action endpoints in this version.</p>
      </section>
    );
  }

  const run = async (event: FormEvent) => {
    event.preventDefault();
    let record: unknown;
    try {
      record = JSON.parse(recordText);
    } catch {
      setError("The record is not valid JSON.");
      return;
    }
    if (typeof record !== "object" || record === null || Array.isArray(record)) {
      setError("The record must be a JSON object.");
      return;
    }
    setError(null);
    setRunning(true);
    try {
      const result = (await runScenarioRequest(workspace.token, {
        source: workspace.sourceText,
        entity: endpoint.entity,
        operation: endpoint.operation!,
        record: record as Record<string, unknown>,
        actor: { id: actorId, roles: role ? [role] : [] },
      })) as ScenarioOutcome;
      setOutcome(result);
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : "The test could not run.");
    } finally {
      setRunning(false);
    }
  };

  const stateField = entity?.workflow?.field;
  let before: unknown;
  try {
    before = stateField ? (JSON.parse(recordText) as Record<string, unknown>)[stateField] : undefined;
  } catch {
    before = undefined;
  }
  return (
    <section className="test-panel" aria-label="Test this endpoint">
      <form className="test-form" aria-label={`Test ${endpoint.operation}`} onSubmit={run}>
        <div className="test-controls">
          <h2>Test</h2>
          <label>
            Role
            <select value={role} onChange={(event) => setRole(event.target.value)}>
              {workspace.model.roles.map((item) => (
                <option key={item} value={item}>
                  {item}
                </option>
              ))}
            </select>
          </label>
          <label>
            Actor id
            <input value={actorId} spellCheck={false} onChange={(event) => setActorId(event.target.value)} />
          </label>
          <button type="submit" className="button primary" disabled={running}>
            <PlayIcon size={14} /> Run {endpoint.operation}
          </button>
        </div>
        <label className="test-record">
          Record
          <textarea value={recordText} rows={6} spellCheck={false} onChange={(event) => setRecordText(event.target.value)} />
        </label>
      </form>
      {error ? (
        <p className="form-error" role="alert">
          {error}
        </p>
      ) : null}
      {outcome ? (
        <div className={`test-result ${outcome.ok ? "is-pass" : "is-fail"}`} role="status" aria-label="Test result">
          {outcome.ok ? <Tag tone="teal">PASS</Tag> : <Tag tone="red">FAIL</Tag>}
          {outcome.ok ? (
            <span>
              {stateField ? `${stateField}: ${String(before)} to ${String(outcome.record?.[stateField])}` : "The operation ran."}
            </span>
          ) : (
            <span>
              Refused: <code>{outcome.code ?? outcome.error ?? "error"}</code>
              {outcome.diagnostics[0] ? ` ${outcome.diagnostics[0].message}` : ""}
            </span>
          )}
          {outcome.events.length ? <span className="muted">{outcome.events.length} events</span> : null}
        </div>
      ) : null}
    </section>
  );
}
