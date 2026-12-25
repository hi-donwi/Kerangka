import { describe, expect, it } from "vitest";
import {
  compile,
  CompilerError,
  generateCode,
  generateGraphQL,
  generateJSONSchema,
  generateOpenAPI,
  verifyDocument,
} from "../src/index.js";

/** Who may read a field and set it, as a model writes it and as an engine reads it (ADR-0076). */
const roles = { clerk: {}, hr: { includes: ["clerk"] }, auditor: {} };
const staff = (fields: object, entity: object = {}, rest: object = {}) =>
  ({
    kerangka: "0.1",
    app: "staff",
    roles,
    entities: {
      Person: {
        fields: { id: "string!", ownerId: "string", ...fields },
        permissions: { create: ["clerk"], read: ["clerk"], update: ["clerk"], delete: ["hr"] },
        ...entity,
      },
    },
    ...rest,
  }) as never;

const fieldsOf = (fields: object, entity?: object, rest?: object) => compile(staff(fields, entity, rest)).entities.Person!.fields;

const refused = (source: never) => {
  try {
    compile(source);
  } catch (error) {
    return (error as CompilerError).diagnostics.map(({ code, path }) => `${code} ${path}`);
  }
  return [];
};

const found = (source: never) =>
  verifyDocument(compile(source))
    .findings.filter(({ code }) => code !== "PERMISSION_ROLE_CAN_DO_NOTHING")
    .map(({ severity, code, path }) => `${severity} ${code} ${path}`);

const at = "/entities/Person/fields/salary";
const salary = (permissions: object, field: object = {}) => ({ salary: { type: "decimal(12,2)", permissions, ...field } });

describe("the permissions of a field", () => {
  it("are written out like those of an entity", () => {
    const fields = fieldsOf(salary({ read: { clerk: "ownerId == actor.id" }, create: "everyone", update: ["auditor", "clerk"] }));
    expect(fields.salary).toMatchObject({
      permissions: { read: { clerk: "ownerId == actor.id && actor.id != null", hr: "ownerId == actor.id && actor.id != null" }, update: ["auditor", "clerk", "hr"] },
      everyone: ["create"],
    });
  });

  it("leave to the entity what they do not say, also in a closed model", () => {
    const fields = fieldsOf(salary({ read: ["hr"] }), {}, { access: "closed" });
    expect(fields.salary!.permissions).toEqual({ read: ["hr"] });
    expect(fields.ownerId).not.toHaveProperty("permissions");
  });

  it("stay on a field whose type has a name, and on one of a trait", () => {
    const traits = { paid: { fields: { bonus: { type: "Money", permissions: { read: ["hr"] } } } } };
    const fields = fieldsOf(salary({ read: ["hr"] }, { type: "Money" }), { traits: ["paid"] }, { types: { Money: "decimal(12,2) >= 0" }, traits });
    for (const name of ["salary", "bonus"]) expect(fields[name]).toMatchObject({ type: "decimal", min: 0, permissions: { read: ["hr"] } });
  });

  it("may name a condition of `defs`", () => {
    const fields = fieldsOf(salary({ read: { clerk: "own" }, update: ["hr"] }), {}, { defs: { own: "ownerId == actor.id" } });
    expect(fields.salary!.permissions!.read).toEqual({ clerk: "ownerId == actor.id && actor.id != null", hr: "ownerId == actor.id && actor.id != null" });
  });

  it("are refused in another shape, or for what a field cannot be asked", () => {
    expect(refused(staff(salary({ delete: ["hr"] })))).toEqual([`UNKNOWN_KEY ${at}/permissions/delete`]);
    expect(refused(staff(salary({ read: "hr" })))).toEqual([`SCHEMA_INVALID ${at}/permissions/read`]);
    expect(refused(staff(salary({ read: ["everyone"] })))).toEqual([`ROLE_RESERVED ${at}/permissions/read/0`]);
    expect(refused(staff({ tags: { type: "list", element: { type: "string", permissions: { read: ["hr"] } } } }))).toEqual([
      "UNKNOWN_KEY /entities/Person/fields/tags/element/permissions",
    ]);
    const input = { raise: { roles: ["hr"], input: { by: { type: "int", permissions: { read: ["hr"] } } } } };
    expect(refused(staff({}, { actions: input }))).toEqual(["UNKNOWN_KEY /entities/Person/actions/raise/input/by/permissions"]);
  });

  it("are refused with a condition that names no field, or that cannot be read", () => {
    expect(refused(staff(salary({ read: { clerk: "ownr == actor.id" } })))).toEqual([`UNKNOWN_FIELD ${at}/permissions/read/clerk`]);
    expect(refused(staff(salary({ read: { clerk: "ownerId ==" } })))).toEqual([`EXPRESSION_ERROR ${at}/permissions/read/clerk`]);
  });

  it("are refused where they could decide nothing", () => {
    const only = (name: string, field: object, entity?: object, rest?: object) => refused(staff({ [name]: field }, entity, rest));
    const read = { permissions: { read: ["hr"] } };
    const set = { permissions: { read: ["hr"], create: ["hr"], update: ["hr"] } };
    const invalid = (name: string, rest = "") => `PERMISSION_FIELD_INVALID /entities/Person/fields/${name}/permissions${rest}`;
    const setting = (name: string) => [invalid(name, "/create"), invalid(name, "/update")];

    expect(only("id", { type: "string!", ...read })).toEqual([invalid("id")]);
    expect(only("code", { type: "string!", ...read }, { key: "code" })).toEqual([invalid("code")]);
    expect(only("version", { type: "int", ...read })).toEqual([invalid("version")]);
    expect(only("firm", { type: "string", ...read }, {}, { multitenancy: { strategy: "discriminator", field: "firm" } })).toEqual([invalid("firm")]);
    expect(only("yearly", { type: "int", compute: "12", ...set })).toEqual(setting("yearly"));
    const workflow = { field: "status", transitions: { hire: { from: "new", to: "hired", roles: ["hr"] } } };
    expect(only("status", { type: "enum(new, hired) = new", ...set }, { workflow })).toEqual(setting("status"));
    expect(only("status", { type: "enum(new, hired) = new", ...read }, { workflow })).toEqual([]);
    const traits = { seen: { fields: { seenAt: { type: "datetime", system: true, ...set } } } };
    expect(refused(staff({}, { traits: ["seen"] }, { traits }))).toEqual([
      "PERMISSION_FIELD_INVALID /traits/seen/fields/seenAt/permissions/create",
      "PERMISSION_FIELD_INVALID /traits/seen/fields/seenAt/permissions/update",
    ]);
    expect(refused(staff(salary({ read: ["hr"] }), { embedded: true, permissions: undefined }))).toEqual([invalid("salary")]);
  });
});

describe("verify", () => {
  const all = { read: ["hr"], create: ["hr"], update: ["hr"] };

  it("has nothing to say when a field answers all of it", () => {
    expect(found(staff(salary(all)))).toEqual([]);
    expect(found(staff(salary({ read: ["hr"], create: "everyone", update: "everyone" })))).toEqual([]);
  });

  it("warns of a field that a caller may set and not read", () => {
    const warned = [`warning PERMISSION_FIELD_SET_UNREAD ${at}`];
    expect(found(staff(salary({ read: ["hr"] })))).toEqual(warned);
    expect(found(staff(salary({ read: ["hr"], create: ["hr"] })))).toEqual(warned);
    const nobody = { permissions: { create: ["hr"], read: ["clerk"], update: [], delete: [] } };
    expect(found(staff(salary({ read: ["hr"], create: ["hr"] }), nobody))).toEqual([]);
  });

  it("warns of a computed field that shows what a hidden one holds", () => {
    const yearly = { yearly: { type: "decimal(12,2)", compute: "salary * 12" } };
    expect(found(staff({ ...salary(all), ...yearly }))).toEqual(["warning PERMISSION_FIELD_DERIVED /entities/Person/fields/yearly"]);
    expect(found(staff({ ...salary(all), yearly: { ...yearly.yearly, permissions: { read: ["hr"] } } }))).toEqual([]);
    expect(found(staff({ ...salary(all), yearly: { ...yearly.yearly, permissions: { read: "everyone" } } }))).toEqual([]);
  });

  it("refuses a role that the model does not list", () => {
    expect(found(staff(salary({ ...all, update: { boss: true } })))).toEqual([`error PERMISSION_UNKNOWN_ROLE ${at}/permissions/update`]);
  });
});

describe("what is generated from a field with permissions", () => {
  const kir = compile(
    staff({
      salary: {
        type: "decimal(12,2)!",
        description: "Paid per month.",
        permissions: { read: { hr: true, clerk: "ownerId == actor.id" }, create: ["hr"], update: [] },
      },
      grade: { type: "int!", permissions: { read: "everyone", create: "everyone", update: ["hr"] } },
    }),
  );
  type Schema = { properties: Record<string, Record<string, unknown>>; required?: string[] };
  const { schemas } = (generateOpenAPI(kir) as { components: { schemas: Record<string, Schema> } }).components;
  const schema = (name: string) => schemas[name]!;

  it("says in the API document who reads it and who sets it", () => {
    const { properties, required } = schema("Person");
    // An answer may leave it out.
    expect(required).toEqual(["id", "grade"]);
    expect(properties.salary!.description).toBe(
      "Paid per month. Read by the roles `hr`, and by the roles `clerk` where a condition on the record allows it. " +
        "Other callers get the record without it. Set in a create by the roles `hr`. No caller changes it.",
    );
    expect(properties.salary!["x-kerangka-access"]).toEqual({
      read: { access: "roles", roles: ["hr"], conditionalRoles: ["clerk"] },
      create: { access: "roles", roles: ["hr"] },
      update: { access: "none" },
    });
    expect(properties.ownerId).toEqual({ type: "string" });
  });

  it("says in each request only what is asked for it", () => {
    expect(schema("CreatePersonRequest").required).toEqual(["salary", "grade"]);
    expect(schema("CreatePersonRequest").properties.salary!.description).toBe("Paid per month. Set in a create by the roles `hr`.");
    expect(schema("CreatePersonRequest").properties.grade).toEqual({ type: "integer" });
    for (const name of ["UpdatePersonRequest", "PatchPersonRequest"]) {
      expect(schema(name).properties.salary!.description).toBe("Paid per month. No caller changes it.");
      expect(schema(name).properties.grade!["x-kerangka-access"]).toEqual({ update: { access: "roles", roles: ["hr"] } });
    }
  });

  it("tells nobody what a condition tests", () => {
    expect(JSON.stringify(generateOpenAPI(kir))).not.toContain("actor.id");
  });

  it("has a type that a record without it fits", () => {
    const types = generateCode(kir, "ts");
    expect(types).toMatch(/interface Person \{[^}]*salary\?: string;[^}]*grade: number;/);
    expect(types).toMatch(/interface CreatePersonPayload \{[^}]*salary: string;[^}]*grade: number;/);
    const graphql = generateGraphQL(kir);
    expect(graphql).toMatch(/type Person \{[^}]*salary: Decimal\n[^}]*grade: Int!/);
    expect(graphql).toMatch(/input CreatePersonInput \{[^}]*salary: Decimal!/);
    const { $defs } = generateJSONSchema(kir) as { $defs: Record<string, { required: string[] }> };
    expect($defs.Person!.required).toEqual(["id", "grade"]);
  });
});
