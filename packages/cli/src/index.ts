/**
 * @kerangka/cli
 * Command line developer interface for Kerangka.
 *
 * Status: Draft 0.1
 * License: Apache-2.0
 */

import { createRequire } from "node:module";

// Read from package.json so `kerangka --version` cannot drift from the published version.
// The relative path holds from both src/ and dist/.
const requirePackage = createRequire(import.meta.url);
const packageMetadata = requirePackage("../package.json") as { version: string };

export const VERSION = packageMetadata.version;
export * from "./commands/check.js";
export * from "./commands/lint.js";
export * from "./commands/build.js";
export * from "./commands/ddl.js";
export * from "./commands/db.js";
export * from "./commands/expand.js";
export * from "./commands/stats.js";
export * from "./commands/test.js";
export * from "./commands/openapi.js";
export * from "./commands/asyncapi.js";
export * from "./commands/graphql.js";
export * from "./commands/mcp.js";
export * from "./commands/uidl.js";
export * from "./commands/screens.js";
export * from "./commands/dev.js";
export * from "./commands/codegen.js";
export * from "./commands/diff.js";
export * from "./commands/compose.js";
export * from "./commands/emit.js";
export * from "./commands/graph.js";
export * from "./commands/init.js";
export * from "./commands/add.js";
export * from "./commands/serve.js";
export * from "./commands/run.js";
export * from "./commands/pkg.js";
export * from "./commands/verify.js";
export * from "./commands/decisions.js";
export * from "./commands/scaffold.js";
export * from "./commands/switch.js";
export * from "./starters.js";


