/**
 * Kerangka SQL DDL Generator
 * Specification Version: 0.1
 * Status: Draft
 * License: Apache-2.0
 */

import { createHash } from "node:crypto";
import { FieldDefinition, KIRDocument } from "../types.js";

export type SQLDialect = "postgres" | "sqlite";

export interface DDLOptions {
  dialect?: SQLDialect;
  schema?: string;
  includeAuditColumns?: boolean;
  includeDrop?: boolean;
  /** The entities to create tables for, in a database that holds the tables of the others. All when left out. */
  entities?: readonly string[];
}

export function toSnakeCase(str: string): string {
  return str
    .replace(/([a-z0-9])([A-Z])/g, "$1_$2")
    .replace(/[-\s]+/g, "_")
    .toLowerCase();
}

export function quoteIdentifier(identifier: string): string {
  return `"${identifier.replace(/"/g, '""')}"`;
}

export function quoteSqlString(value: string): string {
  return `'${value.replace(/'/g, "''")}'`;
}

export function isSqlExpressionDefault(field: FieldDefinition): boolean {
  return (
    (field.type === "date" && field.default === "today()") ||
    ((field.type === "datetime" || field.type === "instant") && field.default === "now()")
  );
}

export function formatSqlDefault(field: FieldDefinition, dialect: SQLDialect): string | undefined {
  if (field.default === undefined) return undefined;

  if (typeof field.default === "string") {
    if (isSqlExpressionDefault(field)) {
      if (field.default === "today()") {
        return dialect === "postgres" ? "CURRENT_DATE" : "(date('now'))";
      }
      if (field.type === "instant") {
        return dialect === "postgres"
          ? "CURRENT_TIMESTAMP"
          : "(strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))";
      }
      return dialect === "postgres" ? "CURRENT_TIMESTAMP" : "(datetime('now'))";
    }
    return quoteSqlString(field.default);
  }

  if (typeof field.default === "boolean") {
    return dialect === "postgres" ? (field.default ? "TRUE" : "FALSE") : field.default ? "1" : "0";
  }

  // A list or an object is stored as its JSON text, which is what the column holds.
  if (typeof field.default === "object" && field.default !== null) {
    return quoteSqlString(JSON.stringify(field.default));
  }

  return String(field.default);
}

/**
 * The SQL type of the column a field is stored in, without its constraints. A reference holds the
 * key of a record of its target, so its column has the type of that key: a database refuses a
 * foreign key between two types.
 */
export function sqlColumnType(kir: KIRDocument, field: FieldDefinition, dialect: SQLDialect): string {
  const isPg = dialect === "postgres";
  const key = keyOfReference(kir, field);
  switch (key?.type ?? field.type) {
    case "int":
    case "integer":
      return "INTEGER";
    case "decimal": {
      const { precision = 14, scale = 2 } = key ?? field;
      return isPg ? `NUMERIC(${precision}, ${scale})` : "NUMERIC";
    }
    case "boolean":
    case "bool":
      return isPg ? "BOOLEAN" : "INTEGER";
    case "date":
      return isPg ? "DATE" : "TEXT";
    case "datetime":
    case "timestamp":
    case "instant":
      return isPg ? "TIMESTAMPTZ" : "TEXT";
    case "time":
      return isPg ? "TIME" : "TEXT";
    case "uuid":
      return isPg ? "UUID" : "TEXT";
    case "enum":
      return isPg ? "VARCHAR(64)" : "TEXT";
    case "list":
    case "json":
      return isPg ? "JSONB" : "TEXT";
    // A number stored as text sorts and compares as text, so `10` came before `9`.
    case "float":
      return isPg ? "DOUBLE PRECISION" : "REAL";
    default:
      return "TEXT";
  }
}

/** The key field a reference points at. A key can be a reference itself, as in a one-to-one relation. */
function keyOfReference(kir: KIRDocument, field: FieldDefinition): FieldDefinition | undefined {
  const seen = new Set<FieldDefinition>();
  let key: FieldDefinition | undefined = field;
  while (key?.type === "ref" && key.target && !seen.has(key)) {
    seen.add(key);
    const target: KIRDocument["entities"][string] | undefined = kir.entities[key.target];
    key = target?.fields[target.key || "id"];
  }
  return key === field || key?.type === "ref" ? undefined : key;
}

/** Whether the column of a field can have a foreign key: an embedded record is stored in the row itself. */
function isForeignKey(kir: KIRDocument, field: FieldDefinition): field is FieldDefinition & { target: string } {
  return field.type === "ref" && field.target !== undefined && !kir.entities[field.target]?.embedded;
}

/** Creates a PostgreSQL schema, and has the statements after it use it. */
export function schemaStatements(schema: string): string {
  const name = quoteIdentifier(schema);
  return `CREATE SCHEMA IF NOT EXISTS ${name};\nSET search_path TO ${name}, public;`;
}

function tenantColumnOf(kir: KIRDocument): string | undefined {
  return kir.multitenancy?.strategy === "discriminator" ? toSnakeCase(kir.multitenancy.field ?? "tenantId") : undefined;
}

/** The columns of a reference's index, and of its foreign key: a tenant's record points within the tenant. */
export function referenceColumns(kir: KIRDocument, column: string): string {
  const tenant = tenantColumnOf(kir);
  return (tenant === undefined || tenant === column ? [column] : [tenant, column]).map(quoteIdentifier).join(", ");
}

/**
 * The statements that create the indexes an entity declares, by the name of each. A list is read within
 * one tenant, so the tenant comes first.
 *
 * The name says what is indexed, and ends in a hash of all of it. PostgreSQL cuts a name at 63 bytes and
 * `IF NOT EXISTS` looks at nothing else, so without the hash one index could stand in for another.
 */
export function declaredIndexes(kir: KIRDocument, entityName: string): Map<string, string> {
  const table = toSnakeCase(entityName);
  const tenant = tenantColumnOf(kir);
  return new Map(
    (kir.entities[entityName]?.indexes ?? []).map(({ fields }) => {
      const declared = fields.map(({ field, direction }) => ({ column: toSnakeCase(field), direction }));
      const columns = declared.some(({ column }) => column === tenant) || tenant === undefined
        ? declared
        : [{ column: tenant, direction: "asc" }, ...declared];
      const on = `${quoteIdentifier(table)} (${columns
        .map(({ column, direction }) => `${quoteIdentifier(column)}${direction === "desc" ? " DESC" : ""}`)
        .join(", ")})`;
      const hash = createHash("sha256").update(on).digest("hex").slice(0, 8);
      const name = `idx_${[table, ...declared.map(({ column }) => column)].join("_").slice(0, 50)}_${hash}`;
      return [name, `CREATE INDEX IF NOT EXISTS ${quoteIdentifier(name)} ON ${on};`];
    })
  );
}

export class DDLGenerator {
  private readonly kir: KIRDocument;
  private readonly options: Required<DDLOptions>;

  constructor(kir: KIRDocument, options: DDLOptions = {}) {
    this.kir = kir;
    this.options = {
      dialect: options.dialect ?? "postgres",
      schema: options.schema ?? "",
      includeAuditColumns: options.includeAuditColumns ?? true,
      includeDrop: options.includeDrop ?? false,
      entities: options.entities ?? Object.keys(kir.entities),
    };
  }

  static generate(kir: KIRDocument, options?: DDLOptions): string {
    const gen = new DDLGenerator(kir, options);
    return gen.generate();
  }

  /** The statements that create each table, in the order they have to run. */
  static generateTables(kir: KIRDocument, options?: DDLOptions): Map<string, string> {
    return new DDLGenerator(kir, options).tables();
  }

  generate(): string {
    const isPg = this.options.dialect === "postgres";
    const lines: string[] = [];

    lines.push(`-- ============================================================================`);
    lines.push(`-- Kerangka Generated DDL (${isPg ? "PostgreSQL" : "SQLite"})`);
    lines.push(`-- Application: ${this.kir.app} (v${this.kir.meta.version})`);
    lines.push(`-- Generated At: ${new Date().toISOString()}`);
    lines.push(`-- Compiler Version: ${this.kir.meta.compilerVersion}`);
    lines.push(`-- ============================================================================\n`);

    if (isPg && this.options.schema) {
      lines.push(schemaStatements(this.options.schema), "");
    }

    return [...lines, ...this.tables().values()].join("\n");
  }

  private tables(): Map<string, string> {
    const isPg = this.options.dialect === "postgres";
    const tables = new Map<string, string>();
    const tenantConfig = this.kir.multitenancy;
    const hasDiscriminatorTenant = tenantConfig?.strategy === "discriminator";
    const tenantColName = hasDiscriminatorTenant ? toSnakeCase(tenantConfig.field ?? "tenantId") : null;

    // PostgreSQL refuses a foreign key to a table that is not there yet. One to a later table is
    // added as soon as that table is: entities refer to each other in any order, and in circles.
    const missing = new Set(this.options.entities);
    const waiting: Array<{ target: string; sql: string }> = [];

    // Process tables
    for (const [entityName, entity] of Object.entries(this.kir.entities)) {
      if (!missing.delete(entityName)) continue;
      const lines: string[] = [];
      const tableName = toSnakeCase(entityName);
      const pkField = entity.key || "id";

      if (this.options.includeDrop) {
        const cascade = isPg ? " CASCADE" : "";
        lines.push(`DROP TABLE IF EXISTS ${quoteIdentifier(tableName)}${cascade};`);
      }

      lines.push(`CREATE TABLE IF NOT EXISTS ${quoteIdentifier(tableName)} (`);

      const colDefs: string[] = [];
      const constraints: string[] = [];
      const indexStatements: string[] = [];
      const systemColumnUpgrades: string[] = [];
      const declaredColumns = new Set(Object.keys(entity.fields).map(toSnakeCase));

      // 1. Tenant column if multitenant discriminator, unless the model declares it as a field
      if (tenantColName && !declaredColumns.has(tenantColName)) {
        colDefs.push(`  ${quoteIdentifier(tenantColName)} VARCHAR(64) NOT NULL`);
      }

      // 2. Ensure primary key column exists even if implicit (e.g. default 'id')
      const pkCol = toSnakeCase(pkField);
      if (!entity.fields[pkField] && !entity.fields[pkCol]) {
        colDefs.push(`  ${quoteIdentifier(pkCol)} TEXT NOT NULL`);
      }

      // 3. Entity fields
      for (const [fieldName, field] of Object.entries(entity.fields)) {
        const colName = toSnakeCase(fieldName);
        const isPk = fieldName === pkField || colName === tenantColName;
        const colSql = this.mapColumnType(colName, field, isPk);
        colDefs.push(`  ${colSql}`);

        // Track foreign key indexes
        if (isForeignKey(this.kir, field)) {
          const targetTable = toSnakeCase(field.target);
          const targetPk = toSnakeCase(this.kir.entities[field.target]?.key ?? "id");
          const columns = referenceColumns(this.kir, colName);
          const constraint =
            `CONSTRAINT ${quoteIdentifier(`fk_${tableName}_${colName}`)} FOREIGN KEY (${columns}) ` +
            `REFERENCES ${quoteIdentifier(targetTable)} (${referenceColumns(this.kir, targetPk)})`;
          if (isPg && missing.has(field.target)) {
            const add = `ALTER TABLE ${quoteIdentifier(tableName)} ADD ${constraint};`;
            waiting.push({
              target: field.target,
              sql: `DO $kerangka$ BEGIN ${add} EXCEPTION WHEN duplicate_object THEN NULL; END $kerangka$;`,
            });
          } else {
            constraints.push(`  ${constraint}`);
          }
          indexStatements.push(
            `CREATE INDEX IF NOT EXISTS ${quoteIdentifier(`idx_${tableName}_${colName}`)} ON ${quoteIdentifier(tableName)} (${columns});`
          );
        }
      }

      // 3. Audit Columns
      if (this.options.includeAuditColumns) {
        const auditColumns: Array<[string, string]> = isPg
          ? [
              ['created_at', 'TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP'],
              ['updated_at', 'TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP'],
            ]
          : [
              ['created_at', "TEXT NOT NULL DEFAULT (datetime('now'))"],
              ['updated_at', "TEXT NOT NULL DEFAULT (datetime('now'))"],
            ];

        for (const [columnName, definition] of auditColumns) {
          if (!declaredColumns.has(columnName)) {
            colDefs.push(`  ${quoteIdentifier(columnName)} ${definition}`);
          }
        }

        if (!declaredColumns.has("created_by")) {
          colDefs.push(`  ${quoteIdentifier("created_by")} VARCHAR(64)`);
        }
        if (!declaredColumns.has("updated_by")) {
          colDefs.push(`  ${quoteIdentifier("updated_by")} VARCHAR(64)`);
        }
      }

      // Runtime-owned columns used by every store. PostgreSQL also receives idempotent
      // ALTER statements so regenerating this schema upgrades tables created before these
      // columns were part of the generated contract.
      const systemColumns: Array<[string, string]> = isPg
        ? [
            ["version", "INTEGER NOT NULL DEFAULT 1"],
            ["deleted", "BOOLEAN NOT NULL DEFAULT FALSE"],
            ["deleted_at", "TIMESTAMPTZ"],
          ]
        : [
            ["version", "INTEGER NOT NULL DEFAULT 1"],
            ["deleted", "INTEGER NOT NULL DEFAULT 0"],
            ["deleted_at", "TEXT"],
          ];
      for (const [columnName, definition] of systemColumns) {
        if (declaredColumns.has(columnName)) continue;
        colDefs.push("  " + quoteIdentifier(columnName) + " " + definition);
        if (isPg) {
          systemColumnUpgrades.push(
            "ALTER TABLE " + quoteIdentifier(tableName) + " ADD COLUMN IF NOT EXISTS " +
              quoteIdentifier(columnName) + " " + definition + ";"
          );
        }
      }

      // 4. Primary Key constraint
      const pkColName = toSnakeCase(pkField);
      if (tenantColName) {
        constraints.push(
          `  CONSTRAINT ${quoteIdentifier(`pk_${tableName}`)} PRIMARY KEY (${quoteIdentifier(tenantColName)}, ${quoteIdentifier(pkColName)})`
        );
      } else {
        constraints.push(
          `  CONSTRAINT ${quoteIdentifier(`pk_${tableName}`)} PRIMARY KEY (${quoteIdentifier(pkColName)})`
        );
      }

      const allTableElements = [...colDefs, ...constraints];
      lines.push(allTableElements.join(",\n"));
      lines.push(`);\n`);
      if (systemColumnUpgrades.length > 0) {
        lines.push(...systemColumnUpgrades, "");
      }

      // Add tenant index if applicable
      if (tenantColName) {
        indexStatements.push(
          `CREATE INDEX IF NOT EXISTS ${quoteIdentifier(`idx_${tableName}_tenant`)} ON ${quoteIdentifier(tableName)} (${quoteIdentifier(tenantColName)});`
        );
      }

      indexStatements.push(...declaredIndexes(this.kir, entityName).values());

      // Emit indexes
      if (indexStatements.length > 0) {
        lines.push(indexStatements.join("\n"));
        lines.push("");
      }

      const now = waiting.filter(({ target }) => target === entityName);
      if (now.length > 0) lines.push(...now.map(({ sql }) => sql), "");
      tables.set(entityName, lines.join("\n"));
    }

    return tables;
  }

  private mapColumnType(colName: string, field: FieldDefinition, isPk: boolean): string {
    const typeSql = sqlColumnType(this.kir, field, this.options.dialect);
    const constraints: string[] = [];
    if (field.type === "enum" && field.values && field.values.length > 0) {
      const valList = field.values.map(quoteSqlString).join(", ");
      constraints.push(`CHECK (${quoteIdentifier(colName)} IN (${valList}))`);
    }

    if (field.required || isPk) {
      constraints.push("NOT NULL");
    }

    if (field.unique && !isPk) {
      constraints.push("UNIQUE");
    }

    if (field.min !== undefined && ["int", "decimal"].includes(field.type)) {
      constraints.push(`CHECK (${quoteIdentifier(colName)} >= ${field.min})`);
    }

    if (field.max !== undefined && ["int", "decimal"].includes(field.type)) {
      constraints.push(`CHECK (${quoteIdentifier(colName)} <= ${field.max})`);
    }

    const defaultSql = formatSqlDefault(field, this.options.dialect);
    if (defaultSql !== undefined) constraints.push(`DEFAULT ${defaultSql}`);

    return `${quoteIdentifier(colName)} ${typeSql}${constraints.length > 0 ? " " + constraints.join(" ") : ""}`;
  }
}
