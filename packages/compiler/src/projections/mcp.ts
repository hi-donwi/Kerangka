/**
 * Kerangka Model Context Protocol (MCP) Projection Generator
 * Specification Version: 0.1
 * Status: Draft
 * License: Apache-2.0
 */

import { FieldDefinition, KIRDocument } from "../types.js";
import { createInputs } from "./create-inputs.js";
import { fieldAccessSchema } from "./openapi-access.js";

export interface McpToolDefinition {
  name: string;
  description: string;
  inputSchema: {
    type: "object";
    properties: Record<string, unknown>;
    required?: string[];
  };
}

/** One type for each operation, so that a check of `operation` narrows the type. */
type ToolFor<Operation extends string> = Operation extends unknown ? { operation: Operation; entityName: string } : never;

/** What a tool does, and to which entity. */
export type McpToolTarget =
  | ToolFor<"list" | "get" | "create" | "update" | "delete">
  | (ToolFor<"action" | "transition"> & { actionName: string });

/**
 * What each tool that `McpGenerator` lists does, by the name of the tool. A name is not taken apart:
 * both an entity and an action may hold an underscore, so `action_order_mark_paid` alone does not
 * say where the one ends. Of two tools with one name, the first that is listed counts.
 */
export function mcpToolTargets(kir: KIRDocument): ReadonlyMap<string, McpToolTarget> {
  const targets = new Map<string, McpToolTarget>();
  const add = (tool: string, target: McpToolTarget) => {
    if (!targets.has(tool)) targets.set(tool, target);
  };
  for (const [entityName, entity] of Object.entries(kir.entities || {})) {
    if (entity.embedded) continue;
    const lower = entityName.toLowerCase();
    for (const operation of ["list", "get", "create", "update", "delete"] as const) {
      add(`${operation}_${lower}`, { operation, entityName });
    }
    for (const actionName of Object.keys(entity.workflow?.transitions ?? {})) {
      add(`transition_${lower}_${actionName}`, { operation: "transition", entityName, actionName });
    }
    for (const actionName of Object.keys(entity.actions ?? {})) {
      add(`action_${lower}_${actionName}`, { operation: "action", entityName, actionName });
    }
  }
  return targets;
}

/**
 * The input of the action that a tool runs. The tool describes it as `input`; a call may also name
 * the fields beside `id`, and there `input` can be a field that the action itself declares.
 * `beside` is the arguments of the call without the `id` and without what the host reads for itself.
 */
export function mcpActionInput(
  kir: KIRDocument,
  { entityName, actionName }: { entityName: string; actionName: string },
  beside: Record<string, unknown>
): Record<string, unknown> {
  const { input: given, ...fields } = beside;
  if (typeof given !== "object" || given === null || Array.isArray(given)) return beside;
  const own = Object.hasOwn(kir.entities[entityName]?.actions?.[actionName]?.input ?? {}, "input");
  return own && !Object.hasOwn(given, "input") ? beside : { ...fields, ...given };
}

export class McpGenerator {
  static generate(kir: KIRDocument): McpToolDefinition[] {
    const tools: McpToolDefinition[] = [];

    for (const [entityName, entity] of Object.entries(kir.entities || {})) {
      if (entity.embedded) continue;

      const lower = entityName.toLowerCase();
      const entityProps: Record<string, unknown> = {};
      const requiredProps: string[] = [];

      for (const [fieldName, field] of Object.entries(entity.fields)) {
        if (!field.compute) {
          entityProps[fieldName] = this.mapFieldToJsonSchema(kir, field);
          if (field.required && field.default === undefined && fieldName !== entity.key) {
            requiredProps.push(fieldName);
          }
        }
      }

      // 1. List tool
      tools.push({
        name: `list_${lower}`,
        description: `List and query ${entityName} records with optional filtering and pagination.`,
        inputSchema: {
          type: "object",
          properties: {
            limit: { type: "integer", description: "Maximum number of records to return (default: 50)" },
            offset: { type: "integer", description: "Number of records to skip" },
            sort: { type: "string", description: "Sort field and order (e.g. 'createdAt:desc')" },
            filter: {
              type: "object",
              description: `Filters to apply to ${entityName} records`,
              properties: entityProps
            }
          }
        }
      });

      // 2. Get tool
      tools.push({
        name: `get_${lower}`,
        description: `Retrieve a single ${entityName} record by its identifier.`,
        inputSchema: {
          type: "object",
          properties: {
            id: { type: "string", description: `Primary key / ID of the ${entityName}` }
          },
          required: ["id"]
        }
      });

      // 3. Create tool, which runs the `create` action of a model that declares one
      const inputProps = Object.fromEntries(
        createInputs(entity).map(([name, field]) => [name, this.mapFieldToJsonSchema(kir, field)])
      );
      tools.push({
        name: `create_${lower}`,
        description: `Create a new ${entityName} record.`,
        inputSchema: {
          type: "object",
          properties: { ...entityProps, ...inputProps },
          required: requiredProps.length > 0 ? requiredProps : undefined
        }
      });

      // 4. Update tool
      tools.push({
        name: `update_${lower}`,
        description: `Update fields of an existing ${entityName} record.`,
        inputSchema: {
          type: "object",
          properties: {
            id: { type: "string", description: `Primary key / ID of the ${entityName} to update` },
            patch: {
              type: "object",
              description: `Field values to update on the ${entityName}`,
              properties: entityProps
            }
          },
          required: ["id", "patch"]
        }
      });

      // 5. Delete tool
      tools.push({
        name: `delete_${lower}`,
        description: `Delete a ${entityName} record by ID.`,
        inputSchema: {
          type: "object",
          properties: {
            id: { type: "string", description: `Primary key / ID of the ${entityName} to delete` }
          },
          required: ["id"]
        }
      });

      // 6. Workflow transitions
      if (entity.workflow?.transitions) {
        for (const [actionName, transition] of Object.entries(entity.workflow.transitions)) {
          const fromStates = Array.isArray(transition.from) ? transition.from.join(", ") : transition.from;
          tools.push({
            name: `transition_${lower}_${actionName}`,
            description: `Execute workflow transition '${actionName}' on ${entityName} (moves from ${fromStates} to ${transition.to}).`,
            inputSchema: {
              type: "object",
              properties: {
                id: { type: "string", description: `Primary key / ID of the ${entityName}` },
                reason: { type: "string", description: "Optional audit reason for this state transition" }
              },
              required: ["id"]
            }
          });
        }
      }

      // 7. Custom actions
      if (entity.actions) {
        for (const [actionName, action] of Object.entries(entity.actions)) {
          const actionInputProps: Record<string, unknown> = {};
          const actionRequired: string[] = [];

          if (action.input) {
            for (const [fieldName, field] of Object.entries(action.input)) {
              actionInputProps[fieldName] = this.mapFieldToJsonSchema(kir, field);
              if (field.required) actionRequired.push(fieldName);
            }
          }

          tools.push({
            name: `action_${lower}_${actionName}`,
            description: `Execute custom action '${actionName}' on ${entityName}.`,
            inputSchema: {
              type: "object",
              properties: {
                id: { type: "string", description: `Primary key / ID of the ${entityName}` },
                input: {
                  type: "object",
                  description: "Arguments for the action",
                  properties: actionInputProps,
                  required: actionRequired.length > 0 ? actionRequired : undefined
                }
              },
              required: ["id"]
            }
          });
        }
      }
    }

    return tools;
  }

  private static mapFieldToJsonSchema(kir: KIRDocument, field: FieldDefinition): Record<string, unknown> {
    const schema: Record<string, unknown> = {};

    // A tool's schema stands alone, so an object type is written out where it is used.
    const valueType = kir.entities[field.type] ? undefined : kir.types?.[field.type];
    if (valueType) {
      const fields = Object.entries(valueType.fields);
      const required = fields.filter(([, inner]) => inner.required && inner.default === undefined).map(([name]) => name);
      return {
        type: "object",
        ...((field.description ?? valueType.description) ? { description: field.description ?? valueType.description } : {}),
        properties: Object.fromEntries(fields.map(([name, inner]) => [name, this.mapFieldToJsonSchema(kir, inner)])),
        ...(required.length > 0 ? { required } : {}),
        additionalProperties: false,
      };
    }

    switch (field.type) {
      case "string":
      case "email":
      case "date":
      case "datetime":
      case "time":
        schema.type = "string";
        break;
      case "int":
      case "integer":
        schema.type = "integer";
        break;
      case "float":
        schema.type = "number";
        break;
      case "decimal":
      case "numeric":
      case "money":
        // A decimal travels as a JSON string so it never passes through a binary float
        // (spec/semantics/numbers.md §2.1).
        schema.type = "string";
        schema.pattern = "^-?\\d+(\\.\\d+)?$";
        if (field.precision !== undefined && field.scale !== undefined) {
          schema["x-kerangka-decimal"] = `decimal(${field.precision},${field.scale})`;
        }
        break;
      case "boolean":
      case "bool":
        schema.type = "boolean";
        break;
      case "enum":
        schema.type = "string";
        if (field.values) schema.enum = field.values;
        break;
      case "ref":
        schema.type = "string";
        schema.description = `Reference ID to ${field.target || "entity"}`;
        break;
      case "list":
        schema.type = "array";
        if (field.element) {
          schema.items = this.mapFieldToJsonSchema(kir, field.element);
        } else {
          schema.items = {};
        }
        break;
      default:
        schema.type = "string";
    }

    if (field.description) schema.description = field.description;
    // One schema serves to create and to update, so it says who may do either.
    const restricted = field.permissions && fieldAccessSchema(field, ["create", "update"]);
    if (restricted) schema.description = [schema.description, restricted.description].filter(Boolean).join(" ");
    return schema;
  }
}
