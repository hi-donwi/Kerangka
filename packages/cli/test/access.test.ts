import * as fs from "node:fs";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { accessMatrix, compile } from "@kerangka/compiler";
import { formatAccessMarkdown, formatAccessText, narrowAccess } from "../src/commands/access.js";
import { start, stopAll } from "./cli-process.js";

const fromRoot = (name: string) => fileURLToPath(new URL(`../../../${name}`, import.meta.url));
const INVOICING = fromRoot("examples/invoicing.kerangka.json");
const invoicing = () => accessMatrix(compile(fs.readFileSync(INVOICING, "utf8")));

afterEach(stopAll);

describe("kerangka access", () => {
  it("prints what the access control page shows", () => {
    const page = fs.readFileSync(fromRoot("docs-site/src/content/docs/concepts/access.mdx"), "utf8");
    const shown = /npx kerangka access examples\/invoicing\.kerangka\.json --entity Invoice\n```\n\n```text\n([\s\S]*?)```/.exec(page);
    expect(shown?.[1]).toBe(formatAccessText(narrowAccess(invoicing(), { entity: "Invoice" })));
  });

  it("fits 80 columns with ten roles and twenty entities", () => {
    const names = Array.from({ length: 10 }, (_, index) => `department_role_${index}`);
    const entity = {
      fields: { id: "string", status: "enum(draft, sent) = draft", owner: "string" },
      permissions: { read: names, create: names.slice(1), update: { [names[0]!]: "owner == actor.id && status == 'draft'" }, delete: [] },
      actions: { send_the_record_to_the_customer: { roles: names.slice(0, 7), when: "status == 'draft'", do: [] } },
    };
    const matrix = accessMatrix(
      compile({
        kerangka: "0.1",
        app: "large",
        access: "closed",
        roles: names,
        entities: Object.fromEntries(Array.from({ length: 20 }, (_, index) => [`Entity${index}`, entity])),
      } as never)
    );
    const lines = formatAccessText(matrix).split("\n");
    expect(lines.filter((line) => line.length > 80)).toEqual([]);
    expect(lines.filter((line) => line.startsWith("Entity"))).toHaveLength(20);
    expect(lines.join(" ").replace(/\s+/g, " ")).toContain("(no role is named, closed model)");
  });

  it("writes a table in Markdown, with the `|` of a condition escaped", () => {
    const matrix = accessMatrix(
      compile({
        kerangka: "0.1",
        app: "pipes",
        roles: ["clerk"],
        entities: { Note: { fields: { id: "string", a: "bool" }, permissions: { update: { clerk: "a || !a" } } } },
      } as never)
    );
    expect(formatAccessMarkdown(matrix)).toContain("| update | no | if `a \\|\\| !a` | by role |  |");
  });

  const run = async (...args: string[]) => {
    const command = start(["access", ...args]);
    return { code: await command.exited, output: command.output() };
  };

  it("narrows to an entity and a role, also as JSON", async () => {
    const { code, output } = await run(INVOICING, "--format", "json", "--entity", "Invoice", "--role", "none");
    expect(code).toBe(0);
    const matrix = JSON.parse(output) as ReturnType<typeof invoicing>;
    expect(matrix.callers).toEqual([null]);
    expect(matrix.entities.map((entity) => entity.name)).toEqual(["Invoice"]);
    expect(matrix.entities[0]!.rows[0]!.cells).toEqual([{ role: null, answer: "denied" }]);
  }, 30_000);

  it.each([
    [["--entity", "Line"], "No entity 'Line'"],
    [["--role", "boss"], "No role 'boss'. Roles: admin, billing, viewer"],
    [["--format", "yaml"], "Unknown format 'yaml'"],
  ])("fails on %j", async (flags, message) => {
    const { code, output } = await run(INVOICING, ...flags);
    expect(code).toBe(1);
    expect(output).toContain(message);
  }, 30_000);
});
