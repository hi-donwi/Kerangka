/**
 * Kerangka Value Types
 * Specification Version: 0.1
 * Status: Draft
 * License: Apache-2.0
 *
 * The named `types` of a model (PLAN.md section 5.3, ADR-0066). A scalar type is replaced by its
 * base type and constraints wherever it is named, so no engine ever sees one. An object type stays
 * a name, and its fields and rules are compiled into `kir.types` in the form that the rows of an
 * embedded entity have, so that engines check both the same way.
 */

import { compileExpression } from "@kerangka/k1";
import { pointer, suggestion } from "./diagnostics.js";
import { FIELD_KEYS } from "./meta-schema.js";
import { COMPOSITE_TYPES, normalizeField, parseFieldShorthand, PRIMITIVE_TYPES } from "./shorthand.js";
import { CompilerDiagnostic, EntityDefinition, FieldDefinition, ValueTypeDefinition } from "./types.js";

type Report = (diagnostic: Omit<CompilerDiagnostic, "severity">) => void;
type Written = string | FieldDefinition;

interface Scalar {
  kind: "scalar";
  field: FieldDefinition;
}

interface Composite {
  kind: "object";
  name: string;
}

type Resolved = Scalar | Composite;

const OBJECT_TYPE_KEYS: readonly string[] = ["description", "fields", "invariants", "name", "rules", "type"];
const SCALAR_TYPE_KEYS: readonly string[] = FIELD_KEYS.filter((key) => !["compute", "renamedFrom", "target"].includes(key));

const isObject = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === "object" && !Array.isArray(value);

/** A default that an engine would have to evaluate, such as `today()`. */
const isCall = (value: unknown): boolean => typeof value === "string" && /^[A-Za-z_]\w*\(.*\)$/.test(value);

export class ValueTypes {
  /** The object types that the model declares or uses, by the name their fields give. */
  readonly objects: Record<string, ValueTypeDefinition> = {};
  private readonly resolved = new Map<string, Resolved | undefined>();
  private readonly resolving: string[] = [];

  constructor(
    private readonly declared: Record<string, unknown>,
    private readonly packaged: Record<string, unknown>,
    private readonly entityNames: readonly string[],
    private readonly report: Report
  ) {
    for (const name of Object.keys(declared)) {
      const primitive = PRIMITIVE_TYPES.includes(name) || COMPOSITE_TYPES.includes(name) || name === "timestamp";
      if (!primitive && !entityNames.includes(name)) continue;
      report({
        code: "TYPE_NAME_CLASH",
        message: `The type '${name}' has the name of ${primitive ? "a built-in type" : "an entity"}`,
        path: pointer("types", name),
        hint: "Give the type a name of its own.",
      });
    }
    for (const name of Object.keys(declared)) this.resolve(name);
  }

  /** Every name under which a field may give a type. */
  names(): string[] {
    return [...new Set([...Object.keys(this.packaged), ...Object.keys(this.declared), ...Object.keys(this.objects)])];
  }

  /** An entity, or the events, with every named type of its fields and inputs resolved. */
  expandEntity(name: string, entity: EntityDefinition, origins: Record<string, string>): EntityDefinition {
    const actions = entity.actions
      ? Object.fromEntries(
          Object.entries(entity.actions).map(([actionName, action]) => [
            actionName,
            isObject(action?.input)
              ? { ...action, input: this.expandFields(action.input, (f) => pointer("entities", name, "actions", actionName, "input", f)) }
              : action,
          ])
        )
      : undefined;
    return {
      ...entity,
      ...(entity.fields
        ? { fields: this.expandFields(entity.fields, (f) => origins[f] ?? pointer("entities", name, "fields", f)) }
        : {}),
      ...(actions ? { actions } : {}),
    } as EntityDefinition;
  }

  expandEvents(events: Record<string, unknown>): Record<string, unknown> {
    return Object.fromEntries(
      Object.entries(events).map(([name, event]) => {
        if (!isObject(event)) return [name, event];
        // An event is its fields, or holds them under `fields` or `payload`. A field has a `type`.
        const key = ["fields", "payload"].find((k) => isObject(event[k]) && !("type" in (event[k] as object)));
        const at = (...rest: string[]) => pointer("events", name, ...(key ? [key] : []), ...rest);
        if (key) return [name, { ...event, [key]: this.expandFields(event[key] as Record<string, Written>, at) }];
        return [name, this.expandFields(event, at)];
      })
    );
  }

  /** Fields whose type names no value type are left exactly as they were written. */
  private expandFields(
    fields: Record<string, unknown>,
    at: (field: string) => string
  ): Record<string, any> {
    return Object.fromEntries(
      Object.entries(fields).map(([fieldName, written]) => {
        if (typeof written !== "string" && !isObject(written)) return [fieldName, written];
        const field = normalizeField(written as Written);
        const expanded = this.expand(field, written as Written, at(fieldName));
        return [fieldName, expanded === field ? written : expanded];
      })
    );
  }

  /** The field with its type resolved, or the field itself when there is nothing to resolve. */
  private expand(field: FieldDefinition, written: Written, path: string): FieldDefinition {
    if (typeof field.type !== "string") return field;
    if (field.type === "list" && isObject(field.element)) {
      const element = field.element as unknown as FieldDefinition;
      const named = element.type === "ref" ? element.target : element.type;
      if (named === undefined || !this.isTypeName(named)) return field;
      const { target: _target, ...rest } = element;
      const item = this.expand({ ...rest, type: named, required: true }, { ...rest, type: named }, `${path}/element`);
      return { ...field, element: item };
    }

    // "Score > 5": an exclusive bound is read on the grid of the base type, which the shorthand
    // parser cannot know from the name of the type alone.
    const bounded = /^([A-Za-z_@][\w:@/.-]*)\s*([<>].*)$/.exec(field.type);
    const name = bounded ? bounded[1]! : field.type;
    if (!this.isTypeName(name)) return field;

    const type = this.resolve(name);
    if (!type) return { ...field, type: name };
    if (type.kind === "object") {
      for (const key of ["min", "max", "values", "precision", "scale"] as const) {
        if (field[key] === undefined && !(bounded && key === "min")) continue;
        this.report({
          code: "TYPE_WIDENED",
          message: `'${name}' is an object type, so a field of it takes no ${bounded ? "bound" : `'${key}'`}`,
          path,
          hint: `Put the constraint on a field of ${name}, or write it as a rule of the type.`,
        });
        break;
      }
      return { ...field, type: type.name };
    }

    let layer = field;
    if (bounded) {
      const base = type.field;
      const text = base.type === "decimal" && base.scale !== undefined ? `decimal(${base.precision},${base.scale})` : base.type;
      const read = parseFieldShorthand(`${text} ${bounded[2]}`);
      if (read.type !== base.type) return field;
      layer = { ...field, type: name, ...(read.min !== undefined ? { min: read.min } : {}), ...(read.max !== undefined ? { max: read.max } : {}) };
    }
    const optional = typeof written === "string" ? written.includes("?") : written.required === false;
    return this.narrow(name, type.field, layer, optional, path);
  }

  /** What a field, or a type built on a type, adds to it. It may only narrow it. */
  private narrow(name: string, base: FieldDefinition, own: FieldDefinition, optional: boolean, path: string): FieldDefinition {
    const widened = (what: string, hint: string) =>
      this.report({ code: "TYPE_WIDENED", message: `A field of type '${name}' may only narrow it, but ${what}`, path, hint });
    const result: FieldDefinition = { ...base, required: Boolean(base.required || own.required) };
    if (optional && base.required) widened("it is optional while the type is required", "Leave the `?` or `required: false` out.");
    if (own.min !== undefined) {
      if (base.min !== undefined && own.min < base.min) widened(`its minimum ${own.min} is below ${base.min}`, `Use a minimum of at least ${base.min}.`);
      else result.min = own.min;
    }
    if (own.max !== undefined) {
      if (base.max !== undefined && own.max > base.max) widened(`its maximum ${own.max} is above ${base.max}`, `Use a maximum of at most ${base.max}.`);
      else result.max = own.max;
    }
    if (own.values !== undefined) {
      const extra = own.values.filter((value) => base.values !== undefined && !base.values.includes(value));
      if (extra.length > 0) widened(`it adds the value '${extra[0]}'`, `Use values from: ${base.values!.join(", ")}.`);
      else result.values = own.values;
    }
    for (const key of ["precision", "scale"] as const) {
      if (own[key] !== undefined && own[key] !== base[key]) widened(`it changes the ${key}`, "Declare another type for another size.");
    }
    if (own.unique) result.unique = true;
    for (const key of ["default", "description", "compute", "renamedFrom", "permissions", "system", "immutable"] as const) {
      if (own[key] !== undefined) (result as unknown as Record<string, unknown>)[key] = own[key];
    }
    return result;
  }

  private definition(name: string): unknown {
    if (Object.hasOwn(this.declared, name)) return this.declared[name];
    return Object.hasOwn(this.packaged, name) ? this.packaged[name] : undefined;
  }

  private isTypeName(name: string): boolean {
    return (
      this.definition(name) !== undefined &&
      !this.entityNames.includes(name) &&
      !PRIMITIVE_TYPES.includes(name) &&
      !COMPOSITE_TYPES.includes(name)
    );
  }

  /**
   * The name an object type has in the IR. A package registers a type under its short name and
   * under `package:name`: they are one type, so they become one name.
   */
  private canonical(name: string): string {
    const colon = name.lastIndexOf(":");
    if (colon < 0 || Object.hasOwn(this.declared, name)) return name;
    const local = name.slice(colon + 1);
    if (this.definition(local) === this.definition(name) && !this.entityNames.includes(local)) return local;
    const prefix = name.slice(0, colon).split("/").pop()!;
    return prefix.replace(/(?:^|[^A-Za-z0-9])([A-Za-z0-9])/g, (_, c: string) => c.toUpperCase()) + local;
  }

  private resolve(name: string): Resolved | undefined {
    if (this.resolved.has(name)) return this.resolved.get(name);
    const path = pointer("types", name);
    if (this.resolving.includes(name)) {
      this.report({
        code: "TYPE_CYCLE",
        message: `The type '${name}' is built on itself: ${[...this.resolving.slice(this.resolving.indexOf(name)), name].join(" -> ")}`,
        path,
        hint: "A value cannot contain itself. Use an entity and a ref(...) for a recursive structure.",
      });
      return undefined;
    }
    this.resolving.push(name);
    const definition = this.definition(name);
    const result = isObject(definition) && "fields" in definition
      ? this.resolveObject(name, definition, path)
      : this.resolveScalar(name, definition, path);
    this.resolving.pop();
    this.resolved.set(name, result);
    return result;
  }

  private unknownKeys(value: Record<string, unknown>, known: readonly string[], path: string, owner: string): void {
    for (const key of Object.keys(value)) {
      if (known.includes(key)) continue;
      this.report({
        code: "UNKNOWN_KEY",
        message: `'${key}' is no part of ${owner}`,
        path: `${path}${pointer(key)}`,
        hint: suggestion(key, known, "keys"),
      });
    }
  }

  private resolveScalar(name: string, definition: unknown, path: string): Scalar | undefined {
    const invalid = (message: string, hint: string): undefined => {
      this.report({ code: "TYPE_INVALID", message: `The type '${name}' ${message}`, path, hint });
      return undefined;
    };
    const hint = 'Write a type such as "integer >= 0", or { "fields": { ... } }.';
    if (typeof definition !== "string" && !isObject(definition)) return invalid("is neither a type nor an object of fields", hint);
    if (isObject(definition)) {
      this.unknownKeys(definition, SCALAR_TYPE_KEYS, path, `the type '${name}'`);
      if (typeof definition.type !== "string") return invalid("has neither `type` nor `fields`", hint);
    }
    const written = definition as Written;
    let field: FieldDefinition =
      typeof written === "string"
        ? parseFieldShorthand(written)
        : { ...parseFieldShorthand(written.type), ...written, type: parseFieldShorthand(written.type).type };
    if (typeof written !== "string" && written.required === undefined) field.required = parseFieldShorthand(written.type).required;

    const expanded = this.expand(field, written, path);
    if (expanded !== field && this.objects[expanded.type]) return invalid("is another name for an object type", `Give the field that type directly.`);
    field = expanded;
    const known = PRIMITIVE_TYPES.includes(field.type) || COMPOSITE_TYPES.includes(field.type) || this.entityNames.includes(field.type);
    if (!known) {
      this.report({
        code: "UNKNOWN_TYPE",
        message: `The type '${name}' is built on the unknown type '${field.type}'`,
        path,
        hint: suggestion(field.type, [...PRIMITIVE_TYPES, ...COMPOSITE_TYPES, ...this.names()], "types"),
      });
      return undefined;
    }
    return { kind: "scalar", field };
  }

  private resolveObject(name: string, definition: Record<string, unknown>, path: string): Composite {
    const canonical = this.canonical(name);
    const composite: Composite = { kind: "object", name: canonical };
    if (this.objects[canonical]) return composite;
    this.unknownKeys(definition, OBJECT_TYPE_KEYS, path, `the object type '${name}'`);
    const invalid = (message: string, at: string, hint: string) =>
      this.report({ code: "TYPE_INVALID", message: `The type '${name}' ${message}`, path: at, hint });

    const fields: Record<string, FieldDefinition> = {};
    if (!isObject(definition.fields)) {
      invalid("has `fields` that is not an object", `${path}/fields`, 'Write "fields": { "amount": "decimal(12,2)!" }.');
    }
    for (const [fieldName, written] of Object.entries(isObject(definition.fields) ? definition.fields : {})) {
      const at = `${path}${pointer("fields", fieldName)}`;
      if (typeof written !== "string" && !isObject(written)) {
        invalid(`has a field '${fieldName}' that is no field`, at, 'Write a type such as "string!".');
        continue;
      }
      if (isObject(written)) this.unknownKeys(written, FIELD_KEYS, at, "a field");
      const field = this.expand(normalizeField(written as Written), written as Written, at);
      if (field.compute !== undefined) invalid(`computes '${fieldName}'`, at, "A value type holds what it is given. Compute the field on the entity.");
      if (field.unique) invalid(`makes '${fieldName}' unique`, at, "Nothing can keep a part of a value unique. Make a field of the entity unique.");
      if (isCall(field.default)) invalid(`gives '${fieldName}' a default that has to be computed`, at, "A default of a type is a plain value.");
      fields[fieldName] = field;
    }

    const conditions = (key: "rules" | "invariants", checkKey: "check" | "assert") => {
      const list = definition[key] ?? [];
      if (!Array.isArray(list)) {
        invalid(`has '${key}' that is not a list`, `${path}/${key}`, `Write "${key}": ["a condition"].`);
        return [];
      }
      return list.map((entry: unknown, i: number) => {
        const at = `${path}/${key}/${i}`;
        const rule: Record<string, unknown> = typeof entry === "string" ? { [checkKey]: entry } : isObject(entry) ? entry : {};
        this.unknownKeys(rule, key === "rules" ? ["check", "field", "id", "message"] : ["assert", "id", "message"], at, `a ${key.slice(0, -1)} of a type`);
        const source = rule[checkKey];
        let compiled: unknown = source;
        if (typeof source === "string") {
          try {
            compiled = compileExpression(source);
          } catch (error) {
            this.report({
              code: "EXPRESSION_ERROR",
              message: `Invalid ${key.slice(0, -1)} of the type '${name}': ${(error as Error).message}`,
              path: at,
              hint: "Write a condition on the fields of the type.",
            });
          }
        } else if (!isObject(source)) {
          invalid(`has a ${key.slice(0, -1)} without '${checkKey}'`, at, `Write "${checkKey}": "a condition".`);
        }
        const what = typeof source === "string" ? `satisfy ${source}` : "satisfy its rules";
        return {
          id: (rule.id as string | undefined) ?? `${canonical}_${key === "rules" ? "rule" : "inv"}_${i + 1}`,
          ...(rule.field !== undefined ? { field: rule.field as string } : {}),
          message: (rule.message as string | undefined) ?? `${canonical} must ${what}`,
          [checkKey]: compiled,
        };
      });
    };

    const rules = conditions("rules", "check");
    const invariants = conditions("invariants", "assert");
    this.objects[canonical] = {
      ...(typeof definition.description === "string" ? { description: definition.description } : {}),
      fields,
      ...(rules.length > 0 ? { rules: rules as unknown as ValueTypeDefinition["rules"] } : {}),
      ...(invariants.length > 0 ? { invariants: invariants as unknown as ValueTypeDefinition["invariants"] } : {}),
    };
    return composite;
  }
}
