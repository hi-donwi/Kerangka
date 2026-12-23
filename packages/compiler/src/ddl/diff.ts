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
  DDLGenerator,
  declaredIndexes,
  formatSqlDefault,
  isSqlExpressionDefault,
  quoteIdentifier,
  quoteSqlString,
  referenceColumns,
  schemaStatements,
  sqlColumnType,
  SQLDialect,
  toSnakeCase,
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
  return {
    kir: "0.1",
    app: "imported",
    meta: {
      title: "Imported from SQL schema",
      timezone: "UTC",
      compiledAt: new Date().toISOString(),
      compilerVersion: "0.1.0",
    },
    entities: entitiesFromParsedTables(parseSqlSchema(sql)),
  };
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

    return {
      kir: "0.1",
      app: "imported",
      meta: {
        title: "Imported from SQLite database",
        timezone: "UTC",
        compiledAt: new Date().toISOString(),
        compilerVersion: "0.1.0",
      },
      entities: entitiesFromParsedTables(parsed),
    };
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

      const handledOldFields = new Set<string>();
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
          sql: `ALTER TABLE ${quoteIdentifier(tableName)} RENAME COLUMN ${quoteIdentifier(oldCol)} TO ${quoteIdentifier(newCol)};`,
          description: `Rename column '${oldCol}' to '${newCol}' via renamedFrom on '${tableName}'`,
        });

        handledOldFields.add(renameSource);
        handledNewFields.add(newFieldName);
      }

      // B. Added Columns (Expand phase)
      for (const [newFieldName, newField] of Object.entries(newFields)) {
        if (handledNewFields.has(newFieldName) || oldFields[newFieldName]) continue;

        const colName = toSnakeCase(newFieldName);
        const colDef = this.formatColumnDefinition(colName, newField);
        const sqliteDynamicDefault = !isPg && isSqlExpressionDefault(newField);
        if (sqliteDynamicDefault && this.options.phase !== "contract") {
          throw new UnsupportedSqlMigrationError(
            `SQLite cannot add column ${quoteIdentifier(colName)} to ${quoteIdentifier(tableName)} with a dynamic default using ALTER TABLE; rebuild the table and backfill it in a separate migration.`
          );
        }
        if (
          !isPg &&
          newField.required &&
          newField.default === undefined &&
          this.options.phase !== "contract"
        ) {
          throw new UnsupportedSqlMigrationError(
            `SQLite cannot add required column ${quoteIdentifier(colName)} to ${quoteIdentifier(tableName)} without a default to an existing table; add it nullable, backfill rows, then enforce the constraint in a separate table-rebuild migration.`
          );
        }
        const addColumnSql = `ALTER TABLE ${quoteIdentifier(tableName)} ADD COLUMN ${colDef};`;

        // Required field added without default is destructive in-place
        const isDestructive = Boolean(newField.required && newField.default === undefined);

        allSteps.push({
          type: "add_column",
          table: tableName,
          column: colName,
          destructive: isDestructive,
          phase: "expand",
          sql: addColumnSql,
          description: `Add column '${colName}' to '${tableName}'${isDestructive ? " [NOT NULL without default]" : ""}`,
        });

        if (newField.type === "ref" && newField.target) {
          const idxName = `idx_${tableName}_${colName}`;
          allSteps.push({
            type: "create_index",
            table: tableName,
            column: colName,
            destructive: false,
            phase: "expand",
            sql: `CREATE INDEX IF NOT EXISTS ${quoteIdentifier(idxName)} ON ${quoteIdentifier(tableName)} (${referenceColumns(this.newKir, colName)});`,
            description: `Create index '${idxName}' for reference field '${colName}' on '${tableName}'`,
          });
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
        if (handledOldFields.has(oldFieldName) || newFields[oldFieldName]) continue;

        const colName = toSnakeCase(oldFieldName);
        const dropColSql = isPg
          ? `ALTER TABLE ${quoteIdentifier(tableName)} DROP COLUMN IF EXISTS ${quoteIdentifier(colName)} CASCADE;`
          : `ALTER TABLE ${quoteIdentifier(tableName)} DROP COLUMN ${quoteIdentifier(colName)};`;

        // The foreign-key index on a dropped reference column goes before it: SQLite keeps a column that is indexed.
        if (oldField.type === "ref" && oldField.target) {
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
        const newField = newFields[fieldName];
        if (!newField || handledOldFields.has(fieldName)) continue;

        const colName = toSnakeCase(fieldName);

        // Type modification (Contract phase - Destructive)
        if (
          oldField.type !== newField.type ||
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
          const alterTypeSql = isPg
            ? `ALTER TABLE ${quoteIdentifier(tableName)} ALTER COLUMN ${quoteIdentifier(colName)} TYPE ${typeSql} USING ${quoteIdentifier(colName)}::${typeSql};`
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
        (s) => s.type === "alter_column_type" || s.type === "alter_column_nullability"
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

  private formatColumnDefinition(colName: string, field: FieldDefinition): string {
    const typeSql = sqlColumnType(this.newKir, field, this.options.dialect);
    const constraints: string[] = [];

    if (field.required) {
      constraints.push("NOT NULL");
    }

    if (field.unique) {
      constraints.push("UNIQUE");
    }

    if (field.type === "enum" && field.values && field.values.length > 0) {
      const valList = field.values.map(quoteSqlString).join(", ");
      constraints.push(`CHECK (${quoteIdentifier(colName)} IN (${valList}))`);
    }

    const defaultSql = formatSqlDefault(field, this.options.dialect);
    if (defaultSql !== undefined) constraints.push(`DEFAULT ${defaultSql}`);

    return `${quoteIdentifier(colName)} ${typeSql}${constraints.length > 0 ? " " + constraints.join(" ") : ""}`;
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
