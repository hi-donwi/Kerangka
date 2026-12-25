/**
 * The Kerangka model meta-schema, and an offline validator for it.
 *
 * ## Why this exists
 *
 * The compiler validated *names*: a field type that does not resolve, an entity that is not
 * declared, a function that does not exist. That is the semantic layer, and it works. What it
 * did not do was check that the document was *structurally* a model at all, and the result
 * was that a malformed document failed in one of three unhelpful ways:
 *
 * - An unknown key was ignored. A typo'd `fieds` dropped every field on the entity and
 *   compilation succeeded, which is the worst outcome available: a model that means something
 *   other than what was written, with no error.
 * - A malformed container was ignored. An entity that was the string `"Customer"` vanished
 *   from the compiled model.
 * - A field with no `type` reached the semantic layer and threw a raw `TypeError` — a stack
 *   trace in a user's face instead of a diagnostic with a pointer.
 *
 * So this is the L0 layer: does this document have the shape of a Kerangka model. It runs
 * before anything else touches the document, and a document that fails it is never compiled.
 *
 * ## No dependencies, on purpose
 *
 * There is no `ajv` here and no network fetch, and there will not be one. The compiler has to
 * run in a build that has not installed anything, on a machine that may be offline, and a
 * validator that cannot run is a validator nobody runs. So the checks are written out, and the
 * JSON Schema is published *alongside* them rather than being what executes.
 *
 * That creates the obvious risk: the schema and the validator are two descriptions of the same
 * shape and can drift. `meta-schema.test.ts` runs both over the same corpus of documents and
 * asserts they agree, which is the only thing keeping them honest.
 */

import { EVERYONE, FIELD_PERMISSION_OPERATIONS, PERMISSION_OPERATIONS, roleCycle, roleIncludes, roleNames } from "./access.js";
import { pointer, suggestion } from "./diagnostics.js";
import type { CompilerDiagnostic } from "./types.js";

export const MODEL_SCHEMA_URI = "https://kerangka.dev/schema/v0.1/model.schema.json";

/**
 * The keys a model document may declare at its root.
 *
 * Every one of these is real and read by the compiler. Anything else is a typo, and a typo
 * here is silent: the key is carried into the output and read by nothing.
 */
export const ROOT_KEYS = [
  "kerangka",
  "app",
  "$schema",
  "meta",
  "roles",
  "access",
  "lint",
  "multitenancy",
  "packages",
  "types",
  "contexts",
  "traits",
  "entities",
  "queries",
  "events",
  "policies",
  "decisions",
  "defs",
  "schedules",
  "extensions",
  "views",
  "navigation",
  "examples"
] as const;

/** Root keys whose value must be a map of declarations. */
const MAP_KEYS = [
  "traits",
  "entities",
  "queries",
  "events",
  "policies",
  "decisions",
  "schedules",
  "extensions",
  "views"
] as const;

/** Root keys whose value must be an array. */
const LIST_KEYS = ["contexts", "navigation", "examples"] as const;

/** The keys the definition of a role may have. */
const ROLE_KEYS = ["description", "includes"] as const;

/** The keys an entity may declare. */
export const ENTITY_KEYS = [
  "actions",
  "embedded",
  "exclude",
  "fields",
  "indexes",
  "invariants",
  "key",
  "permissions",
  "readFilter",
  "rules",
  "traits",
  "uses",
  "workflow"
] as const;

/** The keys a field may declare. */
export const FIELD_KEYS = [
  "compute",
  "default",
  "description",
  "element",
  "max",
  "min",
  "precision",
  "renamedFrom",
  "required",
  "scale",
  "target",
  "type",
  "unique",
  "values"
] as const;

/**
 * The keys a trait may declare. A trait adds to an entity, and an entity template is what
 * declares a whole one, so a workflow, an action or an index is no member of a trait.
 */
export const TRAIT_KEYS = [
  "trait",
  "description",
  "fields",
  "defaults",
  "rules",
  "invariants",
  "permissions",
  "readFilter"
] as const;

/** The keys a field of an entity may declare: `permissions` says who may read and set it (ADR-0076). */
export const ENTITY_FIELD_KEYS = [...FIELD_KEYS, "permissions"] as const;

/** The keys a field of a trait may declare: `system` marks one that only the server sets (ADR-0056). */
export const TRAIT_FIELD_KEYS = [...ENTITY_FIELD_KEYS, "system", "immutable"] as const;

/** The keys an entry of an entity's `traits` may declare, where it is not the bare name. */
export const TRAIT_USE_KEYS = ["trait", "name", "exclude"] as const;

/** The keys a context may declare in `context.kerangka.json` (PLAN.md §7.3). */
export const CONTEXT_KEYS = [
  "context",
  "$schema",
  "description",
  "glossary",
  "dependsOn",
  "exports",
  "entities",
  "events",
  "policies",
  "queries",
  "decisions",
  "schedules",
  "traits",
  "defs",
  "uses"
] as const;

/** What a context can export. */
export const EXPORT_KEYS = ["entities", "events", "actions", "queries"] as const;

/** The keys of a context whose value must be a map of declarations. */
export const CONTEXT_MAP_KEYS = ["entities", "events", "policies", "queries", "decisions", "schedules", "traits"] as const;

/** The keys an entity's `workflow` may declare. */
export const WORKFLOW_KEYS = [
  "field",
  "states",
  "initial",
  "terminal",
  "final",
  "transitions",
  "tasks"
] as const;

/** The keys one transition may declare. */
export const TRANSITION_KEYS = [
  "from",
  "to",
  "roles",
  "when",
  "then",
  "emit",
  "after",
  "timer"
] as const;

/** The keys one action may declare. `do` is the declared name for the statement list. */
export const ACTION_KEYS = ["roles", "input", "when", "run", "emit", "do", "then"] as const;

/**
 * The keys that make an object a template instance (PLAN.md §7.5) rather than a declaration.
 * Any other key beside them is merged into the expansion, so it must be a key of the position
 * the instance stands in; what it holds is checked once the template has been expanded.
 */
export const TEMPLATE_INSTANCE_KEYS = ["use", "with"] as const;

/**
 * The keys a view may declare. A view is exactly one of `dashboard`, `list`, or `form`; the
 * rest refine it. `filters` is declared by PLAN.md §5.1 and not read by the UIDL projector yet.
 */
export const VIEW_KINDS = ["dashboard", "list", "form"] as const;
export const VIEW_KEYS = [...VIEW_KINDS, "columns", "filters", "open", "actions", "sections", "sectionTitles", "presentation"] as const;
/** The keys of an object entry in `navigation` (ADR-0052). */
export const NAVIGATION_ENTRY_KEYS = ["view", "roles"] as const;

/** The keys one rule may declare. */
export const RULE_KEYS = ["id", "field", "message", "check", "versions", "effectiveDate"] as const;

/**
 * The keys one invariant may declare.
 *
 * `InvariantDefinition` is three fields, all of them load-bearing: the compiler copies
 * whatever is present, so an invariant with no `assert` never fails and one with no `message`
 * fails with nothing to tell the user.
 */
export const INVARIANT_KEYS = ["id", "message", "assert"] as const;

/** The keys one period of a versioned rule may declare. */
export const VERSION_KEYS = ["validFrom", "validTo", "check", "message"] as const;

/** A field to order by: `name`, `-name`, `+name`, `name asc` or `name desc`. */
const ORDER_BY = /^(?:[-+][A-Za-z_]\w*|[A-Za-z_]\w*(?: (?:asc|desc))?)$/;

type Diagnostic = Omit<CompilerDiagnostic, "severity">;

const isPlainObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

class StructuralValidator {
  readonly diagnostics: Diagnostic[] = [];

  error(code: string, message: string, path: string, hint?: string): void {
    const duplicate = this.diagnostics.some(
      (d) => d.code === code && d.path === path && d.message === message
    );
    if (duplicate) return;
    this.diagnostics.push({ code, message, path, ...(hint ? { hint } : {}) });
  }

  /**
   * Check a map of string values, e.g. `packages` mapping a path to a package name.
   *
   * A separate check because `packages` is a map of strings, and putting it in `MAP_KEYS`
   * made every package in every generated workspace an error.
   */
  private checkStringMap(doc: Record<string, unknown>, key: string): void {
    const value = doc[key];
    if (value === undefined) return;
    if (!isPlainObject(value)) {
      this.error(
        "SCHEMA_INVALID",
        `'${key}' must be an object, not ${describe(value)}.`,
        pointer(key),
        `Write "${key}": { "name": "value" }.`
      );
      return;
    }
    for (const [name, entry] of Object.entries(value)) {
      if (typeof entry !== "string") {
        this.error(
          "SCHEMA_INVALID",
          `'${key}.${name}' must be a string, not ${describe(entry)}.`,
          pointer(key, name),
          `Each entry under '${key}' maps a name to a string.`
        );
      }
    }
  }

  /**
   * Check a map of declarations: every entry must be an object, unless the map is one whose
   * entries may be written as a string.
   *
   * The field shorthand is the exception, and it is handled in `validateFields` rather than
   * here, because it applies to the values under `entities.<name>.fields` and not to the
   * entity itself. Getting that wrong in the other direction let `{"Thing": "Thing"}` pass,
   * and the entity then vanished from the model without a word.
   */
  private checkMap(
    doc: Record<string, unknown>,
    key: string,
    allowShorthand = false,
    path: string = pointer(key)
  ): void {
    const value = doc[key];
    if (value === undefined) return;
    if (!isPlainObject(value)) {
      this.error(
        "SCHEMA_INVALID",
        `'${key}' must be an object of declarations, not ${describe(value)}.`,
        path,
        `Write "${key}": { "name": ... }, not "${key}": ${JSON.stringify(value)?.slice(0, 40)}.`
      );
      return;
    }
    for (const [name, declaration] of Object.entries(value)) {
      if (declaration === null || declaration === undefined) continue;
      // `types: { Money: "decimal(12,2)" }` is the same shorthand a field uses, and
      // rejecting it made a value type unusable in its short form.
      if (allowShorthand && typeof declaration === "string") continue;
      if (!isPlainObject(declaration)) {
        this.error(
          "SCHEMA_INVALID",
          `'${key}.${name}' must be an object, not ${describe(declaration)}.`,
          `${path}/${name}`,
          `Each entry under '${key}' declares something. A ${describe(declaration)} declares nothing.`
        );
      }
    }
  }

  private checkDefs(doc: Record<string, unknown>): void {
    const defs = doc.defs;
    if (defs === undefined) return;
    const hint = 'Write "defs": { "isOverdue": "...", "withTax": { "params": ["amount"], "expr": "..." } }.';
    if (!isPlainObject(defs)) {
      this.error("SCHEMA_INVALID", `'defs' must be an object, not ${describe(defs)}.`, pointer("defs"), hint);
      return;
    }
    for (const [name, def] of Object.entries(defs)) {
      if (typeof def === "string" || isPlainObject(def)) continue;
      this.error("SCHEMA_INVALID", `'defs.${name}' must be an expression or an object, not ${describe(def)}.`, pointer("defs", name), hint);
    }
  }

  private checkList(doc: Record<string, unknown>, key: string): void {
    const value = doc[key];
    if (value === undefined) return;
    if (!Array.isArray(value)) {
      this.error(
        "SCHEMA_INVALID",
        `'${key}' must be an array, not ${describe(value)}.`,
        pointer(key),
        `Write "${key}": [ ... ], not "${key}": ${JSON.stringify(value)?.slice(0, 40)}.`
      );
    }
  }

  private unknownKeys(
    value: Record<string, unknown>,
    known: readonly string[],
    path: (key: string) => string,
    label: string
  ): void {
    for (const key of Object.keys(value)) {
      if ((known as readonly string[]).includes(key)) continue;
      this.error(
        "UNKNOWN_KEY",
        `Unknown ${label} '${key}'.`,
        path(key),
        suggestion(
          key,
          known,
          label === "entity key" ? "entity keys" : label === "field key" ? "field keys" : `${label}s`
        )
      );
    }
  }

  validate(doc: unknown): Diagnostic[] {
    if (!isPlainObject(doc)) {
      this.error("SCHEMA_INVALID", "Document root must be an object.", "", "A model is a JSON object.");
      return this.diagnostics;
    }

    this.unknownKeys(doc, ROOT_KEYS, pointer, "root key");

    if (doc.kerangka !== undefined && typeof doc.kerangka !== "string") {
      this.error(
        "SCHEMA_INVALID",
        `'kerangka' must be a version string, not ${describe(doc.kerangka)}.`,
        pointer("kerangka"),
        'Write "kerangka": "0.1".'
      );
    }
    if (doc.app !== undefined && typeof doc.app !== "string") {
      this.error(
        "SCHEMA_INVALID",
        `'app' must be a string, not ${describe(doc.app)}.`,
        pointer("app"),
        'Write "app": "invoicing".'
      );
    }

    for (const key of MAP_KEYS) this.checkMap(doc, key);
    this.checkMap(doc, "types", true);
    this.checkStringMap(doc, "packages");
    // Each def is a string or an object; the pass that resolves them reads their parts.
    this.checkDefs(doc);
    for (const key of LIST_KEYS) this.checkList(doc, key);

    // Settings objects, checked as objects rather than as maps of declarations. Their
    // entries are strings, and treating them as declarations flagged every `meta.title` in
    // every example on the first attempt.
    for (const key of ["meta", "lint", "multitenancy"]) {
      const value = doc[key];
      if (value !== undefined && !isPlainObject(value)) {
        this.error(
          "SCHEMA_INVALID",
          `'${key}' must be an object, not ${describe(value)}.`,
          pointer(key),
          `Write "${key}": { ... }.`
        );
      }
    }
    if (isPlainObject(doc.multitenancy) && doc.multitenancy.strategy !== undefined) {
      const strategies = ["discriminator", "schema", "database"];
      if (!strategies.includes(doc.multitenancy.strategy as string)) {
        this.error(
          "SCHEMA_INVALID",
          `'multitenancy.strategy' must be one of ${strategies.join(", ")}.`,
          pointer("multitenancy", "strategy"),
          suggestion(String(doc.multitenancy.strategy), strategies, "strategies")
        );
      }
    }

    if (doc.access !== undefined && doc.access !== "open" && doc.access !== "closed") {
      this.error(
        "SCHEMA_INVALID",
        `'access' must be "open" or "closed", not ${describe(doc.access)}.`,
        pointer("access"),
        'Write "access": "closed", and nobody may do what the model says nothing about.'
      );
    }

    this.validateRoles(doc.roles);
    this.validateTraits(doc.traits);
    this.validateEntities(doc.entities);
    this.validateViews(doc.views);
    this.validateNavigation(doc.navigation, doc.views, roleNames(doc.roles));
    return this.diagnostics;
  }

  /** Check the declared `roles`: a list of names, or a map from a role to what it includes. */
  private validateRoles(roles: unknown): void {
    if (roles === undefined) return;
    if (!Array.isArray(roles) && !isPlainObject(roles)) {
      this.error(
        "SCHEMA_INVALID",
        `'roles' must be an array of names or an object of roles, not ${describe(roles)}.`,
        pointer("roles"),
        'Write "roles": [ "clerk", "manager" ], or "roles": { "clerk": {}, "manager": { "includes": [ "clerk" ] } }.'
      );
      return;
    }
    if (Array.isArray(roles)) this.checkStringList(roles, "roles", pointer("roles"), "role names");
    const names = roleNames(roles);
    names.forEach((name, index) => {
      if (name !== EVERYONE) return;
      this.error(
        "ROLE_RESERVED",
        `No role can be called '${EVERYONE}', which is the word for every caller.`,
        pointer("roles", Array.isArray(roles) ? index : name),
        "Give the role another name."
      );
    });
    if (Array.isArray(roles)) return;

    for (const [name, definition] of Object.entries(roles)) {
      const at = (...rest: (string | number)[]) => pointer("roles", name, ...rest);
      if (!isPlainObject(definition)) {
        this.error(
          "SCHEMA_INVALID",
          `Role '${name}' must be an object, not ${describe(definition)}.`,
          at(),
          `Write "${name}": {}, or "${name}": { "includes": [ "clerk" ] }.`
        );
        continue;
      }
      this.unknownKeys(definition, ROLE_KEYS, (key) => at(key), "role key");
      if (definition.description !== undefined && typeof definition.description !== "string") {
        this.error("SCHEMA_INVALID", `'description' must be a string, not ${describe(definition.description)}.`, at("description"), "Say in a few words who has the role.");
      }
      this.checkStringList(definition.includes, "includes", at("includes"), "role names");
      if (!Array.isArray(definition.includes)) continue;
      definition.includes.forEach((included, index) => {
        if (typeof included !== "string" || names.includes(included)) return;
        this.error(
          "ROLE_UNKNOWN",
          `Role '${name}' includes '${included}', which 'roles' does not declare.`,
          at("includes", index),
          suggestion(included, names, "roles")
        );
      });
    }
    const cycle = roleCycle(roleIncludes(roles));
    if (cycle) {
      this.error(
        "ROLE_CYCLE",
        `The roles ${cycle.map((role) => `'${role}'`).join(" -> ")} include each other.`,
        pointer("roles", cycle[0]!, "includes"),
        "Leave out one of them. Roles that may do the same are one role."
      );
    }
  }

  /** Check the `roles` of an action or a transition: a list of names, or the word `everyone`. */
  private checkRoles(roles: unknown, path: string): void {
    if (roles === EVERYONE) return;
    this.checkStringList(roles, "roles", path, "role names");
    if (Array.isArray(roles)) this.checkNotEveryone(roles, (index) => `${path}/${index}`, "roles");
  }

  /** `everyone` stands for a whole list. In one, or as a role with a condition, it would be a role that nobody has. */
  private checkNotEveryone(roles: readonly unknown[], at: (index: number) => string, key: string): void {
    const index = roles.indexOf(EVERYONE);
    if (index < 0) return;
    this.error(
      "ROLE_RESERVED",
      `'${EVERYONE}' is every caller, and no role among others.`,
      at(index),
      `Write "${key}": "${EVERYONE}". For everyone who is signed in, declare a role that they all have.`
    );
  }

  /** The same layer for the part of a model that a context holds. */
  validateContext(context: unknown): Diagnostic[] {
    if (!isPlainObject(context)) {
      this.error("SCHEMA_INVALID", `A context must be an object, not ${describe(context)}.`, "", 'Write { "context": "billing", "entities": { ... } }.');
      return this.diagnostics;
    }
    for (const key of Object.keys(context)) {
      if ((CONTEXT_KEYS as readonly string[]).includes(key)) continue;
      this.error(
        "UNKNOWN_KEY",
        `Unknown context key '${key}'.`,
        pointer(key),
        (ROOT_KEYS as readonly string[]).includes(key)
          ? `'${key}' is declared in the root document of the workspace.`
          : suggestion(key, CONTEXT_KEYS, "context keys")
      );
    }
    this.checkString(context, "context", pointer);
    this.checkString(context, "description", pointer);
    for (const key of CONTEXT_MAP_KEYS) this.checkMap(context, key);
    this.checkDefs(context);
    this.checkNames(context.dependsOn, "dependsOn", pointer("dependsOn"));
    if (context.exports !== undefined && !isPlainObject(context.exports)) {
      this.error("SCHEMA_INVALID", `'exports' must be an object, not ${describe(context.exports)}.`, pointer("exports"), 'Write "exports": { "events": [ "InvoicePaid" ] }.');
    } else if (context.exports !== undefined) {
      this.unknownKeys(context.exports, EXPORT_KEYS, (key) => pointer("exports", key), "export kind");
      for (const [kind, names] of Object.entries(context.exports)) this.checkNames(names, kind, pointer("exports", kind));
    }
    this.validateTraits(context.traits);
    this.validateEntities(context.entities);
    return this.diagnostics;
  }

  /**
   * Check each trait. Nothing did, so a misspelled `permisions` or a `workflow` in a trait was
   * read by nobody, and every entity that used the trait went without it.
   */
  private validateTraits(traits: unknown): void {
    if (!isPlainObject(traits)) return; // already reported by checkMap
    for (const [name, trait] of Object.entries(traits)) this.validateTrait(name, trait, pointer("traits", name));
  }

  validateTraitMap(traits: unknown): Diagnostic[] {
    this.checkMap({ traits }, "traits");
    this.validateTraits(traits);
    return this.diagnostics;
  }

  private validateTrait(name: string, trait: unknown, path: string): void {
    if (!isPlainObject(trait)) return; // already reported by checkMap
    const at = (key: string) => `${path}${pointer(key)}`;
    const label = `trait '${name}'`;
    for (const key of Object.keys(trait)) {
      if ((TRAIT_KEYS as readonly string[]).includes(key)) continue;
      this.error(
        "UNKNOWN_KEY",
        `Unknown trait key '${key}'.`,
        at(key),
        (ENTITY_KEYS as readonly string[]).includes(key)
          ? `A trait adds fields, rules, defaults, permissions and a read filter. Declare '${key}' on the entity, or use an entity template.`
          : suggestion(key, TRAIT_KEYS, "trait keys")
      );
    }
    this.checkString(trait, "trait", at);
    this.checkString(trait, "description", at);
    this.checkReadFilter(trait.readFilter, at, label);

    const fields = trait.fields;
    if (fields !== undefined && !isPlainObject(fields)) {
      this.error(
        "SCHEMA_INVALID",
        `The 'fields' of ${label} must be an object of field declarations, not ${describe(fields)}.`,
        at("fields"),
        `Write "fields": { "name": "string" }.`
      );
    } else if (fields !== undefined) {
      this.validateFields(fields, at("fields"), name, TRAIT_FIELD_KEYS);
      for (const [fieldName, field] of Object.entries(fields)) this.checkTraitField(name, fieldName, field, `${at("fields")}${pointer(fieldName)}`);
    }

    const defaults = trait.defaults;
    if (defaults !== undefined && !isPlainObject(defaults)) {
      this.error(
        "SCHEMA_INVALID",
        `The 'defaults' of ${label} must be an object of field values, not ${describe(defaults)}.`,
        at("defaults"),
        `Write "defaults": { "createdAt": "now()" }.`
      );
    } else if (defaults !== undefined) {
      const declared = isPlainObject(fields) ? Object.keys(fields) : [];
      for (const fieldName of Object.keys(defaults)) {
        if (declared.includes(fieldName)) continue;
        this.error(
          "UNKNOWN_FIELD",
          `The 'defaults' of ${label} name '${fieldName}', which is no field of the trait.`,
          `${at("defaults")}${pointer(fieldName)}`,
          suggestion(fieldName, declared, "fields")
        );
      }
    }

    this.validateRules(trait.rules, at, label, true);
    this.validateInvariants(trait.invariants, at, label, true);
    this.validatePermissions(trait.permissions, at);
  }

  /** `system` and `immutable` are read as `true`, so any other value would be the opposite of what it says. */
  private checkTraitField(traitName: string, fieldName: string, field: unknown, path: string): void {
    if (!isPlainObject(field)) return; // a shorthand, or already reported
    for (const key of ["system", "immutable"] as const) {
      if (field[key] === undefined || typeof field[key] === "boolean") continue;
      this.error("SCHEMA_INVALID", `'${key}' must be true or false, not ${describe(field[key])}.`, `${path}/${key}`, `Write "${key}": true.`);
    }
    if (field.immutable === true && field.system !== true) {
      this.error(
        "SCHEMA_INVALID",
        `Field '${traitName}.${fieldName}' is 'immutable' but not 'system', and a caller could still change it.`,
        `${path}/immutable`,
        `Add "system": true, so that only the server sets the field.`
      );
    }
  }

  /** Any other form would reach the engine as no filter it knows, which refuses every read. */
  private checkReadFilter(readFilter: unknown, at: (key: string) => string, label: string): void {
    if (readFilter === undefined || typeof readFilter === "string") return;
    this.error(
      "SCHEMA_INVALID",
      `The 'readFilter' of ${label} must be an expression, not ${describe(readFilter)}.`,
      at("readFilter"),
      `Write "readFilter": "ownerId == actor.id".`
    );
  }

  /**
   * Check which traits an entity uses. A trait named by text instead of in a list was used by
   * nobody: the entity had none of its fields, its read filter or its permissions.
   */
  private validateTraitUses(entity: Record<string, unknown>, at: (key: string) => string): void {
    this.checkStringList(entity.exclude, "exclude", at("exclude"), "names");
    for (const key of ["traits", "uses"] as const) {
      const uses = entity[key];
      if (uses === undefined) continue;
      if (!Array.isArray(uses)) {
        this.error(
          "SCHEMA_INVALID",
          `'${key}' must be an array of traits, not ${describe(uses)}.`,
          at(key),
          `Write "${key}": [ "std:auditable" ].`
        );
        continue;
      }
      uses.forEach((use: unknown, index) => {
        const path = `${at(key)}/${index}`;
        if (typeof use === "string") return;
        if (!isPlainObject(use)) {
          this.error(
            "SCHEMA_INVALID",
            `'${key}[${index}]' must be the name of a trait or an object, not ${describe(use)}.`,
            path,
            'Write "std:auditable", or { "trait": "std:auditable", "exclude": [ "updatedBy" ] }.'
          );
          return;
        }
        this.unknownKeys(use, TRAIT_USE_KEYS, (name) => `${path}/${name}`, "trait use key");
        const name = use.trait ?? use.name;
        if (typeof name !== "string" || name.length === 0) {
          this.error("SCHEMA_INVALID", `'${key}[${index}]' must name its trait in 'trait'.`, `${path}/trait`, 'Write { "trait": "std:auditable" }.');
        }
        this.checkStringList(use.exclude, "exclude", `${path}/exclude`, "names");
      });
    }
  }

  /**
   * Check each view says what it is. The UIDL projector renders a view only when it names a
   * `dashboard`, a `list`, or a `form`; anything else was skipped without a word, which is how
   * `{ "type": "list", "entity": "Todo" }` shipped in an example and never produced a screen.
   */
  private validateViews(views: unknown): void {
    if (!isPlainObject(views)) return; // already reported by checkMap
    for (const [name, view] of Object.entries(views)) {
      if (!isPlainObject(view)) continue; // already reported by checkMap
      const at = (key: string) => pointer("views", name, key);
      if (this.templateInstance(view, VIEW_KEYS, at, "view key")) continue;

      const kinds = VIEW_KINDS.filter((kind) => view[kind] !== undefined);
      if (view.sectionTitles !== undefined) {
        const titles = view.sectionTitles;
        if (typeof view.form !== "string" || !Array.isArray(view.sections) || !Array.isArray(titles)
          || titles.length !== view.sections.length
          || titles.some(title => typeof title !== "string" || !title.trim())
          || new Set(titles.map(title => typeof title === "string" ? title.trim().toLowerCase().replace(/\s+/g, "-") : title)).size !== titles.length) {
          this.error("VIEW_SECTION_TITLES_INVALID",
            "Form sectionTitles must contain one nonempty, unique title per section.",
            at("sectionTitles"), "Match sectionTitles to sections in the same order.");
        }
      }
      if (view.presentation !== undefined) {
        const presentation = view.presentation;
        const valid = isPlainObject(presentation)
          && typeof presentation.preset === "string"
          && /^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(presentation.preset)
          && typeof presentation.version === "string"
          && presentation.version.trim().length > 0
          && Object.keys(presentation).every((key) => key === "preset" || key === "version");
        if (!valid) {
          this.error(
            "VIEW_PRESENTATION_INVALID",
            "View presentation must provide a kebab-case preset id and a nonempty version.",
            at("presentation"),
            'Write "presentation": { "preset": "dense-business", "version": "0.1.0" }.',
          );
        }
      }
      const loose = typeof view.type === "string" && (VIEW_KINDS as readonly string[]).includes(view.type);
      for (const key of Object.keys(view)) {
        if ((VIEW_KEYS as readonly string[]).includes(key)) continue;
        this.error(
          "UNKNOWN_KEY",
          `Unknown view key '${key}'.`,
          at(key),
          loose && typeof view.entity === "string" && (key === "type" || key === "entity")
            ? `A view names its kind as the key: write "${String(view.type)}": "${view.entity}".`
            : suggestion(key, VIEW_KEYS, "view keys")
        );
      }
      if (kinds.length === 0 && !loose) {
        this.error(
          "VIEW_KIND_MISSING",
          `View '${name}' is not a dashboard, a list, or a form, so it renders nothing.`,
          pointer("views", name),
          `Add "list": "<Entity>", "form": "<Entity>", or "dashboard": [ ... ].`
        );
      } else if (kinds.length > 1) {
        this.error(
          "VIEW_KIND_CONFLICT",
          `View '${name}' declares ${kinds.join(" and ")}; a view is exactly one of them.`,
          pointer("views", name),
          "Split it into one view per kind."
        );
      }
    }
  }

  /**
   * Check each `navigation` entry (ADR-0052). A view id is shown to every role, as it always
   * was, and is not checked here. An object entry names a declared view and, optionally, the
   * declared roles that see it. Its filter is presentation, so it takes no condition: a role
   * that may not open the screen is still refused by the entity's permissions.
   */
  private validateNavigation(navigation: unknown, views: unknown, declaredRoles: readonly string[]): void {
    if (!Array.isArray(navigation)) return; // already reported by checkList
    const viewIds = isPlainObject(views) ? Object.keys(views) : [];
    navigation.forEach((entry, index) => {
      const at = pointer("navigation", String(index));
      if (typeof entry === "string") return;
      if (!isPlainObject(entry)) {
        this.error(
          "SCHEMA_INVALID",
          `'navigation[${index}]' must be a view id or an object, not ${describe(entry)}.`,
          at,
          'Write "home", or { "view": "approvals", "roles": [ "manager" ] }.'
        );
        return;
      }
      this.unknownKeys(entry, NAVIGATION_ENTRY_KEYS, (key) => `${at}/${key}`, "navigation entry key");
      if (typeof entry.view !== "string" || entry.view.length === 0) {
        this.error(
          "SCHEMA_INVALID",
          `'navigation[${index}]' must name its view in 'view'.`,
          `${at}/view`,
          'Write { "view": "approvals", "roles": [ "manager" ] }.'
        );
      } else if (!viewIds.includes(entry.view)) {
        this.error(
          "NAVIGATION_UNKNOWN_VIEW",
          `Navigation entry ${index} names view '${entry.view}', which is not declared in 'views'.`,
          `${at}/view`,
          suggestion(entry.view, viewIds, "views")
        );
      }
      if (entry.roles === undefined) return;
      if (!Array.isArray(entry.roles) || entry.roles.length === 0
        || entry.roles.some((role) => typeof role !== "string")) {
        this.error(
          "SCHEMA_INVALID",
          `'navigation[${index}].roles' must be a nonempty list of role names.`,
          `${at}/roles`,
          "Name at least one role, or remove 'roles' to show the entry to every role."
        );
        return;
      }
      entry.roles.forEach((role, roleIndex) => {
        if (declaredRoles.includes(role as string)) return;
        this.error(
          "NAVIGATION_UNKNOWN_ROLE",
          `Navigation entry ${index} shows view '${String(entry.view)}' to role '${String(role)}', which is not declared in 'roles'.`,
          `${at}/roles/${roleIndex}`,
          suggestion(String(role), declaredRoles, "roles")
        );
      });
    });
  }

  private validateEntities(entities: unknown): void {
    if (!isPlainObject(entities)) return;
    for (const [name, entity] of Object.entries(entities)) {
      if (!isPlainObject(entity)) continue; // already reported by checkMap
      const at = (key: string) => pointer("entities", name, key);
      if (this.templateInstance(entity, ENTITY_KEYS, at, "entity key")) continue;
      this.unknownKeys(entity, ENTITY_KEYS, at, "entity key");

      const fields = entity.fields;
      if (fields !== undefined && !isPlainObject(fields)) {
        // Reached when `fields` is a list or a string. The entity's fields then disappear
        // from the compiled model without a word, which is the same silent loss as a typo'd
        // key and deserves the same treatment.
        this.error(
          "SCHEMA_INVALID",
          `'entities.${name}.fields' must be an object of field declarations, not ${describe(fields)}.`,
          at("fields"),
          `Write "fields": { "name": "string" }, not ${JSON.stringify(fields)?.slice(0, 40)}.`
        );
        continue;
      }
      this.checkReadFilter(entity.readFilter, at, `'${name}'`);
      this.validateTraitUses(entity, at);
      this.validateFields(fields, at("fields"), name, ENTITY_FIELD_KEYS);
      this.validateIndexes(entity.indexes, at("indexes"), name);
      this.validateWorkflow(entity.workflow, at, name);
      this.validateActions(entity.actions, at, name);
      this.validateRules(entity.rules, at, name);
      this.validateInvariants(entity.invariants, at, name);
      const operations = isPlainObject(entity.workflow) ? entity.workflow.transitions : undefined;
      this.validatePermissions(entity.permissions, at, { action: entity.actions, transition: operations });
    }
  }

  /** Check that `indexes` is a list, and that each index names a field or a list of them. */
  private validateIndexes(indexes: unknown, at: string, entityName: string): void {
    if (indexes === undefined) return;
    const hint = 'Write "indexes": ["email", ["status", "-dueDate"]]: a field, or a list of fields.';
    if (!Array.isArray(indexes)) {
      this.error("SCHEMA_INVALID", `'indexes' of '${entityName}' must be an array, not ${describe(indexes)}.`, at, hint);
      return;
    }
    indexes.forEach((index: unknown, position) => {
      const fields: unknown[] = Array.isArray(index) ? index : [index];
      if (fields.length > 0 && fields.every((field) => typeof field === "string" && ORDER_BY.test(field))) return;
      this.error(
        "SCHEMA_INVALID",
        `Index ${position} of '${entityName}' must name a field or a list of fields, each as "name", "-name" or "name desc".`,
        `${at}/${position}`,
        hint
      );
    });
  }

  /**
   * Check an entity's `rules`: the form each rule is written in, and each period of a
   * versioned one.
   *
   * A rule written as a bare expression compiled to an empty rule. Probed rather than assumed:
   * `rules: ["amount > 0"]` compiles, and the IR comes back as `rules: [{}]` — no id, no
   * check, no message. A rule that can never fire, out of a document the compiler called
   * valid, with no error anywhere. The string form *is* honoured on a trait (`allowExpression`),
   * which is what makes it easy to write here by accident.
   */
  private validateRules(
    rules: unknown,
    entityAt: (key: string) => string,
    entityName: string,
    allowExpression = false
  ): void {
    if (rules === undefined) return;
    const listPath = entityAt("rules");
    if (!Array.isArray(rules)) {
      this.error(
        "SCHEMA_INVALID",
        `'rules' must be an array of rule declarations, not ${describe(rules)}.`,
        listPath,
        `Write "rules": [ { "id": ..., "message": ..., "check": ... } ].`
      );
      return;
    }

    rules.forEach((rule, index) => {
      if (allowExpression && typeof rule === "string") return;
      const at = (key: string) => `${listPath}/${index}${key ? `/${key}` : ""}`;
      if (!isPlainObject(rule)) {
        this.error(
          "SCHEMA_INVALID",
          `Rule ${index} of '${entityName}' must be an object, not ${describe(rule)}.`,
          `${listPath}/${index}`,
          `Each rule declares "id", "message" and "check". A bare expression here compiles to an empty rule that never fires.`
        );
        return;
      }

      this.unknownKeys(rule, RULE_KEYS, at, "rule key");

      // All three are load-bearing, and the IR keeps whatever is present. A rule with no `id`
      // cannot be named in a diagnostic; one with no `check` never fires; one with no `message`
      // fails with nothing to tell the user.
      if (rule.id === undefined) {
        this.error(
          "MISSING_RULE_ID",
          `Rule ${index} of '${entityName}' has no 'id'.`,
          at(""),
          `Every rule is named, for example "id": "amount-positive".`
        );
      } else if (typeof rule.id !== "string") {
        this.error(
          "SCHEMA_INVALID",
          `Rule ${index} of '${entityName}' has a non-string 'id'.`,
          at("id"),
          `Write "id": "amount-positive".`
        );
      }

      if (rule.message === undefined) {
        this.error(
          "MISSING_RULE_MESSAGE",
          `Rule ${index} of '${entityName}' has no 'message'.`,
          at(""),
          `Every rule says what it means, for example "message": "Amount must be positive".`
        );
      }

      if (rule.check === undefined) {
        this.error(
          "MISSING_RULE_CHECK",
          `Rule ${index} of '${entityName}' has no 'check'.`,
          at(""),
          `Every rule has a check, for example "check": "amount > 0".`
        );
      }

      this.checkString(rule, "field", at);
      this.checkString(rule, "effectiveDate", at);

      // `versions` being a list, and being non-empty, is already the compiler's business
      // (EFFECTIVE_VERSIONS_MALFORMED, EFFECTIVE_VERSIONS_EMPTY). Reporting it twice would
      // mean one fault with two codes, so this layer leaves the list's shape alone.
      if (rule.versions === undefined) return;
      if (!Array.isArray(rule.versions)) return; // the compiler already said so

      rule.versions.forEach((version, v) => {
        const vpath = `${at("versions")}/${v}`;
        if (!isPlainObject(version)) {
          this.error(
            "SCHEMA_INVALID",
            `Period ${v} of rule ${index} of '${entityName}' must be an object, not ${describe(version)}.`,
            vpath,
            `Each period declares "validFrom" and a "check".`
          );
          return;
        }
        this.unknownKeys(version, VERSION_KEYS, (key) => `${vpath}/${key}`, "version key");
        this.checkString(version, "validTo", (key) => `${vpath}/${key}`);
        // A period with no check is a date range during which the rule does not apply, which
        // reads in the model as coverage and behaves as a hole. `validFrom` is left alone: a
        // bad date is the verifier's business, and duplicating date parsing here would be the
        // two-places-to-keep-in-step problem ADR-0038 warns about.
        if (version.check === undefined) {
          this.error(
            "MISSING_VERSION_CHECK",
            `Period ${v} of rule ${index} of '${entityName}' has no 'check'.`,
            `${vpath}/check`,
            `Each period carries the check that was valid then, for example "check": "amount > 0".`
          );
        }
      });
    });
  }

  /**
   * Check an entity's `invariants`: the form each one is written in, and the two it cannot do
   * without.
   *
   * This is `validateRules` a second time, and it exists because the same silent loss was
   * waiting here. Probed rather than assumed: `invariants: ["amount > 0"]` compiles, and the
   * IR comes back as `invariants: [{}]` — no id, no message, no assert. The compiler reads
   * `inv.assert`, which on a string is `undefined`, so it copied `undefined` into all three
   * fields. An invariant that can never fail and can never be reported, out of a document the
   * compiler called valid.
   *
   * The string form *is* honoured on a trait, where the compiler gives it an id and a
   * message. That the two disagree is precisely why the form has to be stated on an entity
   * rather than inferred from the trait's behaviour.
   */
  private validateInvariants(
    invariants: unknown,
    entityAt: (key: string) => string,
    entityName: string,
    allowExpression = false
  ): void {
    if (invariants === undefined) return;
    const listPath = entityAt("invariants");
    if (!Array.isArray(invariants)) {
      this.error(
        "SCHEMA_INVALID",
        `'invariants' must be an array of invariant declarations, not ${describe(invariants)}.`,
        listPath,
        `Write "invariants": [ { "id": ..., "message": ..., "assert": ... } ].`
      );
      return;
    }

    invariants.forEach((invariant, index) => {
      if (allowExpression && typeof invariant === "string") return;
      const at = (key: string) => `${listPath}/${index}${key ? `/${key}` : ""}`;
      if (!isPlainObject(invariant)) {
        this.error(
          "SCHEMA_INVALID",
          `Invariant ${index} of '${entityName}' must be an object, not ${describe(invariant)}.`,
          `${listPath}/${index}`,
          `Each invariant declares "id", "message" and "assert". A bare expression here compiles to an empty invariant that never fails.`
        );
        return;
      }

      this.unknownKeys(invariant, INVARIANT_KEYS, at, "invariant key");

      if (invariant.id === undefined) {
        this.error(
          "MISSING_INVARIANT_ID",
          `Invariant ${index} of '${entityName}' has no 'id'.`,
          at(""),
          `Every invariant is named, for example "id": "amount-positive".`
        );
      } else if (typeof invariant.id !== "string") {
        this.error(
          "SCHEMA_INVALID",
          `Invariant ${index} of '${entityName}' has a non-string 'id'.`,
          at("id"),
          `Write "id": "amount-positive".`
        );
      }

      if (invariant.message === undefined) {
        this.error(
          "MISSING_INVARIANT_MESSAGE",
          `Invariant ${index} of '${entityName}' has no 'message'.`,
          at(""),
          `Every invariant says what it means, for example "message": "Amount must be positive".`
        );
      }

      if (invariant.assert === undefined) {
        this.error(
          "MISSING_INVARIANT_ASSERT",
          `Invariant ${index} of '${entityName}' has no 'assert'.`,
          at(""),
          `Every invariant has an assertion, for example "assert": "amount > 0".`
        );
      } else if (typeof invariant.assert !== "string" && !isPlainObject(invariant.assert)) {
        // An expression, so the two legal forms are the string and an already-parsed object.
        // What it *means* is the expression compiler's business; this only knows the forms.
        this.error(
          "SCHEMA_INVALID",
          `'assert' must be an expression, not ${describe(invariant.assert)}.`,
          at("assert"),
          `Write "assert": "amount > 0", or a parsed expression object.`
        );
      }
    });
  }

  /**
   * Check an entity's `permissions`: an operation map, and the two forms one operation's value
   * may be written in.
   *
   * The verifier walks a value two ways — an array of role names, or an object of role to
   * condition — and `examples/invoicing.kerangka.json` uses both in the same map: `read` is a
   * list, `update` is `{ admin: true, billing: "status == 'draft'" }`. Anything else matched
   * neither branch and was skipped, so the operation read as declared while granting nothing.
   * And `permissions: "admin"` was not an object at all, which skipped the whole block: the
   * roles in it then counted as having no permissions, the opposite of what the document said.
   *
   * A permission that grants nothing is a security-shaped hole, so this closes both.
   *
   * So is one for an operation that nobody asks for. `raed` left `read` open to everyone, and the
   * name of a transition here did not stop anyone from running it.
   */
  private validatePermissions(
    permissions: unknown,
    entityAt: (key: string) => string,
    elsewhere: { action?: unknown; transition?: unknown; operations?: readonly string[] } = {}
  ): void {
    const { operations = PERMISSION_OPERATIONS } = elsewhere;
    if (permissions === undefined) return;
    const base = entityAt("permissions");
    if (!isPlainObject(permissions)) {
      this.error(
        "SCHEMA_INVALID",
        `'permissions' must be an object of operations, not ${describe(permissions)}.`,
        base,
        `Write "permissions": { "read": [ "admin" ] }, not "permissions": ${JSON.stringify(permissions)?.slice(0, 40)}.`
      );
      return;
    }

    for (const [operation, value] of Object.entries(permissions)) {
      const path = `${base}/${operation}`;
      if (!operations.includes(operation)) {
        const kind = (["action", "transition"] as const).find((name) => {
          const declared = elsewhere[name];
          return isPlainObject(declared) && Object.hasOwn(declared, operation);
        });
        this.error(
          "UNKNOWN_KEY",
          `'${operation}' is no operation that 'permissions' decides.`,
          path,
          kind
            ? `The ${kind} '${operation}' says who may run it: write "roles" there.`
            : suggestion(operation, operations, "operations")
        );
        continue;
      }

      if (value === EVERYONE) continue;

      if (Array.isArray(value)) {
        this.checkNotEveryone(value, (index) => `${path}/${index}`, operation);
        value.forEach((role, index) => {
          if (typeof role === "string") return;
          this.error(
            "SCHEMA_INVALID",
            `'${operation}[${index}]' must be a string, not ${describe(role)}.`,
            `${path}/${index}`,
            `Each entry in '${operation}' is one role name.`
          );
        });
        continue;
      }

      if (isPlainObject(value)) {
        this.checkNotEveryone(Object.keys(value), () => `${path}/${EVERYONE}`, operation);
        for (const [role, condition] of Object.entries(value)) {
          // `true` grants unconditionally, `false` denies explicitly, and a string is a condition
          // decided against the record. A number reads as present and grants nothing.
          if (typeof condition === "boolean" || typeof condition === "string") continue;
          this.error(
            "SCHEMA_INVALID",
            `'${operation}/${role}' must be true, false, or an expression, not ${describe(condition)}.`,
            `${path}/${role}`,
            `Write "${operation}": { "${role}": true }, or "${operation}": { "${role}": "status == 'draft'" }.`
          );
        }
        continue;
      }

      this.error(
        "SCHEMA_INVALID",
        `'${operation}' must be an array of role names, an object of roles, or "${EVERYONE}", not ${describe(value)}.`,
        path,
        `Write "${operation}": [ "admin" ], or "${operation}": { "admin": true }.`
      );
    }
  }

  /**
   * Check an entity's `actions`: the form each action is written in, and each one's keys.
   *
   * An action written as a string compiled to an empty action. `actionDef.when` on the string
   * `"send"` is `undefined` rather than an error, so the result was an action that existed in
   * the API and did nothing when called — the same silent loss as an entity written as a
   * string, one level down.
   */
  private validateActions(
    actions: unknown,
    entityAt: (key: string) => string,
    entityName: string
  ): void {
    if (actions === undefined) return;
    const at = (key: string) => `${entityAt("actions")}/${key}`;
    this.checkMap({ actions }, "actions", false, entityAt("actions"));

    if (!isPlainObject(actions)) return; // already reported by checkMap

    for (const [name, action] of Object.entries(actions)) {
      if (!isPlainObject(action)) continue; // already reported by checkMap
      const aat = (key: string) => `${at(name)}${key ? `/${key}` : ""}`;
      if (this.templateInstance(action, ACTION_KEYS, aat, "action key")) continue;
      this.unknownKeys(action, ACTION_KEYS, aat, "action key");
      this.checkRoles(action.roles, aat("roles"));
      this.checkEmitList(action, aat);

      // `input` is a map of parameters in exactly the shape a field map is, so it gets the
      // same treatment — including the missing-`type` diagnostic, which is what stops an input
      // parameter reaching `normalizeField` with nothing to parse.
      if (action.input !== undefined) {
        if (!isPlainObject(action.input)) {
          this.error(
            "SCHEMA_INVALID",
            `'input' must be an object of parameters, not ${describe(action.input)}.`,
            aat("input"),
            `Write "input": { "name": "string" }.`
          );
        } else {
          this.validateFields(action.input, aat("input"), `${entityName}.${name}`);
        }
      }

      if (
        action.when !== undefined &&
        typeof action.when !== "string" &&
        !isPlainObject(action.when)
      ) {
        this.error(
          "SCHEMA_INVALID",
          `'when' must be an expression, not ${describe(action.when)}.`,
          aat("when"),
          `Write "when": "total > 0", or a parsed expression object.`
        );
      }

      // The compiler guards `run` with `typeof run === "object"`, so a string `run` is dropped
      // whole and the action quietly stops assigning anything.
      if (action.run !== undefined && !isPlainObject(action.run)) {
        this.error(
          "SCHEMA_INVALID",
          `'run' must be an object of assignments, not ${describe(action.run)}.`,
          aat("run"),
          `Write "run": { "field": "expression" }.`
        );
      }

      // `do` and `then` are the same list under two names, and both are read.
      for (const key of ["do", "then"] as const) {
        const statements = action[key];
        if (statements === undefined) continue;
        if (!Array.isArray(statements)) {
          this.error(
            "SCHEMA_INVALID",
            `'${key}' must be an array of statements, not ${describe(statements)}.`,
            aat(key),
            `Write "${key}": [ ... ], or omit it.`
          );
        }
      }
    }
  }

  private validateFields(
    fields: unknown,
    path: string,
    entityName: string,
    known: readonly string[] = FIELD_KEYS
  ): void {
    if (fields === undefined) return;
    if (!isPlainObject(fields)) return; // already reported by checkMap

    for (const [fieldName, field] of Object.entries(fields)) {
      if (typeof field === "string") {
        // The shorthand carries its own diagnostics from `normalizeField`, which knows how
        // to parse `decimal(12,2) >= 0 = 0` and say which part it did not understand. This
        // layer only has to know the form is legal, not what it means.
        continue;
      }
      this.validateDefinition(field, `${path}/${fieldName}`, `Field '${entityName}.${fieldName}'`, known);
    }
  }

  /** A field in its long form, and the element of a list, which has no short one. */
  private validateDefinition(
    definition: unknown,
    path: string,
    name: string,
    known: readonly string[] = FIELD_KEYS
  ): void {
    if (!isPlainObject(definition)) {
      this.error(
        "SCHEMA_INVALID",
        `${name} must be an object with a 'type', not ${describe(definition)}.`,
        path,
        `Write { "type": "string" }.`
      );
      return;
    }
    const at = (key: string) => `${path}${key ? `/${key}` : ""}`;
    this.unknownKeys(definition, known, at, "field key");
    if (known.includes("permissions")) this.validatePermissions(definition.permissions, at, { operations: FIELD_PERMISSION_OPERATIONS });

    // The one that used to throw. A field with no `type` reached the semantic layer as
    // `undefined` and produced `Cannot read properties of undefined (reading 'length')` —
    // a stack trace instead of a diagnostic naming the field that has no type.
    if (definition.type === undefined) {
      this.error(
        "MISSING_FIELD_TYPE",
        `${name} has no 'type'.`,
        at(""),
        `Every field declares a type, for example "type": "string".`
      );
    } else if (typeof definition.type !== "string") {
      this.error(
        "SCHEMA_INVALID",
        `${name} has a non-string type.`,
        at("type"),
        `Write "type": "string", not ${JSON.stringify(definition.type)?.slice(0, 40)}.`
      );
    }
    if (definition.element !== undefined) this.validateDefinition(definition.element, at("element"), `The element of ${name.replace(/^F/, "f")}`);
  }

  /** Check a list of names, or a map whose keys are the names. */
  private checkNames(value: unknown, key: string, path: string): void {
    if (!isPlainObject(value)) this.checkStringList(value, key, path, "names");
  }

  /** Check a value that must be a string, such as `workflow.field`. */
  private checkString(holder: Record<string, unknown>, key: string, at: (key: string) => string): void {
    const value = holder[key];
    if (value === undefined) return;
    if (typeof value !== "string") {
      this.error(
        "SCHEMA_INVALID",
        `'${key}' must be a string, not ${describe(value)}.`,
        at(key),
        `Write "${key}": "name", not "${key}": ${JSON.stringify(value)?.slice(0, 40)}.`
      );
    }
  }

  /**
   * Check a value that must be a list of names: `states`, `terminal`, or a transition's `roles`.
   *
   * A non-string entry is the silent half again. The engine compares these entries against a
   * state or a role name one at a time, so `["draft", 7]` compiles clean and the transition
   * that names the second entry matches nothing anywhere.
   */
  private checkStringList(
    value: unknown,
    key: string,
    path: string,
    noun: string
  ): void {
    if (value === undefined) return;
    if (!Array.isArray(value)) {
      this.error(
        "SCHEMA_INVALID",
        `'${key}' must be an array of ${noun}, not ${describe(value)}.`,
        path,
        `Write "${key}": [ "name" ], not "${key}": ${JSON.stringify(value)?.slice(0, 40)}.`
      );
      return;
    }
    value.forEach((entry, index) => {
      if (typeof entry === "string") return;
      this.error(
        "SCHEMA_INVALID",
        `'${key}[${index}]' must be a string, not ${describe(entry)}.`,
        `${path}/${index}`,
        `Each entry in '${key}' is one ${noun.replace(/s$/, "")}.`
      );
    });
  }

  /**
   * Check an `emit` list: a list of event names, or of declarations naming one.
   *
   * The verifier and the AsyncAPI projector both read this off the raw document, so it is
   * legal input and this layer must not report it as an unknown key. It was missing from
   * `ActionDefinition` and `WorkflowTransition` entirely, which made every model using the
   * shorthand look like it had a typo.
   */
  private checkEmitList(holder: Record<string, unknown>, at: (key: string) => string): void {
    const emit = holder.emit;
    if (emit === undefined) return;
    if (!Array.isArray(emit)) {
      this.error(
        "SCHEMA_INVALID",
        `'emit' must be an array of event names or declarations, not ${describe(emit)}.`,
        at("emit"),
        `Write "emit": [ "InvoiceSent" ], or "emit": [ { "event": "InvoiceSent" } ].`
      );
      return;
    }
    emit.forEach((entry, index) => {
      if (typeof entry === "string" || isPlainObject(entry)) return;
      this.error(
        "SCHEMA_INVALID",
        `'emit[${index}]' must be an event name or a declaration object, not ${describe(entry)}.`,
        `${at("emit")}/${index}`,
        `Each entry in 'emit' names one event.`
      );
    });
  }

  /**
   * Check a template instance standing where a declaration goes, and say whether it was one.
   *
   * Only the instance's own form is checked here: `use` names a template and `with` holds the
   * arguments. The declaration it becomes does not exist until the compiler has resolved the
   * packages, so its shape is checked then, against this same layer.
   */
  private templateInstance(
    holder: Record<string, unknown>,
    known: readonly string[],
    at: (key: string) => string,
    label: string
  ): boolean {
    if (!Object.prototype.hasOwnProperty.call(holder, "use")) return false;
    this.unknownKeys(holder, [...TEMPLATE_INSTANCE_KEYS, ...known], at, label);
    if (typeof holder.use !== "string" || holder.use.length === 0) {
      this.error(
        "SCHEMA_INVALID",
        `'use' must name a template, not ${describe(holder.use)}.`,
        at("use"),
        'Write "use": "std:approval".'
      );
    }
    if (holder.with !== undefined && !isPlainObject(holder.with)) {
      this.error(
        "SCHEMA_INVALID",
        `'with' must be an object of template arguments, not ${describe(holder.with)}.`,
        at("with"),
        'Write "with": { "parameter": "value" }.'
      );
    }
    return true;
  }

  /**
   * Check an entity's `workflow`: its own keys, the form of its states, and its transitions.
   *
   * `workflow` was the largest thing below an entity that nothing checked. A misspelled
   * `transisions` meant the transition map the author wrote was read by nobody: no state ever
   * changed, the model compiled clean, and there was no error to say so.
   */
  private validateWorkflow(
    workflow: unknown,
    entityAt: (key: string) => string,
    entityName: string
  ): void {
    if (workflow === undefined) return;
    if (!isPlainObject(workflow)) {
      this.error(
        "SCHEMA_INVALID",
        `'workflow' must be an object, not ${describe(workflow)}.`,
        entityAt("workflow"),
        `Write "workflow": { "transitions": { ... } }, not "workflow": ${JSON.stringify(workflow)?.slice(0, 40)}.`
      );
      return;
    }

    const at = (key: string) => `${entityAt("workflow")}/${key}`;
    if (this.templateInstance(workflow, WORKFLOW_KEYS, at, "workflow key")) return;
    this.unknownKeys(workflow, WORKFLOW_KEYS, at, "workflow key");
    this.checkString(workflow, "field", at);
    this.checkString(workflow, "initial", at);
    this.checkStringList(workflow.states, "states", at("states"), "state names");
    this.checkStringList(workflow.terminal, "terminal", at("terminal"), "state names");
    this.checkStringList(workflow.final, "final", at("final"), "state names");
    if (workflow.tasks !== undefined && !isPlainObject(workflow.tasks)) {
      this.error(
        "SCHEMA_INVALID",
        `'tasks' must be an object of task declarations, not ${describe(workflow.tasks)}.`,
        at("tasks"),
        `Write "tasks": { "name": { ... } }.`
      );
    }
    this.checkMap(workflow, "transitions", false, at("transitions"));
    this.validateTransitions(workflow.transitions, (name, key) => `${at("transitions")}/${name}${key ? `/${key}` : ""}`, entityName);
  }

  /** Check each transition's keys and the two it cannot do without. */
  private validateTransitions(
    transitions: unknown,
    at: (name: string, key?: string) => string,
    entityName: string
  ): void {
    if (!isPlainObject(transitions)) return; // already reported by checkMap

    for (const [name, transition] of Object.entries(transitions)) {
      if (!isPlainObject(transition)) continue; // already reported by checkMap
      this.unknownKeys(transition, TRANSITION_KEYS, (key) => at(name, key), "transition key");

      // Both are required, and neither has a sensible default: a transition that says where it
      // comes from but not where it goes has no next state, and the engine reads `to` to move.
      if (transition.from === undefined) {
        this.error(
          "MISSING_TRANSITION_FROM",
          `Transition '${entityName}.${name}' has no 'from'.`,
          at(name),
          `Every transition says which state it leaves, for example "from": "draft".`
        );
      } else if (!isStateOrStateList(transition.from)) {
        this.error(
          "SCHEMA_INVALID",
          `'from' must be a state name or an array of state names, not ${describe(transition.from)}.`,
          at(name, "from"),
          `Write "from": "draft", or "from": [ "draft", "sent" ].`
        );
      }

      if (transition.to === undefined) {
        this.error(
          "MISSING_TRANSITION_TO",
          `Transition '${entityName}.${name}' has no 'to'.`,
          at(name),
          `Every transition says which state it reaches, for example "to": "sent".`
        );
      } else if (typeof transition.to !== "string") {
        this.error(
          "SCHEMA_INVALID",
          `Transition '${entityName}.${name}' has a non-string 'to'.`,
          at(name, "to"),
          `Write "to": "sent", not ${JSON.stringify(transition.to)?.slice(0, 40)}.`
        );
      }

      this.checkRoles(transition.roles, at(name, "roles"));

      // A timed transition: `after` is a duration, and `timer` is a duration or an object
      // naming one. These are honoured by the engine (ADR-0015) and were missing from
      // `WorkflowTransition` for a while, which is how a legal timed transition ended up
      // looking like a typo to this layer. Declaring them is the fix that stops it recurring.
      if (transition.after !== undefined) this.checkString(transition, "after", (key) => at(name, key));
      if (transition.timer !== undefined && typeof transition.timer !== "string" && !isPlainObject(transition.timer)) {
        this.error(
          "SCHEMA_INVALID",
          `'timer' must be a duration or an object, not ${describe(transition.timer)}.`,
          at(name, "timer"),
          `Write "timer": "PT1H", or "timer": { "after": "PT1H" } / { "at": "sendAt" }.`
        );
      }

      // `when` is an expression, so it is either the string form or a parsed expression object.
      // What it *means* is the semantic layer's business; this only knows the two legal forms.
      if (transition.when !== undefined && typeof transition.when !== "string" && !isPlainObject(transition.when)) {
        this.error(
          "SCHEMA_INVALID",
          `'when' must be an expression, not ${describe(transition.when)}.`,
          at(name, "when"),
          `Write "when": "total > 0", or a parsed expression object.`
        );
      }

      this.checkEmitList(transition, (key) => at(name, key));

      if (transition.then !== undefined && !Array.isArray(transition.then)) {
        this.error(
          "SCHEMA_INVALID",
          `'then' must be an array of statements, not ${describe(transition.then)}.`,
          at(name, "then"),
          `Write "then": [ ... ], or omit it.`
        );
      }
    }
  }
}

/** Whether a transition's `from` is written in one of the two forms the language accepts. */
function isStateOrStateList(value: unknown): boolean {
  if (typeof value === "string") return true;
  return Array.isArray(value) && value.every((entry) => typeof entry === "string");
}

function describe(value: unknown): string {
  if (value === null) return "null";
  if (Array.isArray(value)) return "an array";
  return typeof value === "object" ? "an object" : `a ${typeof value}`;
}

/**
 * Check that a document has the shape of a Kerangka model.
 *
 * Returns diagnostics, empty when the document is structurally sound. Semantic problems —
 * a type that does not resolve, an entity that is not declared — are not this layer's
 * business and are left to the validator that already does them.
 */
export function validateModelStructure(doc: unknown): Diagnostic[] {
  return new StructuralValidator().validate(doc);
}

/** The same check for a context of a workspace, with pointers that start at the context. */
export function validateContextStructure(context: unknown): Diagnostic[] {
  return new StructuralValidator().validateContext(context);
}

/** The same check for the `traits` of a package manifest. */
export function validateTraitStructure(traits: unknown): Diagnostic[] {
  return new StructuralValidator().validateTraitMap(traits);
}

/**
 * The model document as a JSON Schema 2020-12 document.
 *
 * Published for editors and for anything that already has a validator, and kept in step with
 * `validateModelStructure` by a test that runs both over the same corpus. It is not what
 * executes: the compiler runs the checks above, because it cannot assume a validator is
 * installed and it needs messages a user can act on.
 */
export function modelSchema(): Record<string, unknown> {
  const mapOfObjects = { type: "object", additionalProperties: { type: "object" } } as const;
  const grant = {
    description: "The role names, a map from a role to true, false or a condition on the record, or everyone.",
    oneOf: [
      { const: EVERYONE },
      { type: "array", items: { type: "string" } },
      { type: "object", additionalProperties: { type: ["boolean", "string"] } }
    ]
  } as const;
  const permissions = {
    type: "object",
    description: "Who may do what with a record. Everyone may do what is not here, or nobody if 'access' is closed.",
    properties: Object.fromEntries(PERMISSION_OPERATIONS.map((operation) => [operation, grant])),
    additionalProperties: false
  } as const;
  const fieldPermissions = {
    type: "object",
    description: "Who may read the field and set it, of those who may do so with the record. What is not here is up to the entity.",
    properties: Object.fromEntries(FIELD_PERMISSION_OPERATIONS.map((operation) => [operation, grant])),
    additionalProperties: false
  } as const;

  return {
    $schema: "https://json-schema.org/draft/2020-12/schema",
    $id: MODEL_SCHEMA_URI,
    title: "Kerangka model",
    description:
      "A Kerangka model document. Structural only: this says whether the document has the " +
      "shape of a model, not whether its names resolve. The compiler checks the rest.",
    type: "object",
    required: ["kerangka", "app"],
    properties: {
      $schema: { type: "string", format: "uri" },
      kerangka: { type: "string", description: "The model language version." },
      app: { type: "string", description: "The application's name." },
      meta: {
        type: "object",
        properties: {
          title: { type: "string" },
          description: { type: "string" },
          version: { type: "string" },
          timezone: { type: "string" }
        },
        additionalProperties: true
      },
      roles: {
        description: "The role names, or a map from a role to what it is and which roles it includes.",
        oneOf: [
          { type: "array", items: { type: "string" } },
          {
            type: "object",
            additionalProperties: {
              type: "object",
              properties: { description: { type: "string" }, includes: { type: "array", items: { type: "string" } } },
              additionalProperties: false
            }
          }
        ]
      },
      access: {
        enum: ["open", "closed"],
        description: "Who may do what the model says nothing about: everyone (open, the default) or nobody (closed)."
      },
      multitenancy: {
        type: "object",
        required: ["strategy"],
        properties: {
          strategy: { enum: ["discriminator", "schema", "database"] },
          field: { type: "string" },
          header: { type: "string" },
          claim: { type: "string" }
        },
        additionalProperties: false
      },
      contexts: { type: "array", items: { type: "string" } },
      // A scalar type may be written as a shorthand.
      types: { type: "object", additionalProperties: { anyOf: [{ type: "string" }, { type: "object" }] } },
      packages: { type: "object", additionalProperties: { type: "string" } },
      traits: {
        type: "object",
        additionalProperties: {
          type: "object",
          properties: {
            trait: { type: "string" },
            description: { type: "string" },
            fields: { type: "object" },
            defaults: { type: "object" },
            rules: { type: "array" },
            invariants: { type: "array" },
            permissions,
            readFilter: { type: "string" }
          },
          additionalProperties: true
        }
      },
      entities: {
        type: "object",
        additionalProperties: {
          type: "object",
          properties: {
            fields: {
              type: "object",
              additionalProperties: {
                type: "object",
                required: ["type"],
                properties: {
                  type: { type: "string" },
                  required: { type: "boolean" },
                  default: {},
                  unique: { type: "boolean" },
                  indexed: { type: "boolean" },
                  label: { type: "string" },
                  description: { type: "string" },
                  computed: { type: "boolean" },
                  ref: { type: "string" },
                  items: { type: "object" },
                  enum: { type: "array" },
                  permissions: fieldPermissions
                },
                additionalProperties: true
              }
            },
            indexes: {
              type: "array",
              items: {
                oneOf: [
                  { type: "string", pattern: ORDER_BY.source },
                  { type: "array", minItems: 1, items: { type: "string", pattern: ORDER_BY.source } }
                ]
              }
            },
            rules: { type: "array" },
            invariants: { type: "array" },
            workflow: { type: "object" },
            permissions,
            traits: { type: "array", items: { type: ["string", "object"] } },
            exclude: { type: "array", items: { type: "string" } },
            extends: { type: "string" }
          },
          additionalProperties: true
        }
      },
      queries: mapOfObjects,
      events: mapOfObjects,
      policies: mapOfObjects,
      decisions: mapOfObjects,
      schedules: mapOfObjects,
      extensions: mapOfObjects,
      views: {
        type: "object",
        additionalProperties: {
          type: "object",
          properties: { sectionTitles: { type: "array", items: { type: "string", minLength: 1 }, uniqueItems: true } }
        }
      },
      navigation: {
        type: "array",
        items: {
          oneOf: [
            { type: "string" },
            {
              type: "object",
              required: ["view"],
              properties: {
                view: { type: "string", minLength: 1 },
                roles: { type: "array", minItems: 1, items: { type: "string" } }
              },
              additionalProperties: false
            }
          ]
        }
      },
      examples: { type: "array" },
      lint: { type: "object", additionalProperties: true },
      defs: {
        type: "object",
        additionalProperties: {
          oneOf: [
            { type: "string" },
            {
              type: "object",
              required: ["expr"],
              properties: {
                params: { type: "array", items: { type: "string" } },
                expr: { type: "string" },
                description: { type: "string" }
              },
              additionalProperties: false
            }
          ]
        }
      }
    },
    // Deliberately not `additionalProperties: false`. An editor flagging an unrecognised key
    // is useful, but a *validator* that rejects one is wrong the moment the language gains
    // one, and the language gains them faster than schemas get updated. The compiler reports
    // unknown keys as a diagnostic, which is where a human reads them.
    additionalProperties: true
  };
}
