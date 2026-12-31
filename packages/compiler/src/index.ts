/**
 * @kerangka/compiler
 * Compiler pipeline and IR generation for Kerangka.
 *
 * Status: Draft 0.1
 * License: Apache-2.0
 */

export * from "./types.js";
export * from "./shorthand.js";
export * from "./compiler.js";
export * from "./ddl/generator.js";
export * from "./ddl/columns.js";
export * from "./ddl/diff.js";
export { conditionProblem } from "./read-filter.js";
export * from "./references.js";
export * from "./store-rules.js";
export * from "./projections/openapi.js";
export * from "./projections/operational-openapi.js";
export * from "./projections/action-result.js";
export * from "./projections/asyncapi.js";
export * from "./projections/graphql.js";
export * from "./projections/mcp.js";
export * from "./projections/uidl.js";
export * from "./projections/file-reference.js";
export * from "./codegen/index.js";
export * from "./diff/differ.js";
export * from "./infra/compose.js";
export * from "./workspace.js";
export * from "./lint/linter.js";
export * from "./verify/verifier.js";
export * from "./navigation.js";
export * from "./access-matrix.js";
export { EVERYONE, FIELD_PERMISSION_OPERATIONS, PERMISSION_OPERATIONS, writtenFilter } from "./access.js";
export * from "./base-path.js";
export * from "./packages/index.js";
export * from "./registry/index.js";
export { suggestion } from "./diagnostics.js";

import { Compiler } from "./compiler.js";
import { DDLGenerator, DDLOptions } from "./ddl/generator.js";
import { OpenAPIGenerator, OpenAPIOptions } from "./projections/openapi.js";
import { AsyncAPIGenerator, AsyncAPIOptions } from "./projections/asyncapi.js";
import { JSONSchemaGenerator, JSONSchemaOptions, JSON_SCHEMA_DIALECT } from "./projections/json-schema.js";
import { GraphQLGenerator } from "./projections/graphql.js";
import { McpGenerator, McpToolDefinition } from "./projections/mcp.js";
import { UIDLGenerator, UIDLDocument, UIDLGeneratorOptions } from "./projections/uidl.js";
import { CodeGenerator, TargetLanguage, CodegenOptions } from "./codegen/index.js";
import { ModelDiffer, ModelDiffResult } from "./diff/differ.js";
import { DBMigrationDiffer, DBMigrationOptions, DBMigrationResult } from "./ddl/diff.js";
import { CompilerOptions, KIRDocument, RawKerangkaDocument } from "./types.js";

/**
 * Compiles a raw Kerangka document or string into canonical Intermediate Representation (KIR).
 */
export function compile(input: string | RawKerangkaDocument, options?: CompilerOptions): KIRDocument {
  return Compiler.compile(input, options);
}

/**
 * Generates SQL DDL schema statements from a compiled KIR document.
 */
export function generateDDL(kir: KIRDocument, options?: DDLOptions): string {
  return DDLGenerator.generate(kir, options);
}

/**
 * Compares two KIR documents and generates a plain SQL migration
 * (expand/contract phasing, renamedFrom renames, destructive-step gates).
 */
export function diffDatabaseSchema(
  oldKir: KIRDocument,
  newKir: KIRDocument,
  options?: DBMigrationOptions
): DBMigrationResult {
  return DBMigrationDiffer.diff(oldKir, newKir, options);
}

/**
 * Generates an OpenAPI 3.1 schema specification object from a compiled KIR document.
 */
export function generateOpenAPI(kir: KIRDocument, options?: OpenAPIOptions): Record<string, unknown> {
  return OpenAPIGenerator.generate(kir, options);
}

/**
 * Generates an AsyncAPI 3.0 document describing the events this model emits.
 */
export function generateAsyncAPI(kir: KIRDocument, options?: AsyncAPIOptions): Record<string, unknown> {
  return AsyncAPIGenerator.generate(kir, options);
}

/**
 * Generates a JSON Schema 2020-12 document: one definition per entity, one per event
 * payload, with `readOnly` on what the engine computes.
 */
export function generateJSONSchema(kir: KIRDocument, options?: JSONSchemaOptions): Record<string, unknown> {
  return JSONSchemaGenerator.generate(kir, options);
}

/** The dialect every emitted document declares. */
export { JSON_SCHEMA_DIALECT };

/**
 * Generates a GraphQL Schema Definition Language (SDL) string from a compiled KIR document.
 */
export function generateGraphQL(kir: KIRDocument): string {
  return GraphQLGenerator.generate(kir);
}

/**
 * Generates Model Context Protocol (MCP) tool declarations from a compiled KIR document.
 */
export function generateMcpTools(kir: KIRDocument): McpToolDefinition[] {
  return McpGenerator.generate(kir);
}

/**
 * Generates canonical UIDL documents from views and entities in a compiled KIR document.
 */
export function generateUIDL(kir: KIRDocument, options?: UIDLGeneratorOptions): Record<string, UIDLDocument> {
  return UIDLGenerator.generate(kir, options);
}

/**
 * Generates target language model definitions (TypeScript, Java 21, Python, Go) from a compiled KIR document.
 */
export function generateCode(kir: KIRDocument, target: TargetLanguage, options?: CodegenOptions): string {
  return CodeGenerator.generate(kir, target, options);
}

/**
 * Analyzes differences between two model versions and classifies breaking vs additive changes.
 */
export function diffModels(oldKir: KIRDocument, newKir: KIRDocument): ModelDiffResult {
  return ModelDiffer.diff(oldKir, newKir);
}

export {
  validateModelStructure,
  modelSchema,
  MODEL_SCHEMA_URI,
  ROOT_KEYS,
  ENTITY_KEYS,
  FIELD_KEYS,
  WORKFLOW_KEYS,
  TRANSITION_KEYS,
  ACTION_KEYS,
  TEMPLATE_INSTANCE_KEYS,
  VIEW_KINDS,
  VIEW_KEYS,
  NAVIGATION_ENTRY_KEYS,
  RULE_KEYS,
  INVARIANT_KEYS,
  VERSION_KEYS,
  TRAIT_KEYS,
  CONTEXT_KEYS
} from "./meta-schema.js";
