/**
 * Kerangka CLI - emit command
 * Specification Version: 0.1
 * Status: Draft
 * License: Apache-2.0
 */

import { composeCommand, type ComposeCommandOptions } from "./compose.js";
import { openapiCommand } from "./openapi.js";
import { asyncapiCommand, type AsyncAPICommandOptions } from "./asyncapi.js";
import { jsonSchemaCommand, type JSONSchemaCommandOptions } from "./json-schema.js";
import { graphqlCommand } from "./graphql.js";
import { mcpCommand } from "./mcp.js";
import { uidlCommand } from "./uidl.js";
import { screensCommand } from "./screens.js";
import { ddlCommand } from "./ddl.js";
import { codegenCommand } from "./codegen.js";
import type { TargetLanguage } from "@kerangka/compiler";

export interface EmitCommandOptions extends ComposeCommandOptions {
  dialect?: string;
  packageName?: string;
  target?: string;
  broker?: "kafka" | "amqp" | "nats" | "websocket";
  host?: string;
  topic?: string;
  entity?: string;
  event?: string;
  strict?: boolean;
  includeOperationalRoutes?: boolean;
  /** For `openapi`, as `kerangka openapi --base-path` takes it. */
  basePath?: string;
  id?: string;
}

export function emitCommand(
  target: string,
  filePath: string,
  options: EmitCommandOptions = {}
): boolean {
  switch (target) {
    case "compose":
      return composeCommand(filePath, options);

    case "openapi":
      return openapiCommand(filePath, options.output, {
        includeOperationalRoutes: options.includeOperationalRoutes,
        basePath: options.basePath,
      });

    case "asyncapi":
      return asyncapiCommand(filePath, {
        output: options.output,
        broker: options.broker as AsyncAPICommandOptions["broker"],
        host: options.host,
        topic: options.topic,
      });

    case "json-schema":
    case "jsonschema":
      return jsonSchemaCommand(filePath, {
        output: options.output,
        entity: options.entity,
        event: options.event,
        strict: options.strict,
        id: options.id,
      } satisfies JSONSchemaCommandOptions);

    case "graphql":
      return graphqlCommand(filePath, options.output);

    case "mcp":
      return mcpCommand(filePath, options.output);

    case "uidl":
      return uidlCommand(filePath, options.output);

    case "screens":
      return screensCommand(filePath, options.output);

    case "sql:postgres":
    case "postgres":
      return ddlCommand(filePath, {
        dialect: "postgres",
        output: options.output,
      });

    case "sql:sqlite":
    case "sqlite":
      return ddlCommand(filePath, {
        dialect: "sqlite",
        output: options.output,
      });

    case "types:ts":
    case "types:java":
    case "types:python":
    case "types:go":
    case "types:rust":
    case "types:rs":
    case "types:dart":
    case "types:wasm": {
      const lang = target.split(":")[1] as TargetLanguage;
      return codegenCommand(filePath, {
        target: lang,
        output: options.output,
        packageName: options.packageName,
      });
    }

    default:
      console.error(
        `Error: Unsupported emit target '${target}'. Supported targets: compose, openapi, asyncapi, json-schema, graphql, mcp, uidl, screens, sql:postgres, sql:sqlite, types:ts, types:java, types:python, types:go, types:rust`
      );
      return false;
  }
}


