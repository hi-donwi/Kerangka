/**
 * What every code generator needs to know about a model, in one place.
 * Specification Version: 0.1
 * Status: Draft
 * License: Apache-2.0
 *
 * The generators used to read the fields themselves, each in its own way, and disagreed on what a
 * record holds. A generated type is of use only when it reads the JSON of a real record, so what
 * that JSON is, is decided here.
 */

import { isAlwaysAnswered } from "../access.js";
import { FieldDefinition, KIRDocument } from "../types.js";

/** What a value is on the wire. */
export type Shape =
  | { kind: "text" | "int" | "float" | "decimal" | "bool" | "date" | "instant" | "any" }
  | { kind: "enum"; name: string; values: string[] }
  | { kind: "embedded"; entity: string }
  | { kind: "list"; element: Shape };

export interface FieldShape {
  name: string;
  /** Every record that a caller is answered has it. */
  required: boolean;
  /** Who creates a record has to say it, where the model has no default for it. */
  requiredToCreate: boolean;
  shape: Shape;
  /** A default that is a plain value. One that is an expression is for the engine to fill in. */
  literal?: string | number | boolean;
  computed: boolean;
  hasDefault: boolean;
}

export interface EntityShape {
  name: string;
  embedded: boolean;
  key: string;
  fields: FieldShape[];
}

/** The entities of a model, each with its key, also when the model does not declare that field. */
export function entityShapes(kir: KIRDocument): EntityShape[] {
  // An object type is held in place like an embedded entity, and comes before what holds it.
  const types = Object.entries(kir.types ?? {}).map(([name, type]) => [name, { key: "", embedded: true, fields: type.fields }] as const);
  return [...types, ...Object.entries(kir.entities ?? {})].map(([name, entity]) => {
    const key = entity.embedded ? (entity.key || "") : entity.key || "id";
    const embedded = Boolean(entity.embedded);
    const fields = Object.entries(entity.fields).map(([field, definition]): FieldShape => {
      const shape = shapeOf(kir, name, field, definition);
      return {
        name: field,
        required: isAlwaysAnswered(definition),
        requiredToCreate: Boolean(definition.required),
        shape,
        literal: literalDefault(definition.default, shape),
        computed: definition.compute !== undefined,
        hasDefault: definition.default !== undefined,
      };
    });
    if (!entity.fields[key] && !embedded) {
      fields.unshift({ name: key, required: false, requiredToCreate: false, shape: { kind: "text" }, computed: false, hasDefault: false });
    }
    return { name, embedded, key, fields };
  });
}

/** Every enumeration of the entities, in the order of the model. */
export function enumShapes(entities: EntityShape[]): { name: string; values: string[] }[] {
  return entities.flatMap(({ fields }) => fields.flatMap(({ shape }) => enumsIn(shape)));
}

function enumsIn(shape: Shape): { name: string; values: string[] }[] {
  if (shape.kind === "list") return enumsIn(shape.element);
  return shape.kind === "enum" ? [shape] : [];
}

/** Whether a kind of value occurs, so that a generator imports only what its code uses. */
export function uses(entities: EntityShape[], kind: Shape["kind"]): boolean {
  const holds = (shape: Shape): boolean => shape.kind === kind || (shape.kind === "list" && holds(shape.element));
  return entities.some(({ fields }) => fields.some(({ shape }) => holds(shape)));
}

function shapeOf(kir: KIRDocument, entity: string, name: string, field: FieldDefinition): Shape {
  if (!kir.entities?.[field.type] && kir.types?.[field.type]) return { kind: "embedded", entity: field.type };
  switch (field.type) {
    case "string":
    case "text":
    case "email":
    case "url":
    case "uuid":
    case "time":
      return { kind: "text" };
    case "int":
    case "integer":
      return { kind: "int" };
    case "float":
      return { kind: "float" };
    case "decimal":
      return { kind: "decimal" };
    case "bool":
    case "boolean":
      return { kind: "bool" };
    case "date":
      return { kind: "date" };
    case "datetime":
    case "instant":
      return { kind: "instant" };
    case "enum":
      return field.values?.length
        ? { kind: "enum", name: `${entity}${pascalCase(name)}`, values: field.values }
        : { kind: "text" };
    case "ref": {
      // An embedded entity is held in place. Of any other a record holds the key.
      const target = field.target ? kir.entities?.[field.target] : undefined;
      if (field.target && target?.embedded) return { kind: "embedded", entity: field.target };
      const key = target?.fields[target.key || "id"]?.type;
      return { kind: key === "int" || key === "integer" ? "int" : "text" };
    }
    case "list":
      return { kind: "list", element: field.element ? shapeOf(kir, entity, name, field.element) : { kind: "any" } };
    default:
      // `json`.
      return { kind: "any" };
  }
}

function literalDefault(value: unknown, shape: Shape): FieldShape["literal"] {
  switch (shape.kind) {
    case "enum":
      return typeof value === "string" && shape.values.includes(value) ? value : undefined;
    case "bool":
      return typeof value === "boolean" ? value : undefined;
    case "int":
    case "float":
      return typeof value === "number" ? value : undefined;
    case "decimal":
      return (typeof value === "number" || typeof value === "string") && /^-?\d+(\.\d+)?$/.test(String(value))
        ? String(value)
        : undefined;
    case "text":
      // `now()` and `actor.id` are expressions, although a model writes them as text.
      return typeof value === "string" && !/[().$]/.test(value) ? value : undefined;
    default:
      return undefined;
  }
}

/** `unitPrice`, `unit_price` and `unit price` are the same two words. */
function words(text: string): string[] {
  return text
    .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
    .replace(/([A-Z]+)([A-Z][a-z])/g, "$1 $2")
    .split(/[^A-Za-z0-9]+/)
    .filter(Boolean);
}

/** `UnitPrice`. A name that starts with a digit is no identifier, so `V` goes before it. */
export function pascalCase(text: string): string {
  const name = words(text).map((word) => word.charAt(0).toUpperCase() + word.slice(1)).join("");
  return startsWell(name, "V");
}

/** `unitPrice` */
export function camelCase(text: string): string {
  const [first = "", ...rest] = words(text);
  const head = first === first.toUpperCase() ? first.toLowerCase() : first.charAt(0).toLowerCase() + first.slice(1);
  return startsWell(head + rest.map((word) => word.charAt(0).toUpperCase() + word.slice(1)).join(""), "v");
}

/** `unit_price` */
export function snakeCase(text: string): string {
  return startsWell(words(text).join("_").toLowerCase(), "v");
}

function startsWell(name: string, letter: string): string {
  return /^[A-Za-z]/.test(name) ? name : `${letter}${name}`;
}

/**
 * Gives every name of one scope an identifier of its own. Two values such as `a-b` and `a_b` have the
 * same words, and a language refuses its keywords.
 */
export function identifiers(names: string[], identify: (name: string) => string, reserved = new Set<string>()): Map<string, string> {
  const taken = new Set<string>();
  return new Map(
    names.map((name) => {
      let identifier = identify(name);
      while (taken.has(identifier) || reserved.has(identifier)) identifier += "_";
      taken.add(identifier);
      return [name, identifier];
    }),
  );
}
