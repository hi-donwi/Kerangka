/**
 * Kerangka SQL DDL Generator
 * Specification Version: 0.1
 * Status: Draft
 * License: Apache-2.0
 */

import { FieldDefinition, KIRDocument } from "../types.js";

export type SQLDialect = "postgres" | "sqlite";

export interface DDLOptions {
  dialect?: SQLDialect;
  schema?: string;
  includeAuditColumns?: boolean;
  includeDrop?: boolean;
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
    };
  }

  static generate(kir: KIRDocument, options?: DDLOptions): string {
    const gen = new DDLGenerator(kir, options);
    return gen.generate();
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
      const schemaName = quoteIdentifier(this.options.schema);
      lines.push(`CREATE SCHEMA IF NOT EXISTS ${schemaName};`);
      lines.push(`SET search_path TO ${schemaName}, public;\n`);
    }

    const tenantConfig = this.kir.multitenancy;
    const hasDiscriminatorTenant = tenantConfig?.strategy === "discriminator";
    const tenantColName = hasDiscriminatorTenant ? toSnakeCase(tenantConfig.field ?? "tenantId") : null;

    // Process tables
    for (const [entityName, entity] of Object.entries(this.kir.entities)) {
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

      // 1. Tenant column if multitenant discriminator
      if (tenantColName) {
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
        const isPk = fieldName === pkField;
        const colSql = this.mapColumnType(colName, field, isPk);
        colDefs.push(`  ${colSql}`);

        // Track foreign key indexes
        if (field.type === "ref" && field.target) {
          const targetTable = toSnakeCase(field.target);
          const targetPk = toSnakeCase(this.kir.entities[field.target]?.key ?? "id");
          constraints.push(
            `  CONSTRAINT ${quoteIdentifier(`fk_${tableName}_${colName}`)} FOREIGN KEY (${quoteIdentifier(colName)}) REFERENCES ${quoteIdentifier(targetTable)} (${quoteIdentifier(targetPk)})`
          );
          indexStatements.push(
            `CREATE INDEX IF NOT EXISTS ${quoteIdentifier(`idx_${tableName}_${colName}`)} ON ${quoteIdentifier(tableName)} (${quoteIdentifier(colName)});`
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

      // Emit indexes
      if (indexStatements.length > 0) {
        lines.push(indexStatements.join("\n"));
        lines.push("");
      }
    }

    return lines.join("\n");
  }

  private mapColumnType(colName: string, field: FieldDefinition, isPk: boolean): string {
    const isPg = this.options.dialect === "postgres";
    let typeSql = "";
    const constraints: string[] = [];

    switch (field.type) {
      case "string":
      case "email":
        typeSql = isPg ? "TEXT" : "TEXT";
        break;

      case "int":
      case "integer":
        typeSql = isPg ? "INTEGER" : "INTEGER";
        break;

      case "decimal":
        if (isPg) {
          const p = field.precision ?? 14;
          const s = field.scale ?? 2;
          typeSql = `NUMERIC(${p}, ${s})`;
        } else {
          typeSql = "NUMERIC";
        }
        break;

      case "boolean":
      case "bool":
        typeSql = isPg ? "BOOLEAN" : "INTEGER";
        break;

      case "date":
        typeSql = isPg ? "DATE" : "TEXT";
        break;

      case "datetime":
      case "instant":
        typeSql = isPg ? "TIMESTAMPTZ" : "TEXT";
        break;

      case "time":
        typeSql = isPg ? "TIME" : "TEXT";
        break;

      case "uuid":
        typeSql = isPg ? "UUID" : "TEXT";
        break;

      case "enum": {
        typeSql = isPg ? "VARCHAR(64)" : "TEXT";
        if (field.values && field.values.length > 0) {
          const valList = field.values.map(quoteSqlString).join(", ");
          constraints.push(`CHECK (${quoteIdentifier(colName)} IN (${valList}))`);
        }
        break;
      }

      case "ref":
        typeSql = isPg ? "VARCHAR(64)" : "TEXT";
        break;

      case "list":
        typeSql = isPg ? "JSONB" : "TEXT";
        break;

      case "json":
        typeSql = isPg ? "JSONB" : "TEXT";
        break;

      // A number stored as text sorts and compares as text, so `10` came before `9`.
      case "float":
        typeSql = isPg ? "DOUBLE PRECISION" : "REAL";
        break;

      default:
        typeSql = isPg ? "TEXT" : "TEXT";
        break;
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
