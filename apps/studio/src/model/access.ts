import type {
  AccessCellInfo,
  AccessDeclaration,
  AccessInfo,
  AccessRowInfo,
  DraftOperation,
  PermissionGrant,
  PermissionOperation,
} from "../../../../packages/studio-server/src/contracts.js";

/**
 * What the Access canvas reads from the matrix of the compiler, and the draft operations it
 * proposes. Nothing here decides who may do what: the answers arrive with the inspection.
 */

export type AccessEntity = AccessInfo["entities"][number];

export const callerName = (caller: string | null): string => caller ?? "No role";

export const rowKey = (row: Pick<AccessRowInfo, "kind" | "name">): string => `${row.kind}:${row.name}`;

export function rowTitle(row: Pick<AccessRowInfo, "kind" | "name">): string {
  if (row.kind === "action") return `Action ${row.name}`;
  if (row.kind === "transition") return `Transition ${row.name}`;
  if (row.kind === "field") {
    const [field, operation] = row.name.split(".");
    return `Field ${field}: ${operation}`;
  }
  return row.name.charAt(0).toUpperCase() + row.name.slice(1);
}

export function cellText(cell: AccessCellInfo): "Yes" | "No" | "If" {
  return cell === 1 ? "Yes" : cell === 0 ? "No" : "If";
}

export function cellSentence(cell: AccessCellInfo): string {
  return cell === 1 ? "Allowed" : cell === 0 ? "Denied" : `Allowed when ${cell}`;
}

/** The roles a role includes, directly or through another. */
export function includedRoles(info: AccessInfo, role: string): string[] {
  const found = new Set<string>();
  const visit = (name: string) => {
    for (const next of info.roles.find((item) => item.name === name)?.includes ?? []) {
      if (next === role || found.has(next)) continue;
      found.add(next);
      visit(next);
    }
  };
  visit(role);
  return [...found];
}

type Entry = true | false | string | { tree: true };

/** The roles a written grant names, with what it says of each. */
export function grantEntries(grant: unknown): Map<string, Entry> {
  if (Array.isArray(grant)) return new Map(grant.filter((role): role is string => typeof role === "string").map((role) => [role, true]));
  if (typeof grant !== "object" || grant === null) return new Map();
  return new Map(
    Object.entries(grant).map(([role, value]) => [
      role,
      value === true || value === "true" ? true : value === false || value === "false" ? false : typeof value === "string" ? value : { tree: true },
    ]),
  );
}

export function declarationPlace(entity: string, row: AccessRowInfo, declared: AccessDeclaration): string {
  const what = declared.of === "roles" ? "the roles of the " + (row.kind === "transition" ? "transition" : "action") : "the permissions";
  if (declared.origin === "trait") return `${what} of trait ${declared.trait}`;
  if (declared.origin === "elsewhere") return "a template or a package";
  return `${what} of ${entity}`;
}

/** Why a caller may or may not, as far as the document says it. */
export function explainCell(info: AccessInfo, entity: string, row: AccessRowInfo, caller: string | null, closed: boolean): string[] {
  const lines: string[] = [];
  for (const declared of row.declared) {
    const place = declarationPlace(entity, row, declared);
    if (declared.origin === "elsewhere") {
      lines.push(`It comes from ${place}. Studio shows it and does not edit it there.`);
      continue;
    }
    if (declared.grant === "everyone") {
      lines.push(`Everyone may, as ${place} say.`);
      continue;
    }
    const entries = grantEntries(declared.grant);
    const own = caller === null ? undefined : entries.get(caller);
    if (own === false) lines.push(`Denied by name in ${place}.`);
    else if (own !== undefined) lines.push(`Named in ${place}.`);
    else {
      const through = caller === null ? [] : includedRoles(info, caller).filter((role) => entries.get(role) !== undefined && entries.get(role) !== false);
      if (through.length) lines.push(`Through the included role ${through.join(", ")}, named in ${place}.`);
      else if (!entries.size) lines.push(`Nobody is named in ${place}.`);
      else lines.push(`Not named in ${place}.`);
    }
  }
  if (!row.declared.some((item) => item.of === "permissions") && row.kind === "operation") {
    lines.push(
      closed
        ? "The model is closed and no permission names a role here, so nobody may."
        : "The model is open and no permission is written for this, so it does not limit anyone.",
    );
  } else if (!row.declared.length) {
    lines.push(closed ? "The model is closed and nothing names a role here, so nobody may." : "The model is open and nothing is written here, so everyone may.");
  }
  if (row.notes.includes("guard")) lines.push("A guard (when) also has to pass.");
  if (row.notes.includes("read-filter")) lines.push("A read filter narrows which records are returned.");
  if (row.notes.includes("deleted-hidden")) lines.push("Deleted records are hidden.");
  if (row.notes.includes("conditions-cannot-list")) lines.push("A list cannot evaluate the condition, so it refuses this caller.");
  return lines;
}

/* Editing */

export interface GrantTarget {
  declared: AccessDeclaration;
  /** Why the grant is shown and not edited. */
  locked?: string;
}

/** What can be changed for a row: each thing the document says, and `permissions` where it says nothing. */
export function grantTargets(row: AccessRowInfo): GrantTarget[] {
  const targets: GrantTarget[] = row.declared.map((declared) => {
    if (declared.origin === "elsewhere") return { declared, locked: "A template or a package declares it. Change it in the source." };
    const tree = [...grantEntries(declared.grant).values()].some((value) => typeof value === "object");
    return tree ? { declared, locked: "A condition here is written as a tree. Change it in the source." } : { declared };
  });
  const operation = row.kind === "operation";
  if (operation && !row.declared.some((item) => item.of === "permissions" || item.origin === "elsewhere")) {
    targets.unshift({ declared: { origin: "entity", of: "permissions" } });
  }
  if ((row.kind === "action" || row.kind === "transition") && !targets.length) targets.push({ declared: { origin: "entity", of: "roles" } });
  return targets;
}

export type Choice = { kind: "none" } | { kind: "allowed" } | { kind: "when"; condition: string };

export function currentChoice(grant: unknown, role: string): Choice | { kind: "denied" } {
  const entry = grantEntries(grant).get(role);
  if (entry === undefined || typeof entry === "object") return { kind: "none" };
  if (entry === false) return { kind: "denied" };
  return entry === true ? { kind: "allowed" } : { kind: "when", condition: entry };
}

/**
 * The grant with what is chosen for one role, and every other entry as it was. A list stays a
 * list until a condition needs a map, and `true` stands for "always".
 */
export function nextGrant(grant: unknown, role: string, choice: Choice): PermissionGrant {
  const entries = grantEntries(grant);
  if (choice.kind === "none") entries.delete(role);
  else entries.set(role, choice.kind === "allowed" || !choice.condition.trim() ? true : choice.condition.trim());
  const wasMap = typeof grant === "object" && grant !== null && !Array.isArray(grant);
  if (!entries.size) return [];
  if (!wasMap && [...entries.values()].every((value) => value === true)) return [...entries.keys()];
  return Object.fromEntries([...entries].map(([name, value]) => [name, String(value)]));
}

/** What a change does beyond the one role, which the author confirms before it is applied. */
export function grantWarning(grant: unknown, next: PermissionGrant, role: string, closed: boolean): string | null {
  if (grant === "everyone") return `Everyone may now. Afterwards only the named roles may: ${role}.`;
  const named = Array.isArray(next) ? next.length : typeof next === "string" ? 1 : Object.keys(next).length;
  if (grant === undefined && !closed && named) return `Nothing is written here, so everyone may now. Afterwards only the named roles may: ${role}.`;
  if (!named) return "No role is left, so nobody may.";
  return null;
}

/** The draft operation that writes a grant where a declaration stands. */
export function grantOperation(entity: string, row: AccessRowInfo, declared: AccessDeclaration, grant: PermissionGrant): DraftOperation {
  if (declared.of === "roles") {
    const action = row.kind !== "transition";
    // The roles of an action declared as an operation stand under that operation's row.
    return {
      op: "setRunRoles",
      entity,
      kind: action ? "action" : "transition",
      name: row.name,
      roles: Array.isArray(grant) || grant === "everyone" ? grant : Object.keys(grant),
    };
  }
  if (row.kind === "field") {
    const [field = "", operation = ""] = row.name.split(".");
    const owner = declared.trait === undefined ? { entity } : { trait: declared.trait };
    return { op: "setFieldPermission", ...owner, field, operation: operation as "create" | "read" | "update", grant };
  }
  const operation = row.name as PermissionOperation;
  return declared.trait === undefined
    ? { op: "setEntityPermission", entity, operation, grant }
    : { op: "setTraitPermission", trait: declared.trait, operation, grant };
}

/* Filtering and comparing */

const matches = (text: string, query: string) => text.toLowerCase().includes(query.trim().toLowerCase());

export const filterEntities = (info: AccessInfo, query: string): AccessEntity[] =>
  info.entities.filter((entity) => matches(entity.name, query));

/** The columns shown, as indexes into the cells. "No role" stays beside any role that is looked for. */
export function filterCallers(info: AccessInfo, query: string): number[] {
  return info.callers.flatMap((caller, index) => (caller === null || matches(caller, query) ? [index] : []));
}

export interface AccessChange {
  entity: string;
  row: string;
  caller: string;
  before: string;
  after: string;
}

/** Where two matrices answer differently. A row or a caller that only one has counts as denied in the other. */
export function diffAccess(before: AccessInfo, after: AccessInfo): AccessChange[] {
  const answers = (info: AccessInfo) => {
    const map = new Map<string, { entity: string; row: string; caller: string; answer: string }>();
    for (const entity of info.entities) {
      for (const row of entity.rows) {
        row.cells.forEach((cell, index) => {
          const caller = callerName(info.callers[index] ?? null);
          map.set(JSON.stringify([entity.name, rowKey(row), caller]), { entity: entity.name, row: rowTitle(row), caller, answer: cellSentence(cell) });
        });
      }
    }
    return map;
  };
  const old = answers(before);
  const next = answers(after);
  const denied = cellSentence(0);
  return [...new Set([...old.keys(), ...next.keys()])].flatMap((key) => {
    const found = (next.get(key) ?? old.get(key))!;
    const was = old.get(key)?.answer ?? denied;
    const is = next.get(key)?.answer ?? denied;
    return was === is ? [] : [{ entity: found.entity, row: found.row, caller: found.caller, before: was, after: is }];
  });
}
