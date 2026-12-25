/**
 * Kerangka SQL Migration Differ
 * Specification Version: 0.1
 * Status: Draft
 * License: Apache-2.0
 *
 * Compares two KIR documents (or a KIR document against a live SQLite database
 * or a SQL schema file) and generates plain SQL migrations (PostgreSQL and SQLite)
 * supporting expand/contract zero-downtime phasing, column renaming (renamedFrom),
 * and destructive operations detection (PLAN.md §8.4, §21, R19, ADR-0021, ADR-0032).
 */

import { FieldDefinition, KIRDocument } from "../types.js";
import {
  columnDefinition,
  ColumnLimits,
  columnLimits,
  DDLGenerator,
  declaredIndexes,
  foreignKeyConstraint,
  formatSqlDefault,
  holdsValue,
  impliedConstraintName,
  isForeignKey,
  isSqlExpressionDefault,
  limitCheck,
  quoteIdentifier,
  referenceColumns,
  schemaStatements,
  sqlColumnType,
  SQLDialect,
  tenantColumnOf,
  toSnakeCase,
  uniqueIndex,
} from "./generator.js";

export type MigrationPhase = "all" | "expand" | "contract";

export interface DBMigrationOptions {
  dialect?: SQLDialect;
  schema?: string;
  phase?: MigrationPhase;
  allowDestructive?: boolean;
}

export type DBMigrationStepType =
  | "create_table"
  | "drop_table"
  | "add_column"
  | "drop_column"
  | "rename_column"
  | "alter_column_type"
  | "alter_column_nullability"
  | "alter_column_check"
  | "alter_column_default"
  | "add_foreign_key"
  | "drop_foreign_key"
  | "create_index"
  | "drop_index";

export interface DBMigrationStep {
  type: DBMigrationStepType;
  table: string;
  column?: string;
  destructive: boolean;
  phase: "expand" | "contract";
  sql: string;
  description: string;
}

export interface DBMigrationResult {
  dialect: SQLDialect;
  phase: MigrationPhase;
  hasDestructiveSteps: boolean;
  destructiveSteps: DBMigrationStep[];
  steps: DBMigrationStep[];
  sql: string;
  summary: {
    tablesCreated: number;
    tablesDropped: number;
    columnsAdded: number;
    columnsDropped: number;
    columnsRenamed: number;
    columnsModified: number;
    indexesCreated: number;
    indexesDropped: number;
    destructiveCount: number;
  };
}

export class UnsupportedSqlMigrationError extends Error {
  readonly code = "UNSUPPORTED_SQL_MIGRATION";

  constructor(message: string) {
    super(message);
    this.name = "UnsupportedSqlMigrationError";
  }
}

/**
 * The documents that were drafted from tables. A table's columns say their type, whether they may be null
 * and their default. What else a model states is not in such a document, which does not mean that it is not
 * in the database.
 */
const draftedFromTables = new WeakSet<KIRDocument>();

/** What a column accepts while the old and the new version of an application both write to it. */
function either(before: ColumnLimits, after: ColumnLimits): ColumnLimits {
  const both = (pick: (a: number, b: number) => number, a?: number, b?: number): number | undefined =>
    a === undefined || b === undefined ? undefined : pick(a, b);
  return {
    values: before.values && after.values ? [...new Set([...before.values, ...after.values])] : undefined,
    min: both(Math.min, before.min, after.min),
    max: both(Math.max, before.max, after.max),
  };
}

function sameLimits(a: ColumnLimits, b: ColumnLimits): boolean {
  const values = (limits: ColumnLimits): string => JSON.stringify([...(limits.values ?? [])].sort());
  return a.min === b.min && a.max === b.max && values(a) === values(b);
}

/** Infers a Kerangka field definition from a SQL column type declaration. */
export function sqlTypeToFieldType(sqlType: string, columnName: string): FieldDefinition {
  const base = sqlType.trim().toUpperCase();
  const lowerName = columnName.toLowerCase();

  const parenMatch = base.match(/^([A-Z]+)\s*\(([^)]*)\)\s*$/);
  const head = parenMatch ? parenMatch[1]! : base;
  const args = parenMatch ? parenMatch[2]!.split(",").map((s) => s.trim()) : [];

  let field: FieldDefinition;
  switch (head) {
    case "INT":
    case "INTEGER":
    case "BIGINT":
    case "SMALLINT":
      field = { type: "int", required: false };
      break;
    case "NUMERIC":
    case "DECIMAL":
    case "REAL":
    case "FLOAT":
    case "DOUBLE": {
      const precision = Number(args[0]);
      const scale = Number(args[1]);
      field = {
        type: "decimal",
        required: false,
        ...(Number.isFinite(precision) ? { precision } : {}),
        ...(Number.isFinite(scale) ? { scale } : {}),
      };
      break;
    }
    case "BOOLEAN":
    case "BOOL":
      field = { type: "boolean", required: false };
      break;
    case "DATE":
      field = { type: "date", required: false };
      break;
    case "TIME":
      field = { type: "time", required: false };
      break;
    case "TIMESTAMPTZ":
    case "TIMESTAMP":
    case "DATETIME":
      field = { type: "datetime", required: false };
      break;
    case "UUID":
      field = { type: "uuid", required: false };
      break;
    case "JSONB":
    case "JSON":
      field = { type: "list", required: false };
      break;
    case "VARCHAR":
    case "CHARACTER":
    case "NVARCHAR":
    case "TEXT":
    case "CLOB":
    default: {
      // Heuristics for identifier and timestamp columns stored as TEXT/VARCHAR.
      if (head === "UUID" || lowerName === "id" || lowerName.endsWith("_id")) {
        field = { type: "uuid", required: false };
      } else if (lowerName.endsWith("_at")) {
        field = { type: "datetime", required: false };
      } else {
        field = { type: "string", required: false };
      }
      break;
    }
  }

  return field;
}

export function toCamelCase(name: string): string {
  return name
    .replace(/^tbl_/, "")
    .split(/[^A-Za-z0-9]+/)
    .filter(Boolean)
    .map((part, index) =>
      index === 0
        ? part.toLowerCase()
        : part.charAt(0).toUpperCase() + part.slice(1).toLowerCase()
    )
    .join("");
}

export function toPascalCase(name: string): string {
  return name
    .split(/[^A-Za-z0-9]+/)
    .filter(Boolean)
    .map((part) => part.charAt(0).toUpperCase() + part.slice(1).toLowerCase())
    .join("");
}

/** Table-level keywords that start a constraint, not a column definition. */
const TABLE_CONSTRAINT_KEYWORDS = ["CONSTRAINT", "PRIMARY", "FOREIGN", "UNIQUE", "CHECK"];

export interface ParsedSqlColumn {
  name: string;
  type: string;
  notNull: boolean;
  default?: string;
}

export interface ParsedSqlTable {
  name: string;
  columns: ParsedSqlColumn[];
}

/** Extracts a literal DEFAULT expression from a column definition fragment. */
function extractDefault(rest: string): string | undefined {
  const match = rest.match(/\bDEFAULT\s+('(?:[^']|'')*'|[\w.()+\-']+)/i);
  return match ? match[1]! : undefined;
}

/**
 * Parses `CREATE TABLE` statements out of a SQL DDL script. Comment lines are
 * ignored; only the first definition per table name wins.
 */
export function parseSqlSchema(sql: string): ParsedSqlTable[] {
  const withoutComments = sql
    .split("\n")
    .filter((line) => !line.trim().startsWith("--"))
    .join("\n");

  const tables: ParsedSqlTable[] = [];
  const sqlIdentifier = '(?:"(?:[^"]|"")*"|[A-Za-z_][A-Za-z0-9_]*)';
  const createRegex = new RegExp(
    `CREATE\\s+TABLE\\s+(?:IF\\s+NOT\\s+EXISTS\\s+)?(${sqlIdentifier}(?:\\s*\\.\\s*${sqlIdentifier})?)\\s*\\(`,
    "gi"
  );
  let match: RegExpExecArray | null;

  while ((match = createRegex.exec(withoutComments)) !== null) {
    const fullName = match[1]!;
    const nameParts = fullName.match(/"(?:[^"]|"")*"|[A-Za-z_][A-Za-z0-9_]*/g) ?? [];
    const tableIdentifier = nameParts.at(-1) ?? fullName;
    const tableName = tableIdentifier.startsWith('"')
      ? tableIdentifier.slice(1, -1).replace(/""/g, '"')
      : tableIdentifier;

    // Walk to the matching closing paren, respecting string literals.
    let depth = 1;
    let index = createRegex.lastIndex;
    let inString = false;
    while (index < withoutComments.length && depth > 0) {
      const ch = withoutComments[index]!;
      if (ch === "'" && withoutComments[index - 1] !== "\\") inString = !inString;
      if (!inString) {
        if (ch === "(") depth += 1;
        if (ch === ")") depth -= 1;
      }
      index += 1;
    }
    const body = withoutComments.slice(createRegex.lastIndex, index - 1);

    const columns: ParsedSqlColumn[] = [];
    for (const def of splitTopLevel(body)) {
      const trimmed = def.trim();
      if (trimmed.length === 0) continue;
      const firstWord = trimmed.split(/\s+/)[0]!;
      if (TABLE_CONSTRAINT_KEYWORDS.includes(firstWord.toUpperCase())) continue;

      const columnMatch = trimmed.match(/^"?([A-Za-z_][A-Za-z0-9_]*)"?\s+([^\s]+(?:\([^)]*\))?)(.*)$/s);
      if (!columnMatch) continue;
      const [, name, type, rest = ""] = columnMatch;
      const defaultValue = extractDefault(rest);
      columns.push({
        name: name!,
        type: type!,
        notNull: rest.toUpperCase().includes("NOT NULL"),
        ...(defaultValue !== undefined ? { default: defaultValue } : {}),
      });
    }

    tables.push({ name: tableName, columns });
  }

  return tables;
}

/** Splits a CREATE TABLE body on top-level commas (depth 0 only). */
function splitTopLevel(body: string): string[] {
  const parts: string[] = [];
  let depth = 0;
  let inString = false;
  let current = "";

  for (let index = 0; index < body.length; index += 1) {
    const ch = body[index]!;
    if (ch === "'" && body[index - 1] !== "\\") inString = !inString;
    if (!inString) {
      if (ch === "(") depth += 1;
      if (ch === ")") depth -= 1;
      if (ch === "," && depth === 0) {
        parts.push(current);
        current = "";
        continue;
      }
    }
    current += ch;
  }
  if (current.trim().length > 0) parts.push(current);
  return parts;
}

/** Normalizes a raw SQL DEFAULT literal into a Kerangka field default value. */
function sqlDefaultToValue(raw: string): unknown {
  const text = raw.trim();
  if (/^-?\d+(\.\d+)?$/.test(text)) return Number(text);
  const upper = text.toUpperCase();
  if (upper === "TRUE") return true;
  if (upper === "FALSE") return false;
  if (/^'.*'$/.test(text)) return text.slice(1, -1).replace(/''/g, "'");
  return text;
}

function entitiesFromParsedTables(tables: ParsedSqlTable[]): KIRDocument["entities"] {
  const entities: KIRDocument["entities"] = {};
  for (const table of tables) {
    if (table.columns.length === 0) continue;

    const fields: Record<string, FieldDefinition> = {};
    for (const col of table.columns) {
      const field = sqlTypeToFieldType(col.type, col.name);
      field.required = col.notNull;
      if (col.default !== undefined) {
        field.default = sqlDefaultToValue(col.default);
      }
      fields[toCamelCase(col.name)] = field;
    }

    const tableSnake = toSnakeCase(table.name);
    const keyColumn =
      table.columns.find((c) => c.name.toLowerCase() === "id") ??
      table.columns.find((c) => c.name.toLowerCase() === `${tableSnake}_id`);
    entities[toPascalCase(table.name)] = {
      key: keyColumn ? toCamelCase(keyColumn.name) : "id",
      embedded: false,
      fields,
    };
  }
  return entities;
}

/**
 * Drafts a KIR document from a SQL DDL script (one entity per CREATE TABLE).
 */
export function loadSqlSchemaSource(sql: string): KIRDocument {
  return draftFromTables("Imported from SQL schema", parseSqlSchema(sql));
}

function draftFromTables(title: string, tables: ParsedSqlTable[]): KIRDocument {
  const draft: KIRDocument = {
    kir: "0.1",
    app: "imported",
    meta: { title, timezone: "UTC", compiledAt: new Date().toISOString(), compilerVersion: "0.1.0" },
    entities: entitiesFromParsedTables(tables),
  };
  draftedFromTables.add(draft);
  return draft;
}

/**
 * Loads a SQLite database file and drafts a KIR document from its schema.
 * Uses the built-in `node:sqlite` module (Node 22.5+) — no external dependency.
 */
export async function loadSqliteSchema(dbPath: string): Promise<KIRDocument> {
  let DatabaseSync: typeof import("node:sqlite").DatabaseSync;
  try {
    ({ DatabaseSync } = await import("node:sqlite"));
  } catch {
    throw new Error(
      "SQLite introspection requires the built-in 'node:sqlite' module (Node.js 22.5+). " +
        "Export the schema to a .sql file instead: `sqlite3 db.sqlite .schema > schema.sql`."
    );
  }

  const db = new DatabaseSync(dbPath, { readOnly: true });
  try {
    const tables = db
      .prepare(
        "SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name"
      )
      .all() as { name: string }[];

    const parsed: ParsedSqlTable[] = [];
    for (const { name } of tables) {
      const columns = db.prepare(`PRAGMA table_info("${name}")`).all() as {
        name: string;
        type: string;
        notnull: number;
        pk: number;
        dflt_value: unknown;
      }[];
      if (columns.length === 0) continue;

      parsed.push({
        name,
        columns: columns.map((col) => ({
          name: col.name,
          type: col.type || "TEXT",
          notNull: col.notnull === 1 || col.pk > 0,
          ...(col.dflt_value !== null && col.dflt_value !== undefined
            ? { default: String(col.dflt_value) }
            : {}),
        })),
      });
    }

    return draftFromTables("Imported from SQLite database", parsed);
  } finally {
    db.close();
  }
}

export class DBMigrationDiffer {
  private readonly oldKir: KIRDocument;
  private readonly newKir: KIRDocument;
  private readonly options: Required<DBMigrationOptions>;

  constructor(oldKir: KIRDocument, newKir: KIRDocument, options: DBMigrationOptions = {}) {
    this.oldKir = oldKir;
    this.newKir = newKir;
    this.options = {
      dialect: options.dialect ?? "postgres",
      schema: options.schema ?? "",
      phase: options.phase ?? "all",
      allowDestructive: options.allowDestructive ?? false,
    };
  }

  static diff(
    oldKir: KIRDocument,
    newKir: KIRDocument,
    options?: DBMigrationOptions
  ): DBMigrationResult {
    const differ = new DBMigrationDiffer(oldKir, newKir, options);
    return differ.diff();
  }

  diff(): DBMigrationResult {
    const isPg = this.options.dialect === "postgres";
    const allSteps: DBMigrationStep[] = [];

    const oldEntities = this.oldKir.entities || {};
    const newEntities = this.newKir.entities || {};
    const knowsConstraints = !draftedFromTables.has(this.oldKir) && !draftedFromTables.has(this.newKir);
    if (knowsConstraints) this.assertSameIdentity();

    // 1. Added Tables (Expand phase)
    const addedEntities = Object.keys(newEntities).filter((entityName) => !oldEntities[entityName]);
    const tableDdls = DDLGenerator.generateTables(this.newKir, {
      dialect: this.options.dialect,
      schema: this.options.schema,
      includeAuditColumns: true,
      includeDrop: false,
      entities: addedEntities,
    });
    const inSchema = isPg && this.options.schema ? `${schemaStatements(this.options.schema)}\n` : "";
    for (const [entityName, tableDdl] of tableDdls) {
      const tableName = toSnakeCase(entityName);

      // Strip generator header comments from single-table DDL
      const sqlBody = tableDdl
        .split("\n")
        .filter((line) => !line.startsWith("--") && line.trim().length > 0)
        .join("\n");

      allSteps.push({
        type: "create_table",
        table: tableName,
        destructive: false,
        phase: "expand",
        sql: inSchema + sqlBody,
        description: `Create table '${tableName}' for new entity '${entityName}'`,
      });
    }

    // 2. Dropped Tables (Contract phase - Destructive)
    for (const [entityName] of Object.entries(oldEntities)) {
      if (newEntities[entityName]) continue;
      const tableName = toSnakeCase(entityName);
      const dropSql = isPg
        ? `DROP TABLE IF EXISTS ${quoteIdentifier(tableName)} CASCADE;`
        : `DROP TABLE IF EXISTS ${quoteIdentifier(tableName)};`;

      allSteps.push({
        type: "drop_table",
        table: tableName,
        destructive: true,
        phase: "contract",
        sql: dropSql,
        description: `Drop table '${tableName}' for removed entity '${entityName}'`,
      });
    }

    // 3. Common Tables: Compare fields and schema
    for (const [entityName, oldEntity] of Object.entries(oldEntities)) {
      const newEntity = newEntities[entityName];
      if (!newEntity) continue;

      const tableName = toSnakeCase(entityName);
      const oldFields = oldEntity.fields || {};
      const newFields = newEntity.fields || {};

      const renamedFields = new Map<string, string>();
      const handledNewFields = new Set<string>();

      // A. Column renames via 'renamedFrom' (Expand phase)
      for (const [newFieldName, newField] of Object.entries(newFields)) {
        const renameSource = newField.renamedFrom;
        if (!renameSource || !oldFields[renameSource] || newFields[renameSource]) continue;
        const oldCol = toSnakeCase(renameSource);
        const newCol = toSnakeCase(newFieldName);

        allSteps.push({
          type: "rename_column",
          table: tableName,
          column: newCol,
          destructive: false,
          phase: "expand",
          sql: [
            `ALTER TABLE ${quoteIdentifier(tableName)} RENAME COLUMN ${quoteIdentifier(oldCol)} TO ${quoteIdentifier(newCol)};`,
            ...this.renamedConstraints(tableName, oldCol, newCol, oldFields[renameSource]!),
          ].join("\n"),
          description: `Rename column '${oldCol}' to '${newCol}' via renamedFrom on '${tableName}'`,
        });

        renamedFields.set(renameSource, newFieldName);
        handledNewFields.add(newFieldName);
      }

      // B. Added Columns (Expand phase)
      for (const [newFieldName, newField] of Object.entries(newFields)) {
        if (handledNewFields.has(newFieldName) || oldFields[newFieldName]) continue;

        const colName = toSnakeCase(newFieldName);
        const defaultSql = formatSqlDefault(newField, this.options.dialect);
        const colDef = columnDefinition(this.newKir, colName, newField, this.options.dialect, {
          unique: Boolean(newField.unique) && isPg && !tenantColumnOf(this.newKir),
        });
        const sqliteDynamicDefault = !isPg && isSqlExpressionDefault(newField);
        if (sqliteDynamicDefault && this.options.phase !== "contract") {
          throw new UnsupportedSqlMigrationError(
            `SQLite cannot add column ${quoteIdentifier(colName)} to ${quoteIdentifier(tableName)} with a dynamic default using ALTER TABLE; rebuild the table and backfill it in a separate migration.`
          );
        }
        if (
          !isPg &&
          newField.required &&
          defaultSql === undefined &&
          this.options.phase !== "contract"
        ) {
          throw new UnsupportedSqlMigrationError(
            `SQLite cannot add required column ${quoteIdentifier(colName)} to ${quoteIdentifier(tableName)} without a default to an existing table; add it nullable, backfill rows, then enforce the constraint in a separate table-rebuild migration.`
          );
        }
        // SQLite takes a foreign key with a new column only when it is over that column alone, and starts out empty.
        const refers = isForeignKey(this.newKir, newField);
        const isKept = isPg || (!tenantColumnOf(this.newKir) && defaultSql === undefined);
        let foreignKey = "";
        if (refers && isKept) {
          const constraint = foreignKeyConstraint(this.newKir, tableName, colName, newField);
          foreignKey = isPg ? `, ADD ${constraint}` : ` ${constraint.slice(constraint.indexOf("REFERENCES"))}`;
        }
        const addColumnSql =
          (refers && !isKept
            ? `-- SQLite cannot add this foreign key to a table that exists. Rebuild '${tableName}' to have references checked.\n`
            : "") + `ALTER TABLE ${quoteIdentifier(tableName)} ADD COLUMN ${colDef}${foreignKey};`;

        // Required field added without default is destructive in-place
        const isDestructive = Boolean(newField.required && defaultSql === undefined);

        allSteps.push({
          type: "add_column",
          table: tableName,
          column: colName,
          destructive: isDestructive,
          phase: "expand",
          sql: addColumnSql,
          description:
            `Add column '${colName}' to '${tableName}'${isDestructive ? " [NOT NULL without default]" : ""}` +
            (refers && !isKept ? " [without its foreign key]" : ""),
        });

        if (refers) allSteps.push(this.referenceIndexStep(tableName, colName));
        if (newField.unique && !(isPg && !tenantColumnOf(this.newKir))) {
          allSteps.push(this.uniqueIndexStep(tableName, colName, "expand"));
        }
      }

      // C. Declared indexes. One that goes is dropped before the columns are: SQLite keeps a column that is indexed.
      const oldIndexes = declaredIndexes(this.oldKir, entityName);
      const newIndexes = declaredIndexes(this.newKir, entityName);
      for (const [name, sql] of newIndexes) {
        if (oldIndexes.has(name)) continue;
        allSteps.push({
          type: "create_index",
          table: tableName,
          destructive: false,
          phase: "expand",
          sql: isPg
            ? `-- Writes to '${tableName}' wait until it is built. For a large table, run it by itself as CREATE INDEX CONCURRENTLY.\n${sql}`
            : sql,
          description: `Create index '${name}' on '${tableName}'`,
        });
      }
      for (const name of oldIndexes.keys()) {
        if (newIndexes.has(name)) continue;
        allSteps.push({
          type: "drop_index",
          table: tableName,
          destructive: false,
          phase: "contract",
          sql: `DROP INDEX IF EXISTS ${quoteIdentifier(name)};`,
          description: `Drop index '${name}' on '${tableName}'`,
        });
      }

      // D. Dropped Columns (Contract phase - Destructive)
      for (const [oldFieldName, oldField] of Object.entries(oldFields)) {
        if (renamedFields.has(oldFieldName) || newFields[oldFieldName]) continue;

        const colName = toSnakeCase(oldFieldName);
        const refers = isForeignKey(this.oldKir, oldField);
        const reason = refers ? "refers to another table" : oldField.unique ? "is unique" : undefined;
        const caution =
          reason && !isPg
            ? `-- SQLite refuses this when '${tableName}' was created with the column, because it ${reason}. Rebuild the table then.\n`
            : "";
        const dropColSql = isPg
          ? `ALTER TABLE ${quoteIdentifier(tableName)} DROP COLUMN IF EXISTS ${quoteIdentifier(colName)} CASCADE;`
          : `${caution}ALTER TABLE ${quoteIdentifier(tableName)} DROP COLUMN ${quoteIdentifier(colName)};`;

        // The foreign-key index on a dropped reference column goes before it: SQLite keeps a column that is indexed.
        if (refers) {
          const idxName = `idx_${tableName}_${colName}`;
          allSteps.push({
            type: "drop_index",
            table: tableName,
            column: colName,
            destructive: false,
            phase: "contract",
            sql: `DROP INDEX IF EXISTS ${quoteIdentifier(idxName)};`,
            description: `Drop index '${idxName}' for removed reference column '${colName}' on '${tableName}'`,
          });
        }
        if (oldField.unique) {
          const { name } = uniqueIndex(this.oldKir, tableName, colName);
          allSteps.push({
            type: "drop_index",
            table: tableName,
            column: colName,
            destructive: false,
            phase: "contract",
            sql: `DROP INDEX IF EXISTS ${quoteIdentifier(name)};`,
            description: `Drop index '${name}' for removed unique column '${colName}' on '${tableName}'`,
          });
        }
        allSteps.push({
          type: "drop_column",
          table: tableName,
          column: colName,
          destructive: true,
          phase: "contract",
          sql: dropColSql,
          description: `Drop column '${colName}' from table '${tableName}'`,
        });
      }

      // E. Modified Columns
      for (const [fieldName, oldField] of Object.entries(oldFields)) {
        const newFieldName = renamedFields.get(fieldName) ?? fieldName;
        const newField = newFields[newFieldName];
        if (!newField) continue;

        const colName = toSnakeCase(newFieldName);

        // Type modification (Contract phase - Destructive)
        // An object type that only changed its name is stored as it was.
        const renamedType = holdsValue(this.oldKir, oldField) && holdsValue(this.newKir, newField);
        if (
          (oldField.type !== newField.type && !renamedType) ||
          oldField.precision !== newField.precision ||
          oldField.scale !== newField.scale
        ) {
          const typeSql = sqlColumnType(this.newKir, newField, this.options.dialect);
          const typeChangeIsIncluded = this.options.phase !== "expand";
          if (!isPg && typeChangeIsIncluded) {
            throw new UnsupportedSqlMigrationError(
              `SQLite table recreation is required to change the type of column ${quoteIdentifier(colName)} on ${quoteIdentifier(tableName)}; the generated migration was not written.`
            );
          }
          const [oldDefault, newDefault] = [oldField, newField].map((field) => formatSqlDefault(field, this.options.dialect));
          const alterColumn = `ALTER TABLE ${quoteIdentifier(tableName)} ALTER COLUMN ${quoteIdentifier(colName)}`;
          const alterTypeSql = isPg
            ? // PostgreSQL would have to convert the default as well, and refuses the change when it cannot.
              (oldDefault !== undefined ? `${alterColumn} DROP DEFAULT;\n` : "") +
              `ALTER TABLE ${quoteIdentifier(tableName)} ALTER COLUMN ${quoteIdentifier(colName)} TYPE ${typeSql} USING ${quoteIdentifier(colName)}::${typeSql};` +
              (newDefault !== undefined ? `\n${alterColumn} SET DEFAULT ${newDefault};` : "")
            : `-- SQLite requires table recreation to alter column type for '${tableName}.${colName}' to ${typeSql};`;

          allSteps.push({
            type: "alter_column_type",
            table: tableName,
            column: colName,
            destructive: true,
            phase: "contract",
            sql: alterTypeSql,
            description: `Alter type of column '${colName}' on '${tableName}' from ${oldField.type} to ${newField.type}`,
          });
        }

        // Nullability change
        if (oldField.required !== newField.required) {
          if (newField.required) {
            // Became NOT NULL (Destructive without a default)
            const nullabilityChangeIsIncluded =
              this.options.phase === "all" || this.options.phase === "contract";
            if (!isPg && nullabilityChangeIsIncluded) {
              throw new UnsupportedSqlMigrationError(
                `SQLite table recreation is required to change the nullability of column ${quoteIdentifier(colName)} on ${quoteIdentifier(tableName)}; the generated migration was not written.`
              );
            }
            const alterNullSql = isPg
              ? `ALTER TABLE ${quoteIdentifier(tableName)} ALTER COLUMN ${quoteIdentifier(colName)} SET NOT NULL;`
              : `-- SQLite: enforce NOT NULL for '${tableName}.${colName}' via table recreation;`;

            allSteps.push({
              type: "alter_column_nullability",
              table: tableName,
              column: colName,
              destructive: newField.default === undefined,
              phase: "contract",
              sql: alterNullSql,
              description: `Set NOT NULL on column '${colName}' on table '${tableName}'`,
            });
          } else {
            // Became NULLABLE (Expand phase, non-destructive)
            const nullabilityChangeIsIncluded =
              this.options.phase === "all" || this.options.phase === "expand";
            if (!isPg && nullabilityChangeIsIncluded) {
              throw new UnsupportedSqlMigrationError(
                `SQLite table recreation is required to change the nullability of column ${quoteIdentifier(colName)} on ${quoteIdentifier(tableName)}; the generated migration was not written.`
              );
            }
            const alterDropNullSql = isPg
              ? `ALTER TABLE ${quoteIdentifier(tableName)} ALTER COLUMN ${quoteIdentifier(colName)} DROP NOT NULL;`
              : `-- SQLite: remove NOT NULL on '${tableName}.${colName}' via table recreation;`;

            allSteps.push({
              type: "alter_column_nullability",
              table: tableName,
              column: colName,
              destructive: false,
              phase: "expand",
              sql: alterDropNullSql,
              description: `Drop NOT NULL on column '${colName}' on table '${tableName}'`,
            });
          }
        }

        if (knowsConstraints) allSteps.push(...this.constraintSteps(entityName, newFieldName, oldField, newField));
      }
    }

    // Expand steps run before contract steps; insertion order is stable within a phase.
    const orderedSteps = allSteps
      .slice()
      .sort((a, b) => (a.phase === b.phase ? 0 : a.phase === "expand" ? -1 : 1));

    const filteredSteps =
      this.options.phase === "all"
        ? orderedSteps
        : orderedSteps.filter((s) => s.phase === this.options.phase);

    const destructiveSteps = filteredSteps.filter((s) => s.destructive);
    const hasDestructive = destructiveSteps.length > 0;

    // Generate formatted SQL document
    const sql = this.formatMigrationScript(filteredSteps, destructiveSteps);

    const summary = {
      tablesCreated: filteredSteps.filter((s) => s.type === "create_table").length,
      tablesDropped: filteredSteps.filter((s) => s.type === "drop_table").length,
      columnsAdded: filteredSteps.filter((s) => s.type === "add_column").length,
      columnsDropped: filteredSteps.filter((s) => s.type === "drop_column").length,
      columnsRenamed: filteredSteps.filter((s) => s.type === "rename_column").length,
      columnsModified: filteredSteps.filter(
        (s) => s.type.startsWith("alter_column_") || s.type === "add_foreign_key" || s.type === "drop_foreign_key"
      ).length,
      indexesCreated: filteredSteps.filter((s) => s.type === "create_index").length,
      indexesDropped: filteredSteps.filter((s) => s.type === "drop_index").length,
      destructiveCount: destructiveSteps.length,
    };

    return {
      dialect: this.options.dialect,
      phase: this.options.phase,
      hasDestructiveSteps: hasDestructive,
      destructiveSteps,
      steps: filteredSteps,
      sql,
      summary,
    };
  }

  /**
   * Refuses two models that tell the records of an entity apart in different ways. Every table and every
   * reference has the tenant and the key in it, and which tenant a row belongs to is not in the model.
   */
  private assertSameIdentity(): void {
    const tenants = [this.oldKir, this.newKir].map((kir) => tenantColumnOf(kir) ?? "none");
    for (const [entityName, before] of Object.entries(this.oldKir.entities ?? {})) {
      const after = this.newKir.entities?.[entityName];
      if (!after) continue;
      const [oldKey, newKey] = [before.key || "id", after.key || "id"];
      const change =
        tenants[0] !== tenants[1]
          ? `the tenant column from ${tenants[0]} to ${tenants[1]}`
          : oldKey !== newKey && after.fields?.[newKey]?.renamedFrom !== oldKey
            ? `the key from ${oldKey} to ${newKey}`
            : undefined;
      if (change) {
        throw new UnsupportedSqlMigrationError(
          `Changing ${change} on ${quoteIdentifier(toSnakeCase(entityName))} needs a migration written by hand: it changes the primary key and every reference to it, and the model does not say what existing rows get.`
        );
      }
    }
  }

  /** Whether the steps of a phase are part of the migration that was asked for. */
  private includes(phase: "expand" | "contract"): boolean {
    return this.options.phase === "all" || this.options.phase === phase;
  }

  private referenceIndexStep(table: string, column: string): DBMigrationStep {
    const name = `idx_${table}_${column}`;
    return {
      type: "create_index",
      table,
      column,
      destructive: false,
      phase: "expand",
      sql: `CREATE INDEX IF NOT EXISTS ${quoteIdentifier(name)} ON ${quoteIdentifier(table)} (${referenceColumns(this.newKir, column)});`,
      description: `Create index '${name}' for reference field '${column}' on '${table}'`,
    };
  }

  /** In the contract phase the column has values already, and two of them can be the same. */
  private uniqueIndexStep(table: string, column: string, phase: "expand" | "contract"): DBMigrationStep {
    const { name, sql } = uniqueIndex(this.newKir, table, column);
    return {
      type: "create_index",
      table,
      column,
      destructive: phase === "contract",
      phase,
      sql,
      description:
        `Create index '${name}' for unique field '${column}' on '${table}'` +
        (phase === "contract" ? " [fails while two rows hold the same value]" : ""),
    };
  }

  /** Has PostgreSQL hold a column to other limits than before. Up to 0.2.0 a minimum and a maximum were two checks. */
  private limitSql(table: string, before: string, column: string, limits: ColumnLimits): string {
    const check = limitCheck(column, limits);
    return `ALTER TABLE ${quoteIdentifier(table)} ${[
      ...["check", "check1"].map(
        (label) => `DROP CONSTRAINT IF EXISTS ${quoteIdentifier(impliedConstraintName(table, before, label))}`
      ),
      ...(check ? [`ADD CONSTRAINT ${quoteIdentifier(impliedConstraintName(table, column, "check"))} ${check}`] : []),
    ].join(", ")};`;
  }

  /**
   * Gives what belongs to a renamed column the names it would have had under the new one. A database keeps
   * the old names, and a later migration looks for the constraints and indexes of a column by its name.
   */
  private renamedConstraints(table: string, from: string, to: string, field: FieldDefinition): string[] {
    const isPg = this.options.dialect === "postgres";
    const refers = isForeignKey(this.oldKir, field);
    const renames: Array<[string, string]> = refers ? [[`idx_${table}_${from}`, `idx_${table}_${to}`]] : [];
    if (field.unique && (isPg || tenantColumnOf(this.oldKir))) {
      renames.push([uniqueIndex(this.oldKir, table, from).name, uniqueIndex(this.oldKir, table, to).name]);
    }
    if (!isPg) {
      const columns = referenceColumns(this.oldKir, to);
      return renames.map(([before, after]) => {
        const unique = after.startsWith("uq_") ? "UNIQUE " : "";
        return `DROP INDEX IF EXISTS ${quoteIdentifier(before)};\nCREATE ${unique}INDEX IF NOT EXISTS ${quoteIdentifier(after)} ON ${quoteIdentifier(table)} (${columns});`;
      });
    }
    // The name of a constraint is the name of its index.
    if (field.unique) renames.push([impliedConstraintName(table, from, "key"), impliedConstraintName(table, to, "key")]);
    const limits = columnLimits(field);
    return [
      ...renames.map(([before, after]) => `ALTER INDEX IF EXISTS ${quoteIdentifier(before)} RENAME TO ${quoteIdentifier(after)};`),
      ...(limitCheck(from, limits) ? [this.limitSql(table, from, to, limits)] : []),
      ...(refers
        ? [
            `ALTER TABLE ${quoteIdentifier(table)} DROP CONSTRAINT IF EXISTS ${quoteIdentifier(`fk_${table}_${from}`)}, ` +
              `ADD ${foreignKeyConstraint(this.oldKir, table, to, field)};`,
          ]
        : []),
    ];
  }

  /**
   * The steps for what a column of an existing table accepts, besides its type: its limits, whether it is
   * unique, and what it refers to. Whatever lets more in comes before the new version of the application,
   * and whatever lets less in comes after the old one has gone.
   */
  private constraintSteps(
    entityName: string,
    fieldName: string,
    oldField: FieldDefinition,
    newField: FieldDefinition
  ): DBMigrationStep[] {
    const isPg = this.options.dialect === "postgres";
    const table = toSnakeCase(entityName);
    const column = toSnakeCase(fieldName);
    const on = `'${column}' on '${table}'`;
    const alterTable = `ALTER TABLE ${quoteIdentifier(table)}`;
    const steps: DBMigrationStep[] = [];
    const step = (
      type: DBMigrationStepType,
      phase: "expand" | "contract",
      sql: string,
      description: string
    ): void => {
      steps.push({ type, table, column, destructive: phase === "contract", phase, sql, description });
    };
    const needsRebuild = (phase: "expand" | "contract", what: string): boolean => {
      if (isPg) return false;
      if (!this.includes(phase)) return true;
      throw new UnsupportedSqlMigrationError(
        `SQLite table recreation is required to change ${what} column ${quoteIdentifier(column)} on ${quoteIdentifier(table)}; the generated migration was not written.`
      );
    };

    const [before, after] = [columnLimits(oldField), columnLimits(newField)];
    const during = either(before, after);
    if (!sameLimits(before, during) && !needsRebuild("expand", "the values allowed in")) {
      step("alter_column_check", "expand", this.limitSql(table, column, column, during), `Allow more values in column ${on}`);
    }
    if (!sameLimits(during, after) && !needsRebuild("contract", "the values allowed in")) {
      step("alter_column_check", "contract", this.limitSql(table, column, column, after), `Allow fewer values in column ${on}`);
    }

    const tenant = tenantColumnOf(this.newKir);
    const isIdentity = fieldName === (this.newKir.entities[entityName]?.key || "id") || column === tenant;
    if (!isIdentity && oldField.unique && !newField.unique && (tenant || !needsRebuild("expand", "the uniqueness of"))) {
      const { name } = uniqueIndex(this.oldKir, table, column);
      const constraint = `${alterTable} DROP CONSTRAINT IF EXISTS ${quoteIdentifier(impliedConstraintName(table, column, "key"))};\n`;
      step(
        "drop_index",
        "expand",
        (isPg ? constraint : "") + `DROP INDEX IF EXISTS ${quoteIdentifier(name)};`,
        `Allow the same value twice in column ${on}`
      );
    }
    if (!isIdentity && !oldField.unique && newField.unique) steps.push(this.uniqueIndexStep(table, column, "contract"));

    const refersTo = (kir: KIRDocument, field: FieldDefinition): string | undefined =>
      isForeignKey(kir, field) ? field.target : undefined;
    const [oldTarget, newTarget] = [refersTo(this.oldKir, oldField), refersTo(this.newKir, newField)];
    if (oldTarget !== newTarget) {
      const foreignKey = quoteIdentifier(`fk_${table}_${column}`);
      if (oldTarget && !needsRebuild("expand", "the reference in")) {
        const drop = `${alterTable} DROP CONSTRAINT IF EXISTS ${foreignKey};`;
        step("drop_foreign_key", "expand", drop, `Stop checking that column ${on} refers to '${toSnakeCase(oldTarget)}'`);
      }
      if (oldTarget && !newTarget) {
        const index = `idx_${table}_${column}`;
        step("drop_index", "expand", `DROP INDEX IF EXISTS ${quoteIdentifier(index)};`, `Drop index '${index}' on '${table}'`);
      }
      if (newTarget && !oldTarget) steps.push(this.referenceIndexStep(table, column));
      if (isForeignKey(this.newKir, newField) && !needsRebuild("contract", "the reference in")) {
        const add = `${alterTable} ADD ${foreignKeyConstraint(this.newKir, table, column, newField)};`;
        step("add_foreign_key", "contract", add, `Check that column ${on} refers to '${toSnakeCase(newField.target)}'`);
      }
    }

    // The engine writes a default itself, so a default SQLite cannot change is only missed by other writers.
    const [oldDefault, newDefault] = [oldField, newField].map((field) => formatSqlDefault(field, this.options.dialect));
    if (isPg && oldField.type === newField.type && oldDefault !== newDefault) {
      const set = newDefault === undefined ? "DROP DEFAULT" : `SET DEFAULT ${newDefault}`;
      step("alter_column_default", "expand", `${alterTable} ALTER COLUMN ${quoteIdentifier(column)} ${set};`, `Change the default of column ${on}`);
    }
    return steps;
  }

  private formatMigrationScript(
    steps: DBMigrationStep[],
    destructiveSteps: DBMigrationStep[]
  ): string {
    const lines: string[] = [];
    lines.push(`-- ============================================================================`);
    lines.push(`-- Kerangka Database Migration (${this.options.dialect})`);
    lines.push(`-- Generated At: ${new Date().toISOString()}`);
    lines.push(`-- Phase: ${this.options.phase.toUpperCase()}`);
    lines.push(`-- Destructive Operations: ${destructiveSteps.length}`);
    lines.push(`-- ============================================================================`);

    // Prominently list destructive steps first (PLAN.md §8.4 & R19)
    if (destructiveSteps.length > 0) {
      lines.push(`\n-- !!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!`);
      lines.push(`-- WARNING: DESTRUCTIVE OPERATIONS DETECTED (${destructiveSteps.length})`);
      lines.push(`-- Review these steps carefully. They may result in data loss or lock tables.`);
      lines.push(`-- !!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!`);
      for (const d of destructiveSteps) {
        lines.push(`-- [DESTRUCTIVE] (${d.phase}) ${d.description}`);
      }
      lines.push(`-- !!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!\n`);
    }

    if (steps.length === 0) {
      lines.push(`\n-- No schema changes detected.\n`);
      return lines.join("\n");
    }

    let currentPhase = "";
    for (const step of steps) {
      if (this.options.phase === "all" && step.phase !== currentPhase) {
        currentPhase = step.phase;
        lines.push(`\n-- ----------------------------------------------------------------------------`);
        lines.push(
          `-- Phase: ${currentPhase.toUpperCase()} (${currentPhase === "expand" ? "Phase A: Backward-compatible" : "Phase B: Contract / Cleanup"})`
        );
        lines.push(`-- ----------------------------------------------------------------------------\n`);
      }

      lines.push(`-- ${step.description}${step.destructive ? " [DESTRUCTIVE]" : ""}`);
      lines.push(step.sql);
      lines.push("");
    }

    return lines.join("\n");
  }
}
