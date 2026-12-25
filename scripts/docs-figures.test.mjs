import { readFileSync, readdirSync } from "node:fs";
import { describe, expect, it } from "vitest";

const read = (file) => readFileSync(new URL(`../${file}`, import.meta.url), "utf8");

const { version } = JSON.parse(read("package.json"));
const line = `${version.split(".").slice(0, 2).join(".")}.x`;
const compatibility = read("docs-site/src/content/docs/reference/compatibility.mdx");

const COMPILER_SUITES = ["shorthand-expansion", "modules"];
const suites = Object.fromEntries(
  readdirSync(new URL("../conformance/cases", import.meta.url))
    .filter((file) => file.endsWith(".json"))
    .map((file) => [file.replace(".json", ""), JSON.parse(read(`conformance/cases/${file}`)).cases.length])
);
const sum = (names) => names.reduce((total, name) => total + suites[name], 0);

describe("what the documents say about this release", () => {
  it("names the version", () => {
    expect(compatibility).toContain(`This is v${version}.`);
    expect(compatibility).toContain(`Kerangka v${line} `);
  });

  it("supports the current minor version, and no other", () => {
    expect(read("SECURITY.md")).toContain(`| ${line} | Yes |\n| < ${line.slice(0, -2)} | No |`);
  });

  it("counts the conformance cases", () => {
    const all = sum(Object.keys(suites));
    const compiler = sum(COMPILER_SUITES);
    expect(compatibility).toContain(`${all} language-neutral cases`);
    expect(compatibility).toContain(`all ${all - compiler} of them that are about an engine. The other ${compiler} are`);
    expect(compatibility).toContain(`decision tables, ${suites["decision-tables"]} cases`);

    const table = read("conformance/README.md");
    for (const [name, count] of Object.entries(suites)) expect(table).toContain(`| \`${name}\` | ${count} |`);
  });
});
