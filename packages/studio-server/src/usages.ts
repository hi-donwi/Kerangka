/**
 * Where a name is used in a source document.
 *
 * It reads a parsed document and changes nothing, so the server and the page share it: the
 * page lists the places before a rename or a delete, and the server edits the same places.
 * `findUsages` takes any named thing; a new kind of name adds one finder to `FINDERS`.
 */

import { compileExpression, Lexer, type ExprNode } from "@kerangka/k1";

export type Segments = (string | number)[];

/** A part of the model that Studio has a place for. */
export interface UsagePlace {
  entity?: string;
  trait?: string;
  row?: { kind: "operation" | "field" | "action" | "transition"; name: string };
  navigation?: true;
}

export interface Usage {
  /** The source file. */
  source: string;
  /** The JSON pointer of the place in that file. */
  pointer: string;
  segments: Segments;
  /** What holds the name there: a key of a map, an item of a list, a text, or a literal of a tree. */
  at: "key" | "item" | "expression" | "value" | "literal";
  /** The place in words. */
  label: string;
  /** What removing the name from here does. Absent where it cannot be removed without rewriting the place. */
  removal?: string;
  place: UsagePlace;
}

/** A declared name of the model that other places refer to. */
export interface NamedThing {
  kind: "role";
  name: string;
}

type Json = Record<string, unknown>;

export const isRecord = (value: unknown): value is Json => typeof value === "object" && value !== null && !Array.isArray(value);

export const jsonPointer = (segments: Segments): string =>
  segments.map((part) => `/${String(part).replace(/~/g, "~0").replace(/\//g, "~1")}`).join("");

/** Call `visit` for every value of a document, with its path and the values above it. */
export function walkDocument(
  value: unknown,
  visit: (value: unknown, segments: Segments, above: unknown[]) => void,
  segments: Segments = [],
  above: unknown[] = [],
): void {
  visit(value, segments, above);
  if (typeof value !== "object" || value === null || segments.length > 40) return;
  const entries: [string | number, unknown][] = Array.isArray(value) ? value.map((item, index) => [index, item]) : Object.entries(value);
  for (const [key, child] of entries) walkDocument(child, visit, [...segments, key], [...above, value]);
}

/** The entity, trait and row that a path lies in. */
export function placeOf(segments: Segments): UsagePlace {
  const [root, name, ...rest] = segments.map(String);
  if (root === "navigation") return { navigation: true };
  if ((root !== "entities" && root !== "traits") || name === undefined) return {};
  const place: UsagePlace = root === "entities" ? { entity: name } : { trait: name };
  const [part, first, second, third] = rest;
  if (part === "permissions" && first) place.row = { kind: "operation", name: first };
  else if (part === "fields" && first && second === "permissions" && third) place.row = { kind: "field", name: `${first}.${third}` };
  else if (part === "actions" && first) place.row = { kind: "action", name: first };
  else if (part === "workflow" && first === "transitions" && second) place.row = { kind: "transition", name: second };
  return place;
}

/** A path in words, such as `Invoice: who may update`. */
export function describePath(segments: Segments): string {
  const [root, name, ...rest] = segments.map(String);
  const place = placeOf(segments);
  const owner = place.entity ?? (place.trait === undefined ? undefined : `Trait ${place.trait}`);
  if (owner !== undefined) {
    const row = place.row;
    const last = rest[rest.length - 1];
    if (row?.kind === "operation") return `${owner}: who may ${row.name}`;
    if (row?.kind === "field") {
      const [field, operation] = row.name.split(".");
      return `${owner}.${field}: who may ${operation}`;
    }
    if (row) return `${owner}: ${last === "when" ? "guard of " : ""}${row.kind} ${row.name}`;
    return `${owner}: ${rest.join(" ")}`;
  }
  return [root, name, ...rest].filter((part) => part !== undefined).join(" ");
}

/* Roles */

const ROLE_BINDS = new Set(["actor.roles", "user.roles"]);
/** Words for a person, which no engine reads. */
const PROSE = new Set(["description", "message", "label", "title"]);
/** A template argument that names roles by the name of its parameter. */
const ROLE_PARAMETER = /(?:roles?|readers|writers)$/i;
const MARKER = "__kerangka_role__";

const isRoles = (node: unknown): boolean =>
  (isRecord(node) && typeof node.$bind === "string" && ROLE_BINDS.has(node.$bind)) ||
  (Array.isArray(node) && node.length === 2 && (node[0] === "actor" || node[0] === "user") && node[1] === "roles");

const literalOf = (node: unknown): unknown => {
  if (isRecord(node) && "literal" in node) return node.literal;
  return Array.isArray(node) && node[0] === "literal" ? node[1] : undefined;
};

/** Whether a tree asks the roles of the caller for `role`. */
function asksFor(node: ExprNode, role: string): boolean {
  if (!("$expr" in node)) return false;
  if (node.args.some(isRoles) && node.args.some((argument) => literalOf(argument) === role)) return true;
  return node.args.some((argument) => asksFor(argument, role));
}

/**
 * The text with each literal that asks for `role` replaced by `next`, or undefined when no
 * literal of it does. The parser decides, so a field or a word of the same name stays.
 */
export function rewriteRoleExpression(text: string, role: string, next: string): string | undefined {
  if (!/\broles\b/.test(text)) return undefined;
  // A field may be written as `type = expression`.
  const shorthand = text.indexOf(" = ");
  for (const start of shorthand < 0 ? [0] : [0, shorthand + 3]) {
    const expression = text.slice(start);
    let spans: { start: number; end: number }[];
    try {
      compileExpression(expression);
      spans = new Lexer(expression)
        .tokenize()
        .filter((token) => token.type === "STRING" && token.literalValue === role)
        .map((token) => ({ start: token.start.offset, end: token.end.offset }))
        .filter((span) =>
          asksFor(compileExpression(`${expression.slice(0, span.start)}'${MARKER}'${expression.slice(span.end)}`), MARKER),
        );
    } catch {
      continue;
    }
    if (!spans.length) return undefined;
    let out = expression;
    for (const span of spans.reverse()) {
      const quote = out[span.start];
      out = `${out.slice(0, span.start)}${quote}${next}${quote}${out.slice(span.end)}`;
    }
    return text.slice(0, start) + out;
  }
  return undefined;
}

const DECLARATIONS = new Set(["roles", "roleDefinitions"]);

/** Every place of a document that names `role`. The declaration of the role itself is not a use. */
function findRoleUsages(document: unknown, role: string, source: string): Usage[] {
  const usages: Usage[] = [];
  const add = (segments: Segments, at: Usage["at"], label: string, removal?: string) =>
    usages.push({ source, pointer: jsonPointer(segments), segments, at, label, place: placeOf(segments), ...(removal ? { removal } : {}) });

  walkDocument(document, (value, segments, above) => {
    const key = segments[segments.length - 1];
    const parent = above[above.length - 1];
    const grandparent = above[above.length - 2];
    const [root] = segments;

    // Lists that name roles.
    if (value === role && Array.isArray(parent)) {
      const list = String(segments[segments.length - 2]);
      const alone = parent.length === 1;
      const nobody = alone ? " Nobody is named there afterwards." : "";
      if (DECLARATIONS.has(String(root))) {
        if (list === "includes") add(segments, "item", `Role ${segments[1]} includes it`, `${segments[1]} no longer includes it.`);
        return;
      }
      if (list === "roles" && root === "navigation") {
        const entry = above[above.length - 2] as Json;
        add(segments, "item", `Navigation: ${String(entry.view)}`, alone ? "The entry is removed from navigation, since no other role is named for it." : "Removed from the list.");
        return;
      }
      if (list === "roles" && root === "examples") {
        add(segments, "item", `Example ${segments[1]}: actor`, "Removed from the actor of the example.");
        return;
      }
      const permissions = segments[segments.length - 3] === "permissions";
      if (list === "roles" || permissions) {
        add(segments, "item", describePath(segments.slice(0, -1)), `Removed from the list.${nobody}`);
        return;
      }
    }

    // Maps that name roles: the grants of `permissions`.
    if (key === role && segments[segments.length - 3] === "permissions" && isRecord(parent) && (root === "entities" || root === "traits")) {
      const alone = Object.keys(parent).length === 1;
      add(segments, "key", describePath(segments.slice(0, -1)), `The grant of this role is removed.${alone ? " Nobody is named there afterwards." : ""}`);
    }

    // Arguments of a template.
    const listed = Array.isArray(parent);
    const parameter = listed ? segments[segments.length - 2] : key;
    const holder = segments[segments.length - (listed ? 3 : 2)];
    const instance = listed ? above[above.length - 3] : grandparent;
    if (value === role && holder === "with" && isRecord(instance) && "use" in instance && ROLE_PARAMETER.test(String(parameter))) {
      add(segments, listed ? "item" : "value", `Argument ${String(parameter)} of template ${String(instance.use)}`);
      return;
    }

    // Conditions, as text or as a tree.
    if (typeof value === "string" && !PROSE.has(String(key))) {
      if (rewriteRoleExpression(value, role, role) !== undefined) add(segments, "expression", `Condition in ${describePath(segments)}`);
      return;
    }
    const parts = Array.isArray(value) ? value : isRecord(value) && Array.isArray(value.args) ? value.args : [];
    if (parts.some(isRoles)) {
      parts.forEach((part, index) => {
        if (literalOf(part) !== role && part !== role) return;
        const inner = Array.isArray(value) ? [index] : ["args", index];
        const tail = part === role ? [] : Array.isArray(part) ? [1] : ["literal"];
        add([...segments, ...inner, ...tail], "literal", `Condition in ${describePath(segments)}`);
      });
    }
  });
  return usages;
}

/** A usage that goes when another one is removed, such as the condition of a grant that is dropped. */
export function goesWith(usage: Usage, removed: readonly Usage[]): boolean {
  return removed.some(
    (other) => other !== usage && other.at === "key" && other.source === usage.source && usage.pointer.startsWith(`${other.pointer}`) &&
      (usage.pointer.length === other.pointer.length || usage.pointer[other.pointer.length] === "/"),
  );
}

/** The usages that a delete cannot take away by itself. They have to be edited first. */
export function blockingUsages(usages: readonly Usage[]): Usage[] {
  const removable = usages.filter((usage) => usage.removal !== undefined);
  return usages.filter((usage) => usage.removal === undefined && !goesWith(usage, removable));
}

const FINDERS: Record<NamedThing["kind"], (document: unknown, name: string, source: string) => Usage[]> = {
  role: findRoleUsages,
};

/** Every place of a document that names a thing. */
export function findUsages(document: unknown, thing: NamedThing, source: string): Usage[] {
  return FINDERS[thing.kind](document, thing.name, source);
}
