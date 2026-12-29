/**
 * Node entry of @kerangka/compiler: exports that need Node built-ins at call time.
 * The root entry stays portable for Workers and other Web runtimes.
 * License: Apache-2.0
 */

export { loadSqliteSchema } from "../ddl/sqlite-introspect.js";
