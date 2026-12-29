/**
 * The physical tables of the D1 store, their columns and how a column is read back. The DDL
 * comes from `@kerangka/compiler`; the store only adds what it keeps on its own account.
 * License: Apache-2.0
 */

import {
  columnOf,
  generateDDL,
  isDeclaredProperty,
  quoteIdentifier,
  tenantColumn,
  toSnakeCase,
  uniqueIndex,
  type KIRDocument,
} from "@kerangka/compiler";
import { UnknownFieldError } from "@kerangka/ports";
import type { D1DatabaseLike } from "../d1.js";
import { execSqlScript } from "../ddl.js";
import {
  OP_COLUMN,
  checkFieldName,
  columnType,
  deserializeRow,
  numberInText,
  propertyOfColumn,
  readingsFor,
  serializeField,
  serializeValue,
  tenantFieldOf,
  type ColumnReading,
  type TableColumn,
} from "./records.js";

export { OP_COLUMN, type ColumnReading, type TableColumn } from "./records.js";

/** The runtime columns every table has, so a guard can name the write that changed a row. */
export const RUNTIME_COLUMNS: ReadonlyArray<readonly [string, string]> = [
  ["version", "INTEGER DEFAULT 1"],
  ["deleted", "INTEGER DEFAULT 0"],
  ["deleted_at", "TEXT"],
  [OP_COLUMN, "TEXT"],
];

export class TableSchema {
  private readonly known = new Map<string, Map<string, TableColumn>>();
  private readonly readingsByEntity = new Map<string, Map<string, ColumnReading>>();
  private readonly indexed = new Set<string>();

  constructor(
    readonly d1: D1DatabaseLike,
    readonly kir?: KIRDocument
  ) {}

  clear(): void {
    this.known.clear();
    this.readingsByEntity.clear();
  }

  /** The columns of a table, or undefined when there is no such table. */
  async tableColumns(table: string): Promise<ReadonlyMap<string, TableColumn> | undefined> {
    let columns = this.known.get(table);
    if (!columns) {
      const rows = await this.d1
        .prepare(`PRAGMA table_info(${quoteIdentifier(table)})`)
        .all<{ name: string; type: string; notnull: number }>();
      columns = new Map(
        rows.results.map(({ name, type, notnull }) => [name, { numeric: /INT|REAL|FLOA|DOUB|NUMERIC/i.test(type), notNull: notnull === 1 }])
      );
      this.known.set(table, columns);
    }
    return columns.size > 0 ? columns : undefined;
  }

  async hasColumn(table: string, column: string): Promise<boolean> {
    return (await this.tableColumns(table))?.has(column) ?? false;
  }

  async columnNames(table: string): Promise<Set<string>> {
    return new Set((await this.tableColumns(table))?.keys() ?? []);
  }

  async refreshColumns(table: string): Promise<ReadonlyMap<string, TableColumn> | undefined> {
    this.known.delete(table);
    return this.tableColumns(table);
  }

  async addColumn(table: string, column: string, definition: string): Promise<void> {
    if (await this.hasColumn(table, column)) return;
    try {
      await execSqlScript(this.d1, `ALTER TABLE ${quoteIdentifier(table)} ADD COLUMN ${quoteIdentifier(column)} ${definition};`);
    } catch (err) {
      if (!(await this.hasColumn(table, column))) throw err;
    }
    this.known.delete(table);
  }

  async ensureRuntimeColumns(table: string): Promise<void> {
    for (const [column, definition] of RUNTIME_COLUMNS) await this.addColumn(table, column, definition);
  }

  async initSchema(): Promise<void> {
    if (!this.kir) throw new Error("Cannot initialize schema: No KIR document was provided to D1Store.");
    await execSqlScript(this.d1, generateDDL(this.kir, { dialect: "sqlite" }));
    this.clear();
    for (const entityName of Object.keys(this.kir.entities)) {
      const table = toSnakeCase(entityName);
      await this.ensureRuntimeColumns(table);
      await this.ensureUniqueIndexes(entityName);
    }
  }

  /** Creates a table from the first record stored, or adds what the record needs to an existing one. */
  async ensureTable(entityName: string, record: Record<string, unknown>): Promise<void> {
    const table = toSnakeCase(entityName);
    if (!(await this.tableColumns(table))) return this.createTable(entityName, table, record);
    await this.addMissingColumns(entityName, table, record);
    await this.ensureRuntimeColumns(table);
    await this.ensureUniqueIndexes(entityName);
  }

  private async createTable(entityName: string, table: string, record: Record<string, unknown>): Promise<void> {
    const pkCol = this.getPkColumn(entityName);
    const columns = new Map<string, string>([[pkCol, "TEXT PRIMARY KEY"]]);
    for (const [property, value] of Object.entries(record)) {
      const column = this.writeColumn(entityName, property);
      if (this.kir?.entities[entityName] && !isDeclaredProperty(this.kir, entityName, property)) {
        throw new UnknownFieldError(entityName, property);
      }
      if (!columns.has(column)) columns.set(column, columnType(value));
    }
    const runtime: Array<readonly [string, string]> = [
      [this.getTenantColumn(), "TEXT"],
      ["deleted", "INTEGER DEFAULT 0"],
      ["deleted_at", "TEXT"],
      ["created_at", "TEXT DEFAULT (datetime('now'))"],
      ["updated_at", "TEXT DEFAULT (datetime('now'))"],
      ...RUNTIME_COLUMNS,
    ];
    for (const [column, definition] of runtime) if (!columns.has(column)) columns.set(column, definition);
    const definitions = [...columns].map(([column, definition]) => `${quoteIdentifier(column)} ${definition}`);
    await execSqlScript(this.d1, `CREATE TABLE IF NOT EXISTS ${quoteIdentifier(table)} (${definitions.join(", ")});`);
    this.known.delete(table);
    await this.ensureUniqueIndexes(entityName);
  }

  async addMissingColumns(entityName: string, table: string, values: Record<string, unknown>): Promise<void> {
    const columns = await this.columnNames(table);
    for (const [property, value] of Object.entries(values)) {
      const column = this.writeColumn(entityName, property);
      if (columns.has(column)) continue;
      if (this.kir?.entities[entityName] && !isDeclaredProperty(this.kir, entityName, property)) {
        throw new UnknownFieldError(entityName, property);
      }
      columns.add(column);
      await execSqlScript(this.d1, `ALTER TABLE ${quoteIdentifier(table)} ADD COLUMN ${quoteIdentifier(column)} ${columnType(value)};`);
      this.known.delete(table);
    }
  }

  /** Keeps a `unique` field apart with the index the compiler generates. */
  async ensureUniqueIndexes(entityName: string): Promise<void> {
    const entity = this.kir?.entities[entityName];
    if (!entity) return;
    const table = toSnakeCase(entityName);
    const columns = await this.tableColumns(table);
    if (!columns) return;
    for (const [field, def] of Object.entries(entity.fields ?? {})) {
      if (!def.unique || field === (entity.key ?? "id")) continue;
      const column = toSnakeCase(field);
      const key = `${table}.${column}`;
      if (!columns.has(column) || this.indexed.has(key)) continue;
      await execSqlScript(this.d1, uniqueIndex(this.kir!, table, column).sql);
      this.indexed.add(key);
    }
  }

  readings(entityName: string): Map<string, ColumnReading> {
    let known = this.readingsByEntity.get(entityName);
    if (!known) {
      known = readingsFor(this.kir, entityName, this.getTenantColumn(), this.tenantField());
      this.readingsByEntity.set(entityName, known);
    }
    return known;
  }

  deserializeRow(entityName: string, row: Record<string, unknown>): Record<string, unknown> {
    return deserializeRow(entityName, row, this.readings(entityName));
  }

  /** A record as the caller sees it, from the values a write holds (property names). */
  publicRecord(entityName: string, values: Record<string, unknown>): Record<string, unknown> {
    const row: Record<string, unknown> = {};
    for (const [property, value] of Object.entries(values)) {
      try {
        row[this.writeColumn(entityName, property)] = serializeValue(value);
      } catch {
        row[toSnakeCase(property)] = value;
      }
    }
    return this.deserializeRow(entityName, row);
  }

  readColumn(entityName: string, property: string, columns: ReadonlyMap<string, TableColumn> | undefined): string | undefined {
    const column = columnOf(this.kir, entityName, property);
    if (column !== undefined && columns?.has(column)) {
      const numberInTextColumn = numberInText(this.kir, entityName, property) && columns.get(column)?.numeric === false;
      return numberInTextColumn ? `CAST(NULLIF(${quoteIdentifier(column)}, '') AS REAL)` : quoteIdentifier(column);
    }
    if (column !== undefined && isDeclaredProperty(this.kir, entityName, property)) return undefined;
    throw new UnknownFieldError(entityName, property);
  }

  checkField(entityName: string, property: string): void {
    checkFieldName(this.kir, entityName, property);
  }

  /** The column a write stores a property in. A name that cannot be a column is refused. */
  writeColumn(entityName: string, property: string): string {
    const column = columnOf(this.kir, entityName, property);
    if (column === undefined) throw new UnknownFieldError(entityName, property);
    if (this.kir?.entities[entityName] && !isDeclaredProperty(this.kir, entityName, property)) {
      throw new UnknownFieldError(entityName, property);
    }
    return column;
  }

  serializeField(entityName: string, property: string, value: unknown): unknown {
    return serializeField(this.kir, entityName, property, value);
  }

  serializeValue(value: unknown): unknown {
    return serializeValue(value);
  }

  getPkColumn(entityName: string): string {
    return toSnakeCase(this.kir?.entities[entityName]?.key ?? "id");
  }

  getTenantColumn(): string {
    return tenantColumn(this.kir) ?? "tenant_id";
  }

  tenantField(): string {
    return tenantFieldOf(this.kir);
  }

  propertyOf(column: string): string | undefined {
    return propertyOfColumn(this.kir, column);
  }
}
