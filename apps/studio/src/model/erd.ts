import type { FieldDefinition } from "../../../../packages/compiler/src/types.js";
import type { Model, ModelField } from "./source.js";
import { primaryKey, snakeCase, tableColumns, tableStatement } from "./sql.js";

/**
 * Tables and relations for the data canvas.
 *
 * A column comes from the model when the model declares it, and from the generated DDL
 * when the generator adds it (timestamps and audit columns). Those are marked as system
 * columns so a designer can tell what they own from what the platform adds.
 */

export interface ErdColumn {
  /** The model field name, or the SQL column name for a system column. */
  name: string;
  column: string;
  typeLabel: string;
  required: boolean;
  unique: boolean;
  key: boolean;
  system: boolean;
  computed: boolean;
  invalid: boolean;
  values?: string[];
  target?: string;
  sql?: string;
}

export interface ErdTable {
  entity: string;
  table: string;
  columns: ErdColumn[];
  sql?: string;
  ruleCount: number;
  workflow?: { field?: string; states: string[] };
}

export interface ErdRelation {
  id: string;
  from: string;
  field: string;
  to: string;
  many: boolean;
}

export interface Erd {
  tables: ErdTable[];
  relations: ErdRelation[];
}

export function typeLabel(definition: FieldDefinition): string {
  switch (definition.type) {
    case "enum":
      return "enum";
    case "ref":
      return definition.target ? `ref ${definition.target}` : "ref";
    case "list":
      return definition.element ? `list ${typeLabel(definition.element)}` : "list";
    case "decimal":
      return definition.precision !== undefined ? `decimal(${definition.precision},${definition.scale ?? 0})` : "decimal";
    default:
      return definition.type;
  }
}

function refTarget(definition: FieldDefinition): { target: string; many: boolean } | undefined {
  if (definition.type === "ref" && definition.target) return { target: definition.target, many: false };
  if (definition.type === "list" && definition.element?.type === "ref" && definition.element.target) {
    return { target: definition.element.target, many: true };
  }
  return undefined;
}

function columnFor(field: ModelField, sqlNames: Set<string>): string {
  const base = snakeCase(field.name);
  if (sqlNames.has(base) || !sqlNames.has(`${base}_id`)) return base;
  return `${base}_id`;
}

export function buildErd(model: Model, ddl: string): Erd {
  const relations: ErdRelation[] = [];
  const tables = model.entities.map((entity): ErdTable => {
    const table = snakeCase(entity.name);
    const statement = tableStatement(ddl, table);
    const sqlColumns = statement ? tableColumns(statement) : [];
    const sqlNames = new Set(sqlColumns.map((column) => column.name));
    const keys = new Set(statement ? primaryKey(statement) : []);
    const keyField = entity.key ?? (entity.fields.some((field) => field.name === "id") ? "id" : undefined);
    const owned = new Set<string>();
    const columns: ErdColumn[] = entity.fields.map((field) => {
      const column = columnFor(field, sqlNames);
      owned.add(column);
      const ref = refTarget(field.definition);
      if (ref) relations.push({ id: `${entity.name}.${field.name}`, from: entity.name, field: field.name, to: ref.target, many: ref.many });
      return {
        name: field.name,
        column,
        typeLabel: field.invalid ? "invalid" : typeLabel(field.definition),
        required: field.definition.required,
        unique: field.definition.unique === true,
        key: keys.size ? keys.has(column) : field.name === keyField,
        system: false,
        computed: field.computed,
        invalid: field.invalid,
        values: field.definition.values,
        target: ref?.target,
        sql: sqlColumns.find((item) => item.name === column)?.line,
      };
    });
    for (const column of sqlColumns) {
      if (owned.has(column.name)) continue;
      columns.push({
        name: column.name,
        column: column.name,
        typeLabel: column.line.split(/\s+/)[1]?.toLowerCase() ?? "",
        required: /NOT NULL/i.test(column.line),
        unique: /\bUNIQUE\b/i.test(column.line),
        key: keys.has(column.name),
        system: true,
        computed: false,
        invalid: false,
        sql: column.line,
      });
    }
    return {
      entity: entity.name,
      table,
      columns,
      sql: statement,
      ruleCount: entity.rules.length,
      workflow: entity.workflow ? { field: entity.workflow.field, states: entity.workflow.states } : undefined,
    };
  });
  return { tables, relations };
}
