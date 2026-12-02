/**
 * Read the generated DDL back, table by table.
 *
 * The canvas shows the SQL the generator wrote, not a second rendering of the model,
 * so what a reviewer reads is what a migration would run.
 */

/** The table name the generator derives from an entity or field name. */
export function snakeCase(name: string): string {
  return name
    .replace(/([a-z0-9])([A-Z])/g, "$1_$2")
    .replace(/([A-Z]+)([A-Z][a-z])/g, "$1_$2")
    .replace(/[^A-Za-z0-9_]/g, "_")
    .toLowerCase();
}

const escape = (value: string) => value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/** The CREATE TABLE statement for one table, with the indexes declared on it. */
export function tableStatement(ddl: string, table: string): string | undefined {
  const head = new RegExp(`^CREATE TABLE (?:IF NOT EXISTS )?"?${escape(table)}"? \\(`, "m").exec(ddl);
  if (!head) return undefined;
  const end = ddl.indexOf("\n);", head.index);
  if (end < 0) return undefined;
  const statement = ddl.slice(head.index, end + 3);
  const indexes = ddl.match(new RegExp(`^CREATE (?:UNIQUE )?INDEX[^;]* ON "?${escape(table)}"?\\b[^;]*;`, "gm")) ?? [];
  return [statement, ...indexes].join("\n");
}

export interface SqlColumn {
  name: string;
  line: string;
}

/** The column lines of a CREATE TABLE statement, constraints left out. */
export function tableColumns(statement: string): SqlColumn[] {
  const open = statement.indexOf("(");
  const close = statement.indexOf("\n);");
  if (open < 0 || close < 0) return [];
  return statement
    .slice(open + 1, close)
    .split("\n")
    .map((line) => line.trim().replace(/,$/, ""))
    .filter((line) => line.length > 0 && !/^(CONSTRAINT|PRIMARY KEY|UNIQUE|FOREIGN KEY|CHECK)\b/i.test(line))
    .map((line) => ({ name: line.split(/\s+/)[0]!.replace(/"/g, ""), line }));
}

/** The primary-key columns a CREATE TABLE statement declares. */
export function primaryKey(statement: string): string[] {
  const match = /PRIMARY KEY \(([^)]+)\)/i.exec(statement);
  return match ? match[1]!.split(",").map((column) => column.trim().replace(/"/g, "")) : [];
}
