import { useEffect, useRef, useState, type KeyboardEvent } from "react";
import type { AccessInfo } from "../../../../packages/studio-server/src/contracts.js";
import type { Usage } from "../../../../packages/studio-server/src/usages.js";
import { ArrowIcon, CheckIcon, CloseIcon, DownIcon, RuleIcon } from "../icons";
import { callerName, cellSentence, cellText, filterCallers, filterEntities, rowKey, rowTitle } from "../model/access";
import { Empty, count } from "../ui";
import { CellInspector } from "./AccessInspector";
import { RolePanel } from "./RolePanel";
import type { Workspace } from "./workspace";

interface Selected {
  entity: string;
  row: string;
  caller: number;
}

/** Above this many entities they start folded, so the page stays quick. */
const UNFOLDED = 8;

/** Rows down and cells to the right for each key that moves in the matrix. */
const STEPS: Record<string, (width: number) => [number, number]> = {
  ArrowUp: () => [-1, 0],
  ArrowDown: () => [1, 0],
  ArrowLeft: () => [0, -1],
  ArrowRight: () => [0, 1],
  Home: (width) => [0, -width],
  End: (width) => [0, width],
};

export function AccessView({ workspace }: { workspace: Workspace }) {
  const info = workspace.inspection?.access;
  if (!info) {
    return (
      <Empty title="No access matrix">
        <p>The matrix comes from the compiler, and there is none for this project. The problems list says why.</p>
      </Empty>
    );
  }
  return <Matrix workspace={workspace} info={info} />;
}

function editReason(workspace: Workspace): string | null {
  if (!workspace.canEdit) return "This model is source-only here, so access is shown and not edited.";
  if (!workspace.writable) return "This session is read-only. Start Studio with --studio-writable to edit access.";
  return null;
}

function Matrix({ workspace, info }: { workspace: Workspace; info: AccessInfo }) {
  const [entityQuery, setEntityQuery] = useState("");
  const [roleQuery, setRoleQuery] = useState("");
  const [toggled, setToggled] = useState<ReadonlySet<string>>(new Set());
  const [selected, setSelected] = useState<Selected | null>(null);
  const [role, setRole] = useState<string | null>(null);
  const [active, setActive] = useState("");
  const [reveal, setReveal] = useState<string | null>(null);
  const table = useRef<HTMLTableElement>(null);

  const entities = filterEntities(info, entityQuery);
  const columns = filterCallers(info, roleQuery);
  const startsOpen = info.entities.length <= UNFOLDED;
  const isOpen = (name: string) => toggled.has(name) !== startsOpen;
  const setOpen = (names: string[], open: boolean) =>
    setToggled((value) => {
      const next = new Set(value);
      for (const name of names) {
        if (open === startsOpen) next.delete(name);
        else next.add(name);
      }
      return next;
    });

  const firstOpen = entities.find((entity) => isOpen(entity.name) && entity.rows.length);
  const ids = new Set(
    entities.flatMap((entity) =>
      isOpen(entity.name) ? entity.rows.flatMap((row) => columns.map((caller) => JSON.stringify([entity.name, rowKey(row), caller]))) : [],
    ),
  );
  // One cell takes the tab key; the arrows move from it.
  const tabStop = ids.has(active) ? active : firstOpen ? JSON.stringify([firstOpen.name, rowKey(firstOpen.rows[0]!), columns[0]]) : "";

  useEffect(() => {
    if (!reveal) return;
    const cell = [...(table.current?.querySelectorAll<HTMLButtonElement>("button[data-cell]") ?? [])].find((item) => item.dataset.cell === reveal);
    cell?.scrollIntoView({ block: "center", inline: "center" });
    cell?.focus();
    setReveal(null);
  }, [reveal]);

  const move = (event: KeyboardEvent<HTMLTableElement>) => {
    const target = event.target as HTMLElement;
    if (!target.dataset.cell) return;
    const rows = [...table.current!.querySelectorAll<HTMLTableRowElement>("tr[data-cells]")];
    const line = rows.indexOf(target.closest("tr")!);
    const cells = [...rows[line]!.querySelectorAll<HTMLButtonElement>("button[data-cell]")];
    const at = cells.indexOf(target as HTMLButtonElement);
    const [down, right] = STEPS[event.key]?.(cells.length) ?? [0, 0];
    if (!down && !right) return;
    event.preventDefault();
    const next = rows[Math.max(0, Math.min(rows.length - 1, line + down))]!.querySelectorAll<HTMLButtonElement>("button[data-cell]");
    next[Math.max(0, Math.min(next.length - 1, at + right))]?.focus();
  };

  // A place of a role: its row here where the matrix has one, and otherwise the canvas that shows it.
  const openPlace = (usage: Usage) => {
    const { entity: owner, trait, row, navigation } = usage.place;
    const entity = info.entities.find((item) =>
      owner !== undefined ? item.name === owner : item.rows.some((found) => found.declared.some((declared) => declared.trait === trait)),
    );
    const found = row ? entity?.rows.find((item) => item.kind === row.kind && item.name === row.name) : undefined;
    const caller = role === null ? -1 : info.callers.indexOf(role);
    if (entity && found && caller >= 0) {
      setEntityQuery("");
      setRoleQuery("");
      setOpen([entity.name], true);
      setSelected({ entity: entity.name, row: rowKey(found), caller });
      setReveal(JSON.stringify([entity.name, rowKey(found), caller]));
    } else if (owner !== undefined) workspace.open("data", { entity: owner });
    else if (navigation || usage.source !== workspace.entry || usage.segments[0] === "views") workspace.open("frontend", {});
    else if (usage.segments[0] === "policies" || usage.segments[0] === "schedules") workspace.open("automations", {});
    else workspace.open("map", {});
  };

  const chosen = selected ? info.entities.find((item) => item.name === selected.entity)?.rows.find((item) => rowKey(item) === selected.row) : undefined;
  const reason = editReason(workspace);

  return (
    <div className="view view-split view-access">
      <section className="canvas-panel" aria-label="Access matrix">
        <header className="canvas-head">
          <div>
            <p className="eyebrow">Access</p>
            <h1>Who may do what</h1>
            <p className="muted">
              {count(info.entities.length, "entity", "entities")}, {count(info.callers.length - 1, "role")}. The model is{" "}
              {workspace.model.closed ? "closed" : "open"}.
            </p>
          </div>
          <div className="canvas-tools">
            <label className="filter">
              <span>Entity</span>
              <input type="search" value={entityQuery} onChange={(event) => setEntityQuery(event.target.value)} />
            </label>
            <label className="filter">
              <span>Role</span>
              <input type="search" value={roleQuery} onChange={(event) => setRoleQuery(event.target.value)} />
            </label>
            <button type="button" className="button" onClick={() => setOpen(info.entities.map((item) => item.name), true)}>
              Unfold all
            </button>
            <button type="button" className="button" onClick={() => setOpen(info.entities.map((item) => item.name), false)}>
              Fold all
            </button>
          </div>
        </header>
        <div className="matrix-scroll">
          {entities.length === 0 ? (
            <Empty title="No entity matches" />
          ) : (
            <table className="matrix" ref={table} onKeyDown={move}>
              <caption className="visually-hidden">Access of each role to each entity. Arrow keys move between cells.</caption>
              <thead>
                <tr>
                  <th scope="col">Entity and operation</th>
                  {columns.map((index) => {
                    const caller = info.callers[index] ?? null;
                    return (
                      <th key={index} scope="col">
                        {caller === null ? (
                          callerName(caller)
                        ) : (
                          <button
                            type="button"
                            className="link-button"
                            onClick={() => {
                              setSelected(null);
                              setRole(caller);
                            }}
                          >
                            {caller}
                          </button>
                        )}
                      </th>
                    );
                  })}
                </tr>
              </thead>
              {entities.map((entity) => (
                <tbody key={entity.name}>
                  <tr className="matrix-entity">
                    <th scope="rowgroup">
                      <button type="button" aria-expanded={isOpen(entity.name)} onClick={() => setOpen([entity.name], !isOpen(entity.name))}>
                        {isOpen(entity.name) ? <DownIcon size={14} /> : <ArrowIcon size={14} />}
                        {entity.name}
                      </button>
                    </th>
                    <td colSpan={columns.length} />
                  </tr>
                  {isOpen(entity.name)
                    ? entity.rows.map((row) => (
                          <tr key={rowKey(row)} data-cells>
                            <th scope="row">{rowTitle(row)}</th>
                            {columns.map((index) => {
                              const cell = row.cells[index] ?? 0;
                              const id = JSON.stringify([entity.name, rowKey(row), index]);
                              const current = selected?.entity === entity.name && selected.row === rowKey(row) && selected.caller === index;
                              return (
                                <td key={index}>
                                  <button
                                    type="button"
                                    className={`cell cell-${cellText(cell).toLowerCase()}`}
                                    data-cell={id}
                                    tabIndex={id === tabStop ? 0 : -1}
                                    aria-pressed={current}
                                    aria-label={`${entity.name}, ${rowTitle(row)}, ${callerName(info.callers[index] ?? null)}: ${cellSentence(cell)}`}
                                    onFocus={() => setActive(id)}
                                    onClick={() => setSelected({ entity: entity.name, row: rowKey(row), caller: index })}
                                  >
                                    {cell === 1 ? <CheckIcon size={14} /> : cell === 0 ? <CloseIcon size={14} /> : <RuleIcon size={14} />}
                                    <span>{cellText(cell)}</span>
                                    {typeof cell === "string" ? <span className="cell-tip">when {cell}</span> : null}
                                  </button>
                                </td>
                              );
                            })}
                          </tr>
                      ))
                    : null}
                </tbody>
              ))}
            </table>
          )}
        </div>
      </section>
      <aside className="inspector" aria-label="Access inspector">
        {selected && chosen ? (
          <CellInspector
            workspace={workspace}
            info={info}
            entity={selected.entity}
            row={chosen}
            index={selected.caller}
            reason={reason}
            onBack={() => {
              setSelected(null);
              setRole(null);
            }}
          />
        ) : (
          <RolePanel workspace={workspace} info={info} role={role} reason={reason} onRole={setRole} onPlace={openPlace} />
        )}
      </aside>
    </div>
  );
}
