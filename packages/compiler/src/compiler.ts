/**
 * Kerangka Compiler Pipeline
 * Specification Version: 0.1
 * Status: Draft
 * License: Apache-2.0
 */

import { compileExpression, ExprNode } from "@kerangka/k1";
import { AccessRules, withKnownActor } from "./access.js";
import { offsetToPosition, pointer, SourceLocator, suggestion } from "./diagnostics.js";
import { declaredDefs, nameDefs, resolveDefs } from "./defs.js";
import { computeOrder } from "./computed.js";
import { validateModelStructure, validateTraitStructure } from "./meta-schema.js";
import { currentDirectory, hasFilesystem, path } from "./node-runtime.js";
import { KerangkaLockfile, LOCKFILE_NAME, PackageResolver, readLockfile, verifyLockfile } from "./packages/index.js";
import { parseModelText } from "./parse-document.js";
import { normalizeField } from "./shorthand.js";
import { mergeDecisions, nameTableOwners } from "./packages/tables.js";
import { expandDocumentTemplates } from "./templates.js";
import { ValueTypes } from "./value-types.js";
import { conditionProblem, lowerReadFilter } from "./read-filter.js";
import {
  CompilerDiagnostic,
  CompilerError,
  CompilerOptions,
  EntityDefinition,
  FieldDefinition,
  InvariantDefinition,
  KIRDocument,
  RawKerangkaDocument,
  RuleDefinition,
  WorkflowDefinition,
  QueryDefinition,
  QueryOrderBy,
} from "./types.js";
import { EntityOrigins, ModelValidator } from "./validate.js";
import { WorkspaceLoader, WorkspaceLoadResult } from "./workspace.js";

const CONDITION_HINT =
  "Compare fields of the record with literals, attributes of the actor or now(), such as \"status == 'active'\".";
const EXPRESSION_HINT = "Expression syntax is in spec/k1.ebnf; string literals use single quotes.";

export const COMPILER_VERSION = "0.1.0";

export class Compiler {
  private readonly options: CompilerOptions;
  private readonly diagnostics: CompilerDiagnostic[] = [];

  constructor(options: CompilerOptions = {}) {
    this.options = options;
  }

  static compile(input: string | RawKerangkaDocument, options?: CompilerOptions): KIRDocument {
    const compiler = new Compiler(options);
    return compiler.compileDocument(input);
  }

  compileDocument(input: string | RawKerangkaDocument): KIRDocument {
    this.diagnostics.length = 0;

    const text = typeof input === "string" ? input : undefined;
    let doc: RawKerangkaDocument;
    if (text !== undefined) {
      try {
        doc = parseModelText(text) as RawKerangkaDocument;
      } catch (err) {
        const diagnostic: CompilerDiagnostic = {
          severity: "error",
          code: "PARSE_ERROR",
          message: (err as Error).message,
          path: "",
          hint: "The document must be valid JSON or YAML.",
          ...parseErrorPosition(text, err),
        };
        throw new CompilerError(`Failed to parse document syntax: ${diagnostic.message}`, [diagnostic]);
      }
    } else {
      doc = input as RawKerangkaDocument;
    }

    if (!doc || typeof doc !== "object" || Array.isArray(doc)) {
      throw new CompilerError("Document root must be an object", [
        {
          severity: "error",
          code: "SCHEMA_INVALID",
          message: "Document root must be an object",
          path: "",
          hint: 'Start the document with { "kerangka": "0.1", "app": "<name>", ... }.',
          ...(text !== undefined ? { line: 1, column: 1 } : {}),
        },
      ]);
    }

    if (!doc.app) {
      this.addError("MISSING_APP_NAME", "Document root must declare an 'app' identifier", "/app",
        'Add "app": "<name>" at the document root.');
    }

    // L0: does this document have the shape of a model at all. Checked before anything else
    // touches it, because a malformed document does not fail — it is silently half-read. A
    // typo'd `fields` key used to drop every field on the entity and compile clean, and a
    // field with no `type` reached the semantic layer and threw a raw `TypeError`.
    const structural = validateModelStructure(doc);
    if (structural.length > 0) {
      for (const diag of structural) {
        this.addError(diag.code, diag.message, diag.path, diag.hint);
      }
      this.attachPositions(text);
      throw new CompilerError(
        `Document is not a valid Kerangka model (${structural.length} structural error(s))`,
        [...this.diagnostics]
      );
    }

    // 0. Load multi-context workspace if declared
    let contexts: WorkspaceLoadResult["contexts"] = {};
    if (doc.contexts && Array.isArray(doc.contexts)) {
      const loader = new WorkspaceLoader(doc, this.options.sourcePath);
      const wsResult = loader.load();
      contexts = wsResult.contexts;
      for (const diag of wsResult.diagnostics) {
        this.addError(diag.code, diag.message, diag.path, diag.hint);
      }
      if (wsResult.malformed) {
        this.attachPositions(text);
        throw new CompilerError(
          `A context is not a valid part of a Kerangka model (${this.diagnostics.length} error(s))`,
          [...this.diagnostics]
        );
      }
      doc.entities = wsResult.flattenedEntities;
      doc.events = wsResult.flattenedEvents;
      doc.policies = wsResult.flattenedPolicies;
      doc.decisions = wsResult.flattenedDecisions;
      if (Object.keys(wsResult.flattenedSchedules).length > 0) doc.schedules = wsResult.flattenedSchedules;
      doc.traits = wsResult.flattenedTraits;
      if (Object.keys(wsResult.flattenedQueries).length > 0) {
        doc.queries = { ...(doc.queries ?? {}), ...wsResult.flattenedQueries } as RawKerangkaDocument["queries"];
      }
    }

    // 0b. Resolve packages (@kerangka/std and any declared in doc.packages)
    const basePath =
      this.options.sourcePath && hasFilesystem()
        ? path.dirname(path.resolve(this.options.sourcePath))
        : (currentDirectory() ?? "");
    const pkgResolver = new PackageResolver(doc, basePath);
    const pkgResolution = pkgResolver.resolve();
    for (const diag of pkgResolution.diagnostics) {
      this.addError(diag.code, diag.message, diag.path, diag.hint);
    }

    // The traits of a package are held to the same layer as those of the document. The packages
    // that ship with the compiler are checked by its tests.
    const beforeTraits = this.diagnostics.length;
    for (const [pkgName, pkg] of Object.entries(pkgResolution.packages)) {
      if (pkg.source.startsWith("builtin:")) continue;
      for (const diag of validateTraitStructure(pkg.traits)) {
        this.addError(diag.code, `${diag.message} (in package '${pkgName}', at '${diag.path}')`, pointer("packages", pkgName), diag.hint);
      }
    }
    if (this.diagnostics.length > beforeTraits) {
      this.attachPositions(text);
      throw new CompilerError("A package declares a malformed trait", [...this.diagnostics]);
    }

    // Verify kerangka.lock if present or requested
    let lockfile: KerangkaLockfile | undefined;
    let unreadable = false;
    const disk = !this.options.hermetic && hasFilesystem();
    if (disk) {
      const lockfilePath = path.join(basePath, LOCKFILE_NAME);
      try {
        lockfile = readLockfile(lockfilePath);
      } catch (error) {
        unreadable = true;
        this.addError(
          "LOCKFILE_INVALID",
          `'${LOCKFILE_NAME}' cannot be read: ${(error as Error).message}`,
          "",
          "Restore it, or write it again with 'kerangka pkg lock'."
        );
      }
    }
    if (lockfile !== undefined) {
      const lockVerification = verifyLockfile(lockfile, pkgResolution);
      for (const diag of lockVerification.diagnostics) {
        this.addError(diag.code, diag.message, diag.path, diag.hint);
      }
    } else if (this.options.checkLockfile && !unreadable && disk) {
      this.addError(
        "LOCKFILE_MISSING",
        `Missing '${LOCKFILE_NAME}' lockfile in '${basePath}'`,
        "",
        "Run 'kerangka pkg lock' to generate kerangka.lock."
      );
    }

    // The tables of packages stand beside those of the model, before anything reads them.
    const tables = mergeDecisions(doc.decisions, pkgResolution.packages);
    for (const diag of tables.diagnostics) {
      this.addError(diag.code, diag.message, diag.path, diag.hint);
    }
    if (tables.decisions) doc = { ...doc, decisions: tables.decisions };

    // 0c. Replace every template instance with its expansion (PLAN.md §7.5, ADR-0043), before
    // anything reads the entities or views, so every later stage sees an ordinary model and the
    // IR never holds a template (ADR-0011).
    const expansion = expandDocumentTemplates(doc, pkgResolution.templates, pkgResolution.ambiguousTemplates);
    if (expansion.instances.length > 0 || expansion.diagnostics.length > 0) {
      const before = this.diagnostics.length;
      doc = expansion.document;
      for (const diag of expansion.diagnostics) {
        this.addError(diag.code, diag.message, diag.path, diag.hint);
      }
      // An expansion is held to the same structural layer as a declaration written by hand: a
      // typo'd key in a package's template, or an argument of the wrong form, is reported and
      // pointed at the instance it came from. Only diagnostics inside an instance are taken;
      // the rest of the document already passed this layer above.
      for (const diag of validateModelStructure(doc)) {
        const instance = expansion.instances.find(
          (i) => diag.path === i.path || (diag.path ?? "").startsWith(`${i.path}/`)
        );
        if (!instance) continue;
        this.addError(
          diag.code,
          `${diag.message} (in the expansion of template '${instance.template}')`,
          diag.path,
          diag.hint
        );
      }
      if (this.diagnostics.length > before) {
        this.attachPositions(text);
        throw new CompilerError(
          `Template expansion failed with ${this.diagnostics.length - before} error(s)`,
          [...this.diagnostics]
        );
      }
    }

    // Merge traits: package traits + workspace traits + document traits
    let allTraits: Record<string, any> = {
      ...pkgResolution.traits,
      ...((doc.traits as Record<string, any>) ?? {}),
    };

    // 0d. Write every use of a def out, so that no later stage or engine knows of defs (ADR-0067).
    const resolution = resolveDefs(doc, { traits: allTraits, types: pkgResolution.types }, declaredDefs(doc, contexts, pkgResolution.packages));
    if (resolution.diagnostics.length > 0) {
      for (const diag of resolution.diagnostics) {
        this.addError(diag.code, diag.message, diag.path, diag.hint);
      }
      nameTableOwners(this.diagnostics, tables.owners);
      this.attachPositions(text);
      throw new CompilerError(`Resolving defs failed with ${resolution.diagnostics.length} error(s)`, [...this.diagnostics]);
    }
    doc = resolution.document;
    allTraits = resolution.traits as Record<string, any>;

    // Named types, of packages and of the document (ADR-0066).
    const types = new ValueTypes(
      (doc.types as Record<string, unknown>) ?? {},
      resolution.types,
      Object.keys(doc.entities ?? {}),
      (diagnostic) => this.addError(diagnostic.code, diagnostic.message, diagnostic.path, diagnostic.hint)
    );

    // Process Entities
    const compiledEntities: KIRDocument["entities"] = {};
    const inlinedEntities: Record<string, EntityDefinition> = {};
    const origins: Record<string, EntityOrigins> = {};
    const rawEntities = doc.entities ?? {};

    // 1. Inlining traits
    for (const [entityName, rawEntity] of Object.entries(rawEntities)) {
      const inlined = this.inlineTraits(entityName, rawEntity, allTraits);
      const entity = types.expandEntity(entityName, inlined.entity, inlined.origins.fields);
      inlinedEntities[entityName] = entity;
      origins[entityName] = inlined.origins;
      compiledEntities[entityName] = this.compileEntity(entityName, entity, inlined.origins);
    }

    const policies = this.compilePolicies(doc.policies);

    const queries: Record<string, QueryDefinition> = {};
    for (const [queryName, query] of Object.entries(doc.queries ?? {})) {
      const { from, entity } = query as QueryDefinition;
      const fields = compiledEntities[from ?? entity ?? ""]?.fields;
      queries[queryName] = this.normalizeQuery(query as QueryDefinition, pointer("queries", queryName), fields);
    }

    const events = doc.events && types.expandEvents(doc.events as Record<string, unknown>);

    // 2. Resolve every name: types, references, fields, functions, states
    new ModelValidator(
      {
        entities: compiledEntities,
        rawEntities: inlinedEntities,
        origins,
        valueTypes: types.names(),
        objectTypes: types.objects,
        decisions: doc.decisions ?? {},
        policies: policies ?? {},
        queries,
        schedules: doc.schedules ?? {},
        timezone: doc.meta?.timezone ?? "UTC",
        multitenant: doc.multitenancy !== undefined,
        tenantField: doc.multitenancy && (doc.multitenancy.field ?? "tenantId"),
      },
      (diagnostic) => this.addError(diagnostic.code, diagnostic.message, diagnostic.path, diagnostic.hint)
    ).validate();

    if (this.hasErrors()) {
      nameDefs(this.diagnostics, resolution.uses);
      nameTableOwners(this.diagnostics, tables.owners);
      this.attachPositions(text);
      throw new CompilerError(
        `Compilation failed with ${this.diagnostics.length} diagnostic error(s)`,
        [...this.diagnostics]
      );
    }

    // Write out who may do what, so that no engine knows of roles that include others (ADR-0069).
    const access = new AccessRules(doc.roles, doc.access === "closed");

    // Assemble canonical KIR
    const nowIso = new Date().toISOString();
    const kir: KIRDocument = {
      $schema: "https://kerangka.dev/spec/kir.schema.json",
      kir: "0.1",
      app: doc.app,
      meta: {
        title: doc.meta?.title ?? doc.app,
        description: doc.meta?.description,
        version: doc.meta?.version ?? "0.1.0",
        timezone: doc.meta?.timezone ?? "UTC",
        compiledAt: nowIso,
        compilerVersion: COMPILER_VERSION,
      },
      ...access.header(),
      ...(doc.multitenancy ? { multitenancy: doc.multitenancy } : {}),
      ...(doc.packages ? { packages: doc.packages } : {}),
      ...(Object.keys(types.objects).length > 0 ? { types: types.objects } : {}),
      entities: Object.fromEntries(Object.entries(compiledEntities).map(([name, entity]) => [name, access.entity(entity)])),
      ...(Object.keys(queries).length > 0 ? { queries } : {}),
      ...(events ? { events: events as KIRDocument["events"] } : {}),
      ...(policies ? { policies } : {}),
      ...(doc.decisions ? { decisions: doc.decisions } : {}),
      ...(doc.schedules ? { schedules: doc.schedules } : {}),
      ...(doc.extensions ? { extensions: doc.extensions } : {}),
      ...(doc.views ? { views: doc.views } : {}),
      ...(doc.navigation ? { navigation: access.navigation(doc.navigation) } : {}),
      ...(doc.examples ? { examples: doc.examples } : {}),
    };

    return kir;
  }

  /** The policies, with the condition of each parsed. */
  private compilePolicies(policies: Record<string, unknown> | undefined): Record<string, unknown> | undefined {
    if (!policies) return undefined;
    const compiled = Object.entries(policies).map(([name, policy]) => {
      const when = (policy as { when?: unknown } | null)?.when;
      if (typeof when !== "string") return [name, policy];
      const parsed = this.compileCheck(when, pointer("policies", name, "when"), `policy '${name}'`);
      return [name, { ...(policy as object), when: parsed }];
    });
    return Object.fromEntries(compiled) as Record<string, unknown>;
  }

  private normalizeQuery(query: QueryDefinition, at: string, fields?: object): QueryDefinition {
    // A `where` written as text is lowered to the tuple form every store evaluates, the same
    // lowering a readFilter gets. Left as a string, the REST evaluator saw no array, skipped
    // the predicate, and answered the query with every row: a filter that failed open.
    const where = query.where as unknown;
    let lowered: unknown = where;
    let problem: string | undefined;
    if (typeof where === "string") {
      try {
        lowered = lowerReadFilter(where, fields);
      } catch (err) {
        problem = (err as Error).message;
      }
    } else if (where !== undefined && where !== null) {
      problem = Array.isArray(where) ? conditionProblem(where) : "it is not a condition";
    }
    if (problem) {
      this.addError(
        "QUERY_WHERE_INVALID",
        `Query 'where' cannot be evaluated by a store: ${problem}`,
        `${at}/where`,
        CONDITION_HINT
      );
    }
    let orderBy: QueryOrderBy[] | undefined;
    if (Array.isArray(query.orderBy)) {
      orderBy = query.orderBy.map((entry) => (typeof entry === "string" ? parseOrderBy(entry) : entry));
    }
    return {
      ...query,
      ...(lowered !== where ? { where: lowered as QueryDefinition["where"] } : {}),
      ...(orderBy ? { orderBy } : {}),
    };
  }

  /** The predicate of a `readFilter`. One that is refused keeps nothing, and fails the compilation. */
  private lowerFilter(source: string, at: string, fields: object | undefined): unknown {
    try {
      return lowerReadFilter(source, fields);
    } catch (err) {
      this.addError("READ_FILTER_INVALID", (err as Error).message, at, CONDITION_HINT);
      return false;
    }
  }

  private inlineTraits(
    entityName: string,
    entity: EntityDefinition,
    traits: Record<string, any>
  ): { entity: EntityDefinition; origins: EntityOrigins } {
    const origins: EntityOrigins = {
      fields: Object.fromEntries(
        Object.keys(entity.fields ?? {}).map((f) => [f, pointer("entities", entityName, "fields", f)])
      ),
      rules: (entity.rules ?? []).map((_, i) => pointer("entities", entityName, "rules", i)),
      invariants: (entity.invariants ?? []).map((_, i) => pointer("entities", entityName, "invariants", i)),
      permissions: {},
    };

    // `uses` is the other name of `traits`; an entity that writes both means both.
    const rawUses = (["traits", "uses"] as const).flatMap((key) =>
      (entity[key] ?? []).map((use, i) => ({ use, at: pointer("entities", entityName, key, i) }))
    );
    if (rawUses.length === 0 && !entity.exclude?.length) {
      // The entity's own readFilter is lowered here too, not only on the trait path below: an
      // entity that uses no trait used to return early with the filter still a string, and the
      // engine then dropped it. That is the common case, so it was the leaking one.
      if (typeof entity.readFilter !== "string") return { entity, origins };
      return {
        // `EntityDefinition` types `readFilter` as a string because that is the author's source
        // shape; the IR takes a predicate. `KIRDocument`'s own entity type is stricter than what
        // this merge actually produces in several places (`rules[].check`, `invariants[].assert`),
        // and narrowing that gap is a separate piece of work. So the lowered predicate leaves here
        // as the one cast on this path, rather than widening an IR type nobody has audited.
        entity: {
          ...entity,
          readFilter: this.lowerFilter(entity.readFilter, pointer("entities", entityName, "readFilter"), entity.fields),
        } as EntityDefinition,
        origins,
      };
    }

    const mergedFields: Record<string, any> = { ...entity.fields };
    const mergedRules = [...(entity.rules ?? [])];
    const mergedInvariants = [...(entity.invariants ?? [])];
    const traitFilters: unknown[] = [];

    const mergedPermissions: Record<string, unknown> = { ...entity.permissions };

    // What the entity leaves out: of every trait, and of one. An entry that names no member of a
    // trait would leave the author thinking that something is gone which is not.
    const globalExclude = new Set(entity.exclude ?? []);
    const offered = new Set<string>();
    let resolved = true;

    rawUses.forEach(({ use, at }) => {
      const traitName = typeof use === "string" ? use : (use.trait ?? use.name ?? "");
      const itemExclude = new Set(typeof use === "string" ? [] : (use.exclude ?? []));

      // Lookup trait: direct name, or with "std:" prefix, or without "std:" prefix
      let trait = traits[traitName];
      if (!trait && !traitName.includes(":")) {
        trait = traits[`std:${traitName}`];
      }
      if (!trait && traitName.startsWith("std:")) {
        trait = traits[traitName.slice(4)];
      }

      if (!trait) {
        resolved = false;
        this.addError(
          "UNKNOWN_TRAIT",
          `Entity '${entityName}' uses unknown trait '${traitName}'`,
          at,
          suggestion(traitName, Object.keys(traits), "traits")
        );
        return;
      }

      const members = [
        ...Object.keys(trait.fields ?? {}),
        ...Object.keys(trait.permissions ?? {}).map((operation) => `permissions.${operation}`),
      ];
      members.forEach((member) => offered.add(member));
      [...itemExclude].forEach((member, j) => {
        if (!members.includes(member)) this.unknownExclusion(member, `Trait '${traitName}' has`, members, `${at}/exclude/${j}`);
      });

      const isExcluded = (member: string) => globalExclude.has(member) || itemExclude.has(member);

      // Trait fields
      for (const [fieldName, fieldDef] of Object.entries(trait.fields ?? {})) {
        if (isExcluded(fieldName)) {
          continue;
        }

        // Collision check
        if (fieldName in (entity.fields ?? {})) {
          this.addError(
            "TRAIT_FIELD_COLLISION",
            `Field '${fieldName}' already defined on entity '${entityName}'; trait '${traitName}' cannot override it silently. Exclude the trait member explicitly or rename the field.`,
            pointer("entities", entityName, "fields", fieldName),
            `Add '${fieldName}' to 'exclude' or rename the field.`
          );
          continue;
        }

        if (fieldName in mergedFields && !(fieldName in (entity.fields ?? {}))) {
          this.addError(
            "TRAIT_FIELD_COLLISION",
            `Field '${fieldName}' on entity '${entityName}' defined by multiple traits. Exclude it explicitly.`,
            at,
            `Add '${fieldName}' to 'exclude' in trait declaration.`
          );
          continue;
        }

        origins.fields[fieldName] = pointer("traits", traitName, "fields", fieldName);

        // A shorthand is read in full first, so that its own default comes before that of the trait.
        const fObj = normalizeField(fieldDef as string | FieldDefinition);
        if (trait.defaults && trait.defaults[fieldName] !== undefined && fObj.default === undefined) {
          fObj.default = trait.defaults[fieldName];
        }
        mergedFields[fieldName] = fObj;
      }

      // Trait rules
      (trait.rules ?? []).forEach((rule: any, j: number) => {
        let ruleDef: RuleDefinition;
        if (typeof rule === "string") {
          ruleDef = {
            id: `${traitName}_rule_${j + 1}`,
            message: `Rule from trait ${traitName}`,
            check: rule,
          };
        } else {
          ruleDef = rule as RuleDefinition;
        }
        if (ruleDef.field && isExcluded(ruleDef.field)) {
          return;
        }
        mergedRules.push(ruleDef);
        origins.rules.push(pointer("traits", traitName, "rules", j));
      });

      // Trait invariants
      (trait.invariants ?? []).forEach((inv: any, j: number) => {
        let invDef: InvariantDefinition;
        if (typeof inv === "string") {
          invDef = {
            id: `${traitName}_inv_${j + 1}`,
            message: `Invariant from trait ${traitName}`,
            assert: inv,
          };
        } else {
          invDef = inv as InvariantDefinition;
        }
        mergedInvariants.push(invDef);
        origins.invariants.push(pointer("traits", traitName, "invariants", j));
      });

      // Trait permissions. One operation has one owner, as one field has: who may do it would
      // otherwise depend on the order of the traits.
      for (const [operation, grant] of Object.entries(trait.permissions ?? {})) {
        if (isExcluded(`permissions.${operation}`)) continue;
        if (Object.hasOwn(mergedPermissions, operation)) {
          const own = Object.hasOwn(entity.permissions ?? {}, operation);
          this.addError(
            "TRAIT_PERMISSION_COLLISION",
            `Trait '${traitName}' says who may '${operation}' '${entityName}', and ${own ? "the entity" : "another trait"} already does.`,
            own ? pointer("entities", entityName, "permissions", operation) : at,
            `Add 'permissions.${operation}' to 'exclude' to leave out the one of the trait.`
          );
          continue;
        }
        mergedPermissions[operation] = grant;
        origins.permissions[operation] = pointer("traits", traitName, "permissions", operation);
      }

      // Trait readFilter. Merged as predicates, not as text: the old `(${a}) && (${b})` produced a
      // longer string, which the engine then dropped whole, so combining two filters used to
      // discard both. ANDing the tuples also means a trait filter can no longer be defeated by a
      // parenthesis mismatch in the author's source.
      if (trait.readFilter && typeof trait.readFilter === "string") {
        traitFilters.push(this.lowerFilter(trait.readFilter, pointer("traits", traitName, "readFilter"), mergedFields));
      }
    });
    // After the traits, since it may read a field of one.
    const ownFilter =
      typeof entity.readFilter === "string"
        ? [this.lowerFilter(entity.readFilter, pointer("entities", entityName, "readFilter"), mergedFields)]
        : [];
    const mergedReadFilter = [...ownFilter, ...traitFilters].reduce<unknown>(
      (merged, filter) => (merged === undefined ? filter : ["and", merged, filter]),
      undefined
    );

    (entity.exclude ?? []).forEach((member, i) => {
      if (resolved && !offered.has(member)) {
        this.unknownExclusion(member, `The traits of '${entityName}' have`, [...offered], pointer("entities", entityName, "exclude", i));
      }
    });

    return {
      entity: {
        ...entity,
        fields: mergedFields,
        rules: mergedRules,
        invariants: mergedInvariants,
        ...(Object.keys(mergedPermissions).length > 0 ? { permissions: mergedPermissions } : {}),
        // Same single cast as the no-traits path above, and for the same reason.
        ...(mergedReadFilter === undefined ? {} : { readFilter: mergedReadFilter }),
      } as EntityDefinition,
      origins,
    };
  }

  private unknownExclusion(member: string, owner: string, members: string[], at: string): void {
    this.addError(
      "TRAIT_EXCLUDE_UNKNOWN",
      `${owner} no '${member}' to exclude.`,
      at,
      `${suggestion(member, members, "members")} A permission is written 'permissions.<operation>'.`
    );
  }

  private compileEntity(
    entityName: string,
    entity: EntityDefinition,
    origins: EntityOrigins
  ): KIRDocument["entities"][string] {
    const embedded = Boolean(entity.embedded);

    // Normalize and compile fields
    const compiledFields: Record<string, FieldDefinition> = {};
    let uniqueCandidate: string | undefined = undefined;

    for (const [fieldName, fieldDef] of Object.entries(entity.fields ?? {})) {
      const normalized = normalizeField(fieldDef);
      // A key is never empty, so only a required unique field can stand in for a missing `id`.
      if (normalized.unique && normalized.required && !uniqueCandidate) {
        uniqueCandidate = fieldName;
      }

      if (normalized.compute && typeof normalized.compute === "string") {
        try {
          normalized.compute = compileExpression(normalized.compute);
        } catch (err) {
          this.addError(
            "EXPRESSION_ERROR",
            `Invalid compute expression in ${entityName}.${fieldName}: ${(err as Error).message}`,
            `${origins.fields[fieldName] ?? pointer("entities", entityName, "fields", fieldName)}/compute`,
            EXPRESSION_HINT
          );
        }
      }

      compiledFields[fieldName] = normalized;
    }

    const { order, cycle } = computeOrder(compiledFields);
    if (cycle) {
      const [first = ""] = cycle;
      this.addError(
        "COMPUTED_CYCLE",
        `The computed field '${first}' of ${entityName} reads itself: ${cycle.join(" -> ")}.`,
        `${origins.fields[first] ?? pointer("entities", entityName, "fields", first)}/compute`,
        "A computed field may read another one, as long as that one does not read it in turn."
      );
    }

    const key = entity.key ?? (compiledFields.id ? "id" : (uniqueCandidate ?? "id"));

    // Compile rules
    const compiledRules = (entity.rules ?? []).map((rule, i) => {
      const rulePointer = origins.rules[i] ?? pointer("entities", entityName, "rules", i);
      const checkAst = this.compileCheck(
        rule.check,
        `${rulePointer}/check`,
        `rule '${rule.id}' of ${entityName}`
      );

      // §5.12: a versioned rule keeps every period, or the history of a record is
      // silently rewritten by the first rate change.
      if (rule.versions !== undefined && !Array.isArray(rule.versions)) {
        this.addError(
          "EFFECTIVE_VERSIONS_MALFORMED",
          `Rule '${rule.id}' of ${entityName} declares 'versions', which is not a list of periods.`,
          `${rulePointer}/versions`,
          "Each version is an object with validFrom and optional validTo."
        );
      } else if (Array.isArray(rule.versions) && rule.versions.length === 0) {
        this.addError(
          "EFFECTIVE_VERSIONS_EMPTY",
          `Rule '${rule.id}' of ${entityName} declares 'versions' but lists no period, so nothing ever applies.`,
          `${rulePointer}/versions`,
          "Add a version, or drop 'versions' and declare the check directly."
        );
      }
      const versions = Array.isArray(rule.versions)
        ? rule.versions.map((version, j) => ({
          validFrom: version.validFrom,
          validTo: version.validTo,
          check: this.compileCheck(
            version?.check,
            `${rulePointer}/versions/${j}/check`,
            `rule '${rule.id}' of ${entityName}`
          ),
          message: version?.message,
        }))
        : undefined;

      return {
        id: rule.id,
        field: rule.field,
        message: rule.message,
        check: checkAst,
        ...(rule.effectiveDate ? { effectiveDate: rule.effectiveDate } : {}),
        ...(versions && versions.length > 0 ? { versions } : {}),
      };
    });

    // Compile invariants
    const compiledInvariants = (entity.invariants ?? []).map((inv, i) => {
      let assertAst: ExprNode;
      if (typeof inv.assert === "string") {
        try {
          assertAst = compileExpression(inv.assert);
        } catch (err) {
          this.addError(
            "EXPRESSION_ERROR",
            `Invalid invariant assert expression '${inv.assert}' in ${entityName}: ${(err as Error).message}`,
            `${origins.invariants[i] ?? pointer("entities", entityName, "invariants", i)}/assert`,
            EXPRESSION_HINT
          );
          assertAst = { literal: false };
        }
      } else {
        assertAst = inv.assert;
      }
      return {
        id: inv.id,
        message: inv.message,
        assert: assertAst,
      };
    });

    // Compile workflow
    let compiledWorkflow: KIRDocument["entities"][string]["workflow"] = undefined;
    if (entity.workflow) {
      compiledWorkflow = this.compileWorkflow(entityName, entity.workflow);
    }

    // Compile actions
    let compiledActions: KIRDocument["entities"][string]["actions"] = undefined;
    if (entity.actions) {
      compiledActions = {};
      for (const [actionName, actionDef] of Object.entries(entity.actions)) {
        let whenAst: ExprNode | undefined = undefined;
        if (actionDef.when) {
          if (typeof actionDef.when === "string") {
            try {
              whenAst = withKnownActor(compileExpression(actionDef.when));
            } catch (err) {
              this.addError(
                "EXPRESSION_ERROR",
                `Invalid action 'when' expression in ${entityName}.${actionName}: ${(err as Error).message}`,
                pointer("entities", entityName, "actions", actionName, "when"),
                EXPRESSION_HINT
              );
            }
          } else {
            whenAst = withKnownActor(actionDef.when);
          }
        }

        const inputDefs: Record<string, FieldDefinition> = {};
        if (actionDef.input) {
          for (const [paramName, paramDef] of Object.entries(actionDef.input)) {
            inputDefs[paramName] = normalizeField(paramDef);
          }
        }

        const runAssignments: Record<string, ExprNode | unknown> = {};
        if (actionDef.run && typeof actionDef.run === "object") {
          for (const [targetField, runVal] of Object.entries(actionDef.run)) {
            if (typeof runVal === "string") {
              try {
                runAssignments[targetField] = compileExpression(runVal);
              } catch {
                runAssignments[targetField] = { literal: runVal };
              }
            } else {
              runAssignments[targetField] = runVal;
            }
          }
        }

        // `do` (PLAN.md 5.6) and `then` are the same statement list; cells inside it are
        // resolved at run time by the cell rule, so the statements pass through as written.
        const statements = (actionDef as { do?: unknown }).do ?? actionDef.then;

        compiledActions[actionName] = {
          // `everyone` is written out with the rest of the access rules, once the model is checked.
          ...(actionDef.roles ? { roles: actionDef.roles as string[] } : {}),
          ...(Object.keys(inputDefs).length > 0 ? { input: inputDefs } : {}),
          ...(whenAst ? { when: whenAst } : {}),
          ...(Object.keys(runAssignments).length > 0 ? { run: runAssignments } : {}),
          ...(Array.isArray(statements) ? { then: statements } : {}),
          // `emit` is read off the IR by the engine for the shorthand form. Dropped here, an
          // action answered `ok: true` and emitted nothing at all.
          ...(actionDef.emit ? { emit: actionDef.emit } : {}),
        };
      }
    }

    return {
      key,
      embedded,
      fields: compiledFields,
      ...(order ? { computeOrder: order } : {}),
      ...(entity.indexes?.length
        ? { indexes: entity.indexes.map((index) => ({ fields: [index].flat().map(parseOrderBy) })) }
        : {}),
      ...(compiledRules.length > 0 ? { rules: compiledRules } : {}),
      ...(compiledInvariants.length > 0 ? { invariants: compiledInvariants } : {}),
      ...(entity.readFilter ? { readFilter: entity.readFilter } : {}),
      ...(entity.permissions ? { permissions: entity.permissions } : {}),
      ...(compiledWorkflow ? { workflow: compiledWorkflow } : {}),
      ...(compiledActions ? { actions: compiledActions } : {}),
    };
  }

  private compileWorkflow(
    entityName: string,
    rawWorkflow: WorkflowDefinition
  ): NonNullable<KIRDocument["entities"][string]["workflow"]> {
    const transitions = rawWorkflow.transitions ?? {};
    const stateSet = new Set<string>(rawWorkflow.states ?? []);

    for (const trans of Object.values(transitions)) {
      if (Array.isArray(trans.from)) {
        trans.from.forEach((s) => stateSet.add(s));
      } else if (trans.from) {
        stateSet.add(trans.from);
      }
      if (trans.to) {
        stateSet.add(trans.to);
      }
    }

    const states = Array.from(stateSet);
    const initial = rawWorkflow.initial ?? (states.length > 0 ? states[0] : undefined);

    const compiledTransitions: NonNullable<KIRDocument["entities"][string]["workflow"]>["transitions"] = {};
    for (const [transName, trans] of Object.entries(transitions)) {
      let whenAst: ExprNode | undefined = undefined;
      if (trans.when) {
        if (typeof trans.when === "string") {
          try {
            whenAst = withKnownActor(compileExpression(trans.when));
          } catch (err) {
            this.addError(
              "EXPRESSION_ERROR",
              `Invalid workflow transition 'when' guard in ${entityName}.${transName}: ${(err as Error).message}`,
              pointer("entities", entityName, "workflow", "transitions", transName, "when"),
              EXPRESSION_HINT
            );
          }
        } else {
          whenAst = withKnownActor(trans.when);
        }
      }

      compiledTransitions[transName] = {
        from: trans.from,
        to: trans.to,
        ...(trans.roles ? { roles: trans.roles as string[] } : {}),
        ...(whenAst ? { when: whenAst } : {}),
        ...(trans.then ? { then: trans.then } : {}),
        // `emit`, `after` and `timer` are read off the IR by the engine, and dropping them here
        // meant a timed transition armed nothing and the `emit` shorthand emitted nothing —
        // through the compiler, which is the only way anyone gets an IR. Every engine test
        // builds its IR by hand, so nothing caught it; `test/compiled-model-triggers.test.ts`
        // starts from a document, which is the only shape a user's model ever takes.
        ...(trans.emit ? { emit: trans.emit } : {}),
        ...(trans.after ? { after: trans.after } : {}),
        ...(trans.timer ? { timer: trans.timer } : {}),
      };
    }

    return {
      field: rawWorkflow.field ?? "status",
      states,
      ...(initial ? { initial } : {}),
      ...(rawWorkflow.terminal ? { terminal: rawWorkflow.terminal } : {}),
      transitions: compiledTransitions,
      ...(rawWorkflow.tasks ? { tasks: rawWorkflow.tasks } : {}),
    };
  }

  /**
   * A rule check, written as an expression string or already parsed. An unparsable
   * check is a diagnostic and a false predicate, never a rule that silently passes.
   */
  private compileCheck(
    check: ExprNode | string,
    at: string,
    subject: string
  ): ExprNode {
    if (typeof check !== "string") return check;
    try {
      return compileExpression(check);
    } catch (err) {
      this.addError(
        "EXPRESSION_ERROR",
        `Invalid check expression in ${subject}: ${(err as Error).message}`,
        at,
        EXPRESSION_HINT
      );
      return { literal: false };
    }
  }

  private addError(code: string, message: string, path?: string, hint?: string): void {
    const duplicate = this.diagnostics.some(
      (d) => d.code === code && d.path === path && d.message === message
    );
    if (duplicate) return;
    this.diagnostics.push({
      severity: "error",
      code,
      message,
      ...(path !== undefined ? { path } : {}),
      ...(hint !== undefined ? { hint } : {}),
    });
  }

  private attachPositions(text: string | undefined): void {
    if (text === undefined) return;
    const locator = SourceLocator.fromText(text);
    if (!locator) return;
    for (const diagnostic of this.diagnostics) {
      if (diagnostic.path === undefined || diagnostic.line !== undefined) continue;
      const position = locator.locate(diagnostic.path);
      if (position) Object.assign(diagnostic, position);
    }
  }

  private hasErrors(): boolean {
    return this.diagnostics.some((d) => d.severity === "error");
  }
}

/** Line and column of a JSON or YAML syntax error, when the parser reports one. */
function parseErrorPosition(text: string, err: unknown): { line?: number; column?: number } {
  const linePos = (err as { linePos?: { line: number; col: number }[] }).linePos?.[0];
  if (linePos) return { line: linePos.line, column: linePos.col };
  const offset = /position (\d+)/.exec((err as Error).message ?? "");
  return offset ? offsetToPosition(text, Number(offset[1])) : {};
}

/** Reads "createdAt", "createdAt desc" and the cursor style "-createdAt" (+ = asc). */
function parseOrderBy(entry: string): QueryOrderBy {
  const [, sign, field = "", direction] = /^([-+]?)(\S*)(?:\s+(\S+))?/.exec(entry.trim())!;
  return { field, direction: sign === "-" || (!sign && direction?.toLowerCase() === "desc") ? "desc" : "asc" };
}
