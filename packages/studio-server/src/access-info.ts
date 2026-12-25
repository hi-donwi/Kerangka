/**
 * The access matrix of the compiler, as the inspection carries it (ADR-0079).
 *
 * The answers are those of `accessMatrix`, which decides them as the engine does. Studio adds
 * only where each one is declared, which it reads from the document, so the page can say why a
 * caller may and change the right place.
 */

import { accessMatrix, type KIRDocument } from "@kerangka/compiler";
import type { AccessDeclaration, AccessInfo, AccessRowInfo } from "./contracts.js";
import { isRecord } from "./usages.js";

type Json = Record<string, unknown>;

const record = (value: unknown): Json => (isRecord(value) ? value : {});
const list = (value: unknown): unknown[] => (Array.isArray(value) ? value : []);

/** The traits of the document that an entity uses, with what it leaves out of each. */
function traitUses(entity: Json, traits: Json): { name: string; excluded: Set<string> }[] {
  return [...list(entity.traits), ...list(entity.uses)].flatMap((use) => {
    const written = typeof use === "string" ? use : String(record(use).trait ?? record(use).name ?? "");
    const other = written.startsWith("std:") ? written.slice(4) : `std:${written}`;
    const name = Object.hasOwn(traits, written) ? written : Object.hasOwn(traits, other) ? other : undefined;
    if (name === undefined) return [];
    return [{ name, excluded: new Set([...list(entity.exclude), ...list(record(use).exclude)].map(String)) }];
  });
}

export function buildAccessInfo(kir: KIRDocument, raw: unknown): AccessInfo {
  const matrix = accessMatrix(kir);
  const document = record(raw);
  const traits = record(document.traits);
  const entities = record(document.entities);

  const users = new Map<string, string[]>();
  for (const [name, entity] of Object.entries(entities)) {
    for (const use of traitUses(record(entity), traits)) users.set(use.name, [...(users.get(use.name) ?? []), name]);
  }
  const fromTrait = (trait: string, of: AccessDeclaration["of"], grant: unknown): AccessDeclaration => ({
    origin: "trait",
    trait,
    sharedBy: users.get(trait) ?? [],
    of,
    grant,
  });

  const declarations = (entityName: string, row: { kind: AccessRowInfo["kind"]; name: string; source: string }): AccessDeclaration[] => {
    const entity = record(entities[entityName]);
    const uses = traitUses(entity, traits);
    const found: AccessDeclaration[] = [];
    const own = (holder: unknown, of: AccessDeclaration["of"], key: string) => {
      const value = record(holder)[key];
      if (value !== undefined) found.push({ origin: "entity", of, grant: value });
    };
    const inherited = (operation: string) => {
      for (const use of uses) {
        const grant = record(record(traits[use.name]).permissions)[operation];
        if (grant !== undefined && !use.excluded.has(`permissions.${operation}`)) found.push(fromTrait(use.name, "permissions", grant));
      }
    };
    const actions = record(entity.actions);

    if (row.kind === "field") {
      const [field = "", operation = ""] = row.name.split(".");
      const written = record(entity.fields)[field];
      if (written !== undefined) own(record(written).permissions, "permissions", operation);
      else {
        for (const use of uses) {
          if (use.excluded.has(field)) continue;
          const grant = record(record(record(record(traits[use.name]).fields)[field]).permissions)[operation];
          if (grant !== undefined) found.push(fromTrait(use.name, "permissions", grant));
        }
      }
    } else if (row.kind === "operation") {
      own(entity.permissions, "permissions", row.name);
      inherited(row.name);
      if (row.name !== "read") own(actions[row.name], "roles", "roles");
    } else {
      const operations = row.kind === "action" ? actions : record(record(entity.workflow).transitions);
      own(operations[row.name], "roles", "roles");
    }
    // A template or a package declares it: the compiled model has it, and the document does not.
    if (!found.length && row.source !== "unsaid" && kir.access !== "closed") found.push({ origin: "elsewhere", of: "permissions" });
    return found;
  };

  const definitions = record(kir.roleDefinitions);
  return {
    callers: matrix.callers,
    roles: (kir.roles ?? []).map((name) => {
      const definition = record(definitions[name]);
      return {
        name,
        ...(typeof definition.description === "string" ? { description: definition.description } : {}),
        includes: list(definition.includes).map(String),
      };
    }),
    entities: matrix.entities.map((entity) => ({
      name: entity.name,
      tenantScoped: entity.tenantScoped,
      rows: entity.rows.map((row) => ({
        kind: row.kind,
        name: row.name,
        source: row.source,
        notes: row.notes,
        cells: row.cells.map((cell) => (cell.answer === "conditional" ? cell.condition! : cell.answer === "allowed" ? 1 : 0)),
        declared: declarations(entity.name, row),
      })),
    })),
  };
}
