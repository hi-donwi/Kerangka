/**
 * Kerangka OpenAPI 3.1 Projection Generator
 * Specification Version: 0.1
 * Status: Draft
 * License: Apache-2.0
 */

import { embeddedTargetsOf, toJsonSchemaField, valueTypeSchemas } from "./json-schema-field.js";
import { actionResultSchema, cloudEventSchema, recordAfterSchema } from "./action-result.js";
import { createInputs } from "./create-inputs.js";
import { withOperationalRoutes } from "./operational-openapi.js";
import { isAlwaysAnswered, writtenFilter, type FieldOperation } from "../access.js";
import {
  accessSentences,
  describeAccess,
  mayNotRead,
  permissionRequirement,
  rolesRequirement,
  type AccessDescription,
} from "./openapi-access.js";
import { exampleKey, exampleValue, literalDefault } from "./openapi-examples.js";
import { FieldDefinition, KIRDocument, KIREntityDefinition } from "../types.js";

export interface OpenAPIOptions {
  serverUrl?: string;
  apiVersion?: string;
  includeOperationalRoutes?: boolean;
  /**
   * Which host the document is for. `node` is `KerangkaServer`, which `kerangka serve` runs;
   * `hono` is `createKerangkaHonoApp`. They differ in a few routes and answers.
   */
  host?: "node" | "hono";
  /**
   * The security schemes a caller of an operation that is not open has to satisfy, all together.
   * The default is the actor headers the hosts read. An empty object names none.
   */
  securitySchemes?: Record<string, Record<string, unknown>>;
}

type Schema = Record<string, unknown>;
type Parameter = Record<string, unknown>;

/** The request headers a host takes the actor from. */
const TRUSTED =
  "The host believes this header as it is written, so only a trusted proxy or host in front of the " +
  "application may set it, from its own authentication, and must remove what a client sent.";

const DEFAULT_SECURITY_SCHEMES: Record<string, Schema> = {
  ActorId: { type: "apiKey", in: "header", name: "X-Actor-Id", description: `Who is calling. ${TRUSTED}` },
  ActorRoles: {
    type: "apiKey",
    in: "header",
    name: "X-Actor-Roles",
    description: `The roles of the caller, separated by commas. ${TRUSTED}`,
  },
};

const HONO_SECURITY_NOTE =
  " This host reads it only when it is configured to trust context headers, or takes the actor from its own `resolveContext`.";

/** What a store keeps on a record by itself (ADR-0056). */
const STORE_OWNED: ReadonlySet<string> = new Set(["version", "deleted", "deletedAt", "createdAt", "updatedAt", "createdBy", "updatedBy"]);

/** Field types whose values a list can be filtered by, as the text of a query parameter. */
const FILTER_TYPES: ReadonlySet<string> = new Set(["string", "text", "uuid", "email", "url", "date", "datetime", "time", "enum", "ref"]);

/** Query parameters of a list that are not field filters. */
const RESERVED_QUERY: ReadonlySet<string> = new Set(["limit", "offset", "sort", "where", "search", "tenantId", "cursor"]);

const PROBLEM_REF = "#/components/responses/ProblemResponse";

const parameterRef = (name: string): Parameter => ({ $ref: `#/components/parameters/${name}` });

const header = (name: string, description: string, required = false): Parameter => ({
  name,
  in: "header",
  required,
  schema: { type: "string" },
  description,
});

/** The request headers many operations take, written once and referred to. */
const SHARED_PARAMETERS: Record<string, Parameter> = {
  TenantId: header("X-Tenant-Id", `The tenant the request acts in. ${TRUSTED}`, true),
  IdempotencyKey: header(
    "Idempotency-Key",
    "Makes a retry safe: the same key with the same request is answered with the stored answer, and with another request it is refused."
  ),
  IfMatch: header("If-Match", "The `version` the change is based on. A record that has moved on answers 409."),
  ExpectedVersion: header("X-Expected-Version", "The same as `If-Match`, which wins when both are sent."),
};

const REPLAY_HEADERS = {
  IdempotentReplayed: {
    schema: { type: "string", enum: ["true"] },
    description: "Present when the answer is the stored one of an earlier request with this `Idempotency-Key`.",
  },
  CacheLookup: { schema: { type: "string", enum: ["HIT"] }, description: "Present on a replayed answer." },
};

/** The schema, or `null`, which in a merge patch removes the field. */
function orNull(schema: Schema): Schema {
  if (typeof schema.type !== "string") return { anyOf: [schema, { type: "null" }] };
  const values = Array.isArray(schema.enum) ? { enum: [...schema.enum, null] } : {};
  return { ...schema, ...values, type: [schema.type, "null"] };
}

interface EntityShape {
  /** Fields only the server writes: computed, system, store owned, tenant and workflow state. */
  serverKept: ReadonlySet<string>;
  stateField?: string;
  tenantField?: string;
  initialState?: string;
}

function shapeOf(kir: KIRDocument, entity: KIREntityDefinition): EntityShape {
  const scoped = kir.multitenancy !== undefined || entity.fields.tenantId !== undefined;
  const tenantField = scoped ? (entity.fields.tenantId ? "tenantId" : kir.multitenancy?.field ?? "tenantId") : undefined;
  const stateField = entity.workflow ? entity.workflow.field ?? "status" : undefined;
  const serverKept = new Set(
    Object.entries(entity.fields)
      .filter(([name, field]) => field.compute || (field as { system?: boolean }).system || STORE_OWNED.has(name))
      .map(([name]) => name)
  );
  if (tenantField) serverKept.add(tenantField);
  return {
    serverKept,
    stateField,
    tenantField,
    initialState: entity.workflow?.initial ?? entity.workflow?.states?.[0],
  };
}

/** The statuses an operation can answer with besides success, each with the codes it gives. */
type Problems = Record<string, string[]>;

function problemResponses(problems: Problems): Record<string, unknown> {
  return Object.fromEntries(
    Object.entries(problems).map(([status, codes]) => [status, { $ref: PROBLEM_REF, description: codes.join(", ") }])
  );
}

interface OperationInput {
  operationId: string;
  summary: string;
  description?: string;
  tag: string;
  access: AccessDescription;
  parameters?: Parameter[];
  requestBody?: unknown;
  success: Record<string, unknown>;
  problems: Problems;
}

export class OpenAPIGenerator {
  static generate(kir: KIRDocument, options: OpenAPIOptions = {}): Record<string, unknown> {
    const title = kir.meta?.title || kir.app;
    const version = options.apiVersion || kir.meta?.version || "1.0.0";
    const serverUrl = options.serverUrl || "http://localhost:3000";
    const hono = options.host === "hono";
    const securitySchemes = options.securitySchemes ?? (hono
      ? Object.fromEntries(Object.entries(DEFAULT_SECURITY_SCHEMES).map(([name, scheme]) =>
          [name, { ...scheme, description: `${String(scheme.description)}${HONO_SECURITY_NOTE}` }]))
      : DEFAULT_SECURITY_SCHEMES);
    const requirement = Object.fromEntries(Object.keys(securitySchemes).map((name) => [name, [] as string[]]));

    // One mapping, shared with every JSON-shaped projection: the only thing this
    // document supplies is where its `$ref` pointers point.
    const embeddedTargets = embeddedTargetsOf(kir);
    const fieldSchema = (field: FieldDefinition, ...operations: FieldOperation[]): Schema =>
      toJsonSchemaField(field, {
        refBase: "#/components/schemas",
        embeddedTargets,
        ...(operations.length > 0 ? { operations } : {}),
      });

    const operation = (input: OperationInput): Record<string, unknown> => {
      const restricted = input.access.access !== "open" || input.access.readFilter;
      return {
        summary: input.summary,
        description: [input.description, accessSentences(input.access)].filter(Boolean).join("\n\n"),
        operationId: input.operationId,
        tags: [input.tag],
        "x-kerangka-access": input.access,
        ...(restricted && Object.keys(requirement).length > 0 ? { security: [requirement] } : {}),
        ...(input.parameters && input.parameters.length > 0 ? { parameters: input.parameters } : {}),
        ...(input.requestBody ? { requestBody: input.requestBody } : {}),
        responses: { ...input.success, ...problemResponses(input.problems) },
      };
    };

    const schemas: Record<string, unknown> = {
      ...valueTypeSchemas(kir, { refBase: "#/components/schemas", embeddedTargets }),
      ProblemDetails: {
        type: "object",
        description: "RFC 9457 Problem Details for HTTP APIs",
        required: ["type", "title", "status"],
        properties: {
          type: { type: "string", format: "uri" },
          title: { type: "string", description: "Human-readable summary of problem" },
          status: { type: "integer", description: "HTTP status code" },
          detail: { type: "string", description: "Human-readable explanation of error" },
          instance: { type: "string", description: "The request path the problem is about" },
          code: { type: "string", description: "Stable machine-readable error code" },
          errors: {
            type: "array",
            description: "Each value that was refused, where the problem is about values.",
            items: {
              type: "object",
              properties: {
                field: { type: "string" },
                code: { type: "string" },
                message: { type: "string" },
                id: { type: "string", description: "The rule that failed." }
              }
            }
          }
        },
        example: {
          type: "https://kerangka.dev/errors/INPUT_INVALID",
          title: "Validation Failed",
          status: 422,
          code: "INPUT_INVALID",
          detail: "Record fails validation against entity rules and constraints"
        }
      }
    };

    const paths: Record<string, unknown> = {};

    for (const [entityName, entity] of Object.entries(kir.entities || {})) {
      const shape = shapeOf(kir, entity);
      const { serverKept, stateField, tenantField } = shape;

      // Build Entity schema
      const entityProperties: Record<string, Schema> = {};
      const requiredFields: string[] = [];
      const createProperties: Record<string, Schema> = {};
      const createRequired: string[] = [];
      const updateProperties: Record<string, Schema> = {};
      const patchProperties: Record<string, Schema> = {};

      for (const [fieldName, field] of Object.entries(entity.fields)) {
        const propSchema = fieldSchema(field);
        const kept = serverKept.has(fieldName) || fieldName === stateField;
        entityProperties[fieldName] = kept ? { ...propSchema, readOnly: true } : propSchema;

        if (isAlwaysAnswered(field)) requiredFields.push(fieldName);
        if (serverKept.has(fieldName)) continue;

        // A create may name the state the workflow starts in, and no other.
        const createSchema = fieldSchema(field, "create");
        if (fieldName === stateField) {
          createProperties[fieldName] = shape.initialState ? { ...createSchema, enum: [shape.initialState] } : createSchema;
          continue;
        }
        createProperties[fieldName] = createSchema;
        if (field.required && field.default === undefined && fieldName !== entity.key) createRequired.push(fieldName);
        if (fieldName === entity.key) continue;
        const updateSchema = fieldSchema(field, "update");
        updateProperties[fieldName] = updateSchema;
        patchProperties[fieldName] = field.required ? updateSchema : orNull(updateSchema);
      }
      // What every stored record carries, whether the model declares it or not.
      entityProperties.id ??= { type: "string", readOnly: true, description: "The id the record is read by." };
      entityProperties.version ??= { type: "integer", readOnly: true, description: "Counts the writes; send it back as `If-Match`." };
      entityProperties.createdAt ??= { type: "string", format: "date-time", readOnly: true };
      entityProperties.updatedAt ??= { type: "string", format: "date-time", readOnly: true };

      const inputs = createInputs(entity);
      for (const [name, field] of inputs) createProperties[name] = fieldSchema(field);

      schemas[entityName] = {
        type: "object",
        description: `${entityName} entity`,
        properties: entityProperties,
        required: requiredFields.length > 0 ? requiredFields : undefined
      };

      if (entity.embedded) continue;

      schemas[`Create${entityName}Request`] = {
        type: "object",
        description: `Payload for creating a new ${entityName}`,
        properties: createProperties,
        required: createRequired.length > 0 ? createRequired : undefined
      };
      schemas[`Update${entityName}Request`] = {
        type: "object",
        description: `Fields to change on a ${entityName}. A field that is left out keeps its value.`,
        properties: updateProperties
      };
      schemas[`Patch${entityName}Request`] = {
        type: "object",
        description:
          `A JSON Merge Patch (RFC 7396) of a ${entityName}: a field that is left out keeps its value, ` +
          "`null` removes it, an object is merged and a list is replaced.",
        properties: patchProperties
      };

      // Examples, made once so that the requests and answers of an entity agree with each other.
      const value = (name: string, field: FieldDefinition) => exampleValue(kir, name, field);
      const createExample: Record<string, unknown> = {};
      for (const [name, field] of Object.entries(entity.fields)) {
        if (serverKept.has(name) || name === stateField) continue;
        const namesTheRecord = name === entity.key;
        if (namesTheRecord) createExample[name] = exampleKey(kir, entityName);
        else if (field.required && field.default === undefined) createExample[name] = value(name, field);
      }
      for (const [name, field] of inputs) if (field.required) createExample[name] = value(name, field);
      const plain = Object.entries(updateProperties)
        .map(([name]) => [name, entity.fields[name]!] as const)
        .filter(([, field]) => FILTER_TYPES.has(field.type) && field.type !== "ref");
      if (Object.keys(createExample).length === 0 && plain[0]) createExample[plain[0][0]] = value(...plain[0]);
      const changed = plain[0] ?? Object.entries(updateProperties).map(([name]) => [name, entity.fields[name]!] as const)[0];
      const updateExample = changed ? { [changed[0]]: value(changed[0], changed[1]) } : {};

      const exampleId = String(entity.key !== "id" && createExample[entity.key] !== undefined
        ? createExample[entity.key]
        : `${entityName.toLowerCase()}-1`);
      const recordExample: Record<string, unknown> = { id: exampleId };
      for (const [name, field] of Object.entries(entity.fields)) {
        const literal = literalDefault(field);
        if (name in createExample) recordExample[name] = createExample[name];
        else if (name === stateField && shape.initialState) recordExample[name] = shape.initialState;
        else if (name === tenantField) recordExample[name] = "tenant-1";
        else if (literal !== undefined) recordExample[name] = literal;
      }
      recordExample.version = 1;

      const recordContent = (example: unknown = recordExample, keyOnly?: Schema) => {
        const schema = { $ref: `#/components/schemas/${entityName}` };
        return { "application/json": { schema: keyOnly ? { anyOf: [schema, keyOnly] } : schema, example } };
      };
      const json = (schema: string, example: unknown) => ({
        "application/json": { schema: { $ref: `#/components/schemas/${schema}` }, example }
      });

      const tenantHeader: Parameter[] = tenantField ? [parameterRef("TenantId")] : [];
      const idempotencyKey = parameterRef("IdempotencyKey");
      const expectedVersion = [parameterRef("IfMatch"), parameterRef("ExpectedVersion")];
      const replayHeaders = {
        "X-Idempotent-Replayed": { $ref: "#/components/headers/IdempotentReplayed" },
        "X-Cache-Lookup": { $ref: "#/components/headers/CacheLookup" }
      };

      // What a request is refused with, by what the operation does.
      const unscoped = tenantField ? ["TENANT_REQUIRED"] : [];
      const forbidden = (...codes: string[]) => [...codes, "PERMISSION_DENIED"];
      const badBody = ["INVALID_JSON", "INVALID_BODY"];
      const tooLarge = ["PAYLOAD_TOO_LARGE"];
      const repeated = ["IDEMPOTENCY_IN_PROGRESS"];
      const reused = ["IDEMPOTENCY_CONFLICT"];
      const stored = ["INPUT_INVALID", "UNKNOWN_FIELD", "REFERENCE_NOT_FOUND"];
      const unsupported = (guard: unknown): Problems => (guard !== undefined ? { "501": ["GUARD_UNSUPPORTED"] } : {});

      const actionOf = (name: "create" | "update" | "delete") => entity.actions?.[name];
      const writes = (name: "create" | "update" | "delete") =>
        describeAccess(
          [rolesRequirement(actionOf(name)?.roles), permissionRequirement(entity, name)].sort((a, b) => Number(!a) - Number(!b)),
          { guard: actionOf(name)?.when !== undefined }
        );
      const reads = (listing: boolean) =>
        describeAccess([permissionRequirement(entity, "read")], {
          listing: listing && entity.readConditions === undefined,
          readFilter: writtenFilter(entity) !== undefined,
        });

      /** What a caller is answered who may make this change and not read the record (ADR-0073). */
      const keyOnlyAfter = (change: AccessDescription): Schema | undefined => {
        const key = entity.key ?? "id";
        return mayNotRead(change, reads(false))
          ? {
              type: "object",
              description: "The key alone, for a caller who may not read the record as it then is.",
              required: [key],
              properties: { [key]: entityProperties[key] },
              additionalProperties: false
            }
          : undefined;
      };

      const pathKey = `/api/${entityName.toLowerCase()}`;
      const itemPathKey = `${pathKey}/{id}`;
      const idParameter: Parameter = {
        name: "id",
        in: "path",
        required: true,
        schema: { type: "string" },
        description: `Primary key of the ${entityName}`,
        example: exampleId
      };

      // Paging shared by the list and the named queries.
      const page = (limit: number, limitSays = "Max records to return"): Parameter[] => [
        { name: "limit", in: "query", schema: { type: "integer", default: limit, minimum: 0 }, description: limitSays },
        { name: "offset", in: "query", schema: { type: "integer", default: 0, minimum: 0 }, description: "Number of records to skip" },
        { name: "sort", in: "query", schema: { type: "string" }, description: "Comma-separated sort keys (e.g. createdAt:desc,status:asc)" }
      ];
      const cursor: Parameter = {
        name: "cursor",
        in: "query",
        schema: { type: "string" },
        description: "The `nextCursor` of the page before this one."
      };
      const filters: Parameter[] = Object.entries(entity.fields)
        .filter(([name, field]) =>
          FILTER_TYPES.has(field.type) && !embeddedTargets.has(field.type) && !embeddedTargets.has(field.target ?? "") &&
          !RESERVED_QUERY.has(name) && name !== tenantField)
        .map(([name, field]) => {
          const { default: _default, readOnly: _readOnly, "x-kerangka-access": _access, description, ...schema } = fieldSchema(field, "read");
          return {
            name,
            in: "query",
            required: false,
            schema,
            ...(description ? { description } : {})
          };
        });
      const totalCount = {
        "X-Total-Count": { schema: { type: "integer" }, description: "How many records match, before `limit` and `offset`." }
      };
      const records = { type: "array", items: { $ref: `#/components/schemas/${entityName}` } };
      const pageSchema = (items: Schema, extra: Record<string, Schema> = {}): Schema => ({
        type: "object",
        required: [...Object.keys(extra), "items", "total", "limit", "offset"],
        properties: {
          ...extra,
          items,
          total: { type: "integer" },
          limit: { type: "integer" },
          offset: { type: "integer" },
          nextCursor: { type: "string", description: "Present when there are more records." }
        }
      });

      // Collection endpoints
      paths[pathKey] = {
        get: operation({
          operationId: `list${entityName}`,
          summary: `List ${entityName} records`,
          description: filters.length > 0 ? "A query parameter named after a field keeps the records where it equals that value." : undefined,
          tag: entityName,
          access: reads(true),
          parameters: [
            ...page(50),
            ...(hono ? [cursor] : []),
            { name: "where", in: "query", schema: { type: "string" }, description: "URL-encoded JSON predicate AST, e.g. [\"==\",[\"get\",\"status\"],\"sent\"]. It names fields of the record, and a value compared with one is read as its type." },
            { name: "search", in: "query", schema: { type: "string" }, description: "Free-text search; applied by the bridge when the store cannot push it down" },
            ...filters,
            ...tenantHeader
          ],
          success: {
            "200": {
              description: hono ? `A page of ${entityName} records` : `List of ${entityName} items`,
              headers: totalCount,
              content: {
                "application/json": hono
                  ? { schema: pageSchema(records), example: { items: [recordExample], total: 1, limit: 50, offset: 0 } }
                  : { schema: records, example: [recordExample] }
              }
            }
          },
          problems: { "400": ["UNKNOWN_FIELD", "INPUT_INVALID", "QUERY_INVALID"], "403": forbidden(...(hono ? unscoped : [])) }
        }),
        post: operation({
          operationId: `create${entityName}`,
          summary: `Create a new ${entityName}`,
          tag: entityName,
          access: writes("create"),
          parameters: [idempotencyKey, ...tenantHeader],
          requestBody: { required: true, content: json(`Create${entityName}Request`, createExample) },
          success: {
            "201": {
              description: `${entityName} successfully created`,
              headers: replayHeaders,
              content: recordContent(recordExample, keyOnlyAfter(writes("create")))
            }
          },
          problems: {
            "400": badBody,
            "403": forbidden(...unscoped),
            "409": ["NOT_UNIQUE", ...repeated],
            "413": tooLarge,
            "422": [...stored, ...reused],
            ...unsupported(actionOf("create")?.when)
          }
        })
      };

      // Change stream. The runtime route is selected by `Accept: text/event-stream` because
      // `/api/{entity}/events` otherwise has the same shape as an item whose id is `events`.
      if (!hono) {
        paths[`${pathKey}/events`] = {
          get: operation({
            operationId: `stream${entityName}Changes`,
            summary: `Stream ${entityName} changes`,
            tag: entityName,
            access: reads(true),
            parameters: [
              {
                name: "Accept",
                in: "header",
                required: true,
                schema: { type: "string", enum: ["text/event-stream"] },
                description: "Must request the Server-Sent Events representation."
              },
              {
                name: "tenantId",
                in: "query",
                required: false,
                schema: { type: "string" },
                description: "The tenant, for a client that cannot send `X-Tenant-Id`, such as `EventSource`."
              }
            ],
            success: {
              "200": {
                description: "Server-Sent Events change stream",
                content: { "text/event-stream": { schema: { type: "string" } } }
              }
            },
            problems: { "403": forbidden() }
          })
        };
      }

      const byId = { "404": ["NOT_FOUND"] };
      const change = (method: "put" | "patch") => {
        const schema = `${method === "put" ? "Update" : "Patch"}${entityName}Request`;
        const content = json(schema, updateExample);
        return operation({
          operationId: `${method === "put" ? "update" : "patch"}${entityName}`,
          summary: `${method === "put" ? "Update" : "Patch"} ${entityName}`,
          description: method === "put"
            ? "Changes the fields that are sent. A field that is left out keeps its value."
            : "A JSON Merge Patch (RFC 7396): `null` removes a field, an object is merged, a list is replaced.",
          tag: entityName,
          access: writes("update"),
          parameters: [idempotencyKey, ...expectedVersion, ...tenantHeader],
          requestBody: {
            required: true,
            content: method === "put" ? content : { "application/merge-patch+json": content["application/json"], ...content }
          },
          success: {
            "200": {
              description: `${entityName} updated`,
              headers: replayHeaders,
              content: recordContent({ ...recordExample, ...updateExample, version: 2 }, keyOnlyAfter(writes("update")))
            }
          },
          problems: {
            "400": badBody,
            "403": forbidden(...unscoped),
            ...byId,
            "409": ["VERSION_CONFLICT", "NOT_UNIQUE", ...repeated],
            "413": tooLarge,
            "422": [...stored, ...reused],
            ...unsupported(actionOf("update")?.when)
          }
        });
      };

      // Item endpoints
      paths[itemPathKey] = {
        parameters: [idParameter],
        get: operation({
          operationId: `get${entityName}`,
          summary: `Get ${entityName} by ID`,
          tag: entityName,
          access: reads(false),
          parameters: tenantHeader,
          success: { "200": { description: `${entityName} details`, content: recordContent() } },
          problems: { "403": forbidden(...(hono ? unscoped : [])), ...byId }
        }),
        put: change("put"),
        patch: change("patch"),
        delete: operation({
          operationId: `delete${entityName}`,
          summary: `Delete ${entityName}`,
          tag: entityName,
          access: writes("delete"),
          parameters: [
            { name: "soft", in: "query", schema: { type: "boolean" }, description: "`true` marks the record deleted and keeps it." },
            ...(hono ? [] : [idempotencyKey]),
            ...tenantHeader
          ],
          success: { "204": { description: `${entityName} deleted successfully`, ...(hono ? {} : { headers: replayHeaders }) } },
          problems: {
            "403": forbidden(...unscoped),
            ...byId,
            "409": ["REFERENCE_IN_USE", "VERSION_CONFLICT", ...(hono ? [] : repeated)],
            ...(hono ? {} : { "422": reused }),
            ...unsupported(actionOf("delete")?.when)
          }
        })
      };

      // A run of an action or a transition.
      const run = (
        operationId: string,
        name: string,
        kind: "action" | "transition",
        definition: { roles?: string[]; when?: unknown },
        summary: string,
        description: string | undefined,
        input: Record<string, FieldDefinition>
      ) => {
        const deletes = kind === "action" && name === "delete";
        const access = describeAccess(
          [
            rolesRequirement(definition.roles),
            deletes ? permissionRequirement(entity, "delete") : undefined
          ].sort((a, b) => Number(!a) - Number(!b)),
          { guard: definition.when !== undefined }
        );
        const fields = Object.entries(input);
        const sent = fields.some(([, field]) => field.required) ? fields.filter(([, field]) => field.required) : fields;
        const to = kind === "transition" ? entity.workflow?.transitions[name]?.to : undefined;
        const after = { ...recordExample, ...(to && stateField ? { [stateField]: to } : {}), version: 2 };
        const keyOnly = keyOnlyAfter(access);
        const result = hono
          ? {
              type: "object",
              required: ["ok", "record", "events"],
              properties: {
                ok: { type: "boolean" },
                record: recordAfterSchema(entityName, keyOnly),
                events: { type: "array", description: "The events the run emitted, in order.", items: cloudEventSchema(keyOnly !== undefined) },
                trace: { description: "How the run was decided." }
              }
            }
          : actionResultSchema(entityName, keyOnly);
        return {
          parameters: [idParameter],
          post: operation({
            operationId,
            summary,
            description,
            tag: entityName,
            access,
            parameters: [idempotencyKey, ...tenantHeader],
            requestBody: fields.length > 0
              ? {
                  required: false,
                  content: {
                    "application/json": {
                      schema: { type: "object", properties: Object.fromEntries(fields.map(([field, def]) => [field, fieldSchema(def)])) },
                      example: Object.fromEntries(sent.map(([field, def]) => [field, value(field, def)]))
                    }
                  }
                }
              : undefined,
            success: {
              "200": {
                description: kind === "transition" ? "Transition executed successfully" : `Action ${name} completed`,
                headers: replayHeaders,
                content: {
                  "application/json": {
                    schema: result,
                    example: { ok: true, ...(hono ? {} : { action: name }), record: after, events: [] }
                  }
                }
              }
            },
            problems: {
              "400": badBody,
              "403": forbidden(...unscoped),
              ...byId,
              "409": [...(hono && kind === "transition" ? ["INVALID_STATE_TRANSITION"] : []), "VERSION_CONFLICT", "NOT_UNIQUE", ...repeated],
              "413": tooLarge,
              "422": [...(!hono && kind === "transition" ? ["INVALID_STATE_TRANSITION"] : []), "GUARD_FAILED", ...stored, ...reused],
              ...unsupported(definition.when)
            }
          })
        };
      };

      const transitions = Object.entries(entity.workflow?.transitions ?? {});
      for (const [name, transition] of transitions) {
        const from = Array.isArray(transition.from) ? transition.from.join(", ") : transition.from;
        paths[`${itemPathKey}/${hono ? "transitions" : "actions"}/${name}`] = run(
          `${entityName.toLowerCase()}_${name}`,
          name,
          "transition",
          transition,
          `Execute ${name} transition on ${entityName}`,
          `Transitions ${entityName} from ${from} to ${transition.to}.`,
          {}
        );
      }

      // Custom action endpoints. `KerangkaServer` runs the transition of a name both have.
      for (const [name, action] of Object.entries(entity.actions ?? {})) {
        if (!hono && entity.workflow?.transitions?.[name]) continue;
        paths[`${itemPathKey}/actions/${name}`] = run(
          `${entityName.toLowerCase()}_action_${name}`,
          name,
          "action",
          action,
          `Execute custom action ${name} on ${entityName}`,
          undefined,
          action.input ?? {}
        );
      }

      // Named queries of this entity (PLAN.md §8.4).
      for (const [name, query] of Object.entries(kir.queries ?? {})) {
        if (query.from !== entityName) continue;
        const maxLimit = query.maxLimit ?? Math.max(100, query.pageSize ?? 0);
        const limit = Math.min(query.pageSize ?? 20, maxLimit);
        const select = query.select && query.select.length > 0 ? query.select : undefined;
        const item: Schema = select
          ? { type: "object", properties: Object.fromEntries(select.map((field) => [field, entityProperties[field] ?? {}])) }
          : { $ref: `#/components/schemas/${entityName}` };
        const sample = select
          ? Object.fromEntries(select.filter((field) => field in recordExample).map((field) => [field, recordExample[field]]))
          : recordExample;
        paths[`${pathKey}/queries/${name}`] = {
          get: operation({
            operationId: `${entityName.toLowerCase()}_query_${name}`,
            summary: `Run the ${name} query of ${entityName}`,
            description: "A named query of the model: it fixes which records it returns and in what order.",
            tag: entityName,
            access: reads(true),
            parameters: [...page(limit, `Max records to return. A larger number than ${maxLimit} is answered with ${maxLimit}.`), cursor, ...tenantHeader],
            success: {
              "200": {
                description: `A page of the ${name} query`,
                headers: totalCount,
                content: {
                  "application/json": {
                    schema: pageSchema({ type: "array", items: item }, { query: { type: "string", const: name } }),
                    example: { query: name, items: [sample], total: 1, limit, offset: 0 }
                  }
                }
              }
            },
            problems: {
              "400": ["INPUT_INVALID", "UNKNOWN_FIELD"],
              "403": forbidden(...(hono ? unscoped : [])),
              "422": ["QUERY_INVALID"]
            }
          })
        };
      }
    }

    const spec = {
      openapi: "3.1.0",
      info: {
        title,
        version,
        description: kir.meta?.description || `REST API generated by Kerangka from declarative model ${kir.app}.`
      },
      servers: [
        { url: serverUrl, description: "API Server" }
      ],
      paths,
      components: {
        schemas,
        parameters: SHARED_PARAMETERS,
        headers: REPLAY_HEADERS,
        responses: {
          ProblemResponse: {
            description: "Error response following RFC 9457",
            content: {
              "application/problem+json": {
                schema: { $ref: "#/components/schemas/ProblemDetails" }
              }
            }
          }
        },
        securitySchemes
      }
    };
    return options.includeOperationalRoutes
      ? withOperationalRoutes(spec, true)
      : spec;
  }
}
