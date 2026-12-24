import { describe, expect, it } from "vitest";
import * as fs from "node:fs";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { ActionInterpreter, createDocumentState, resolvePath } from "uidl-runtime";
import { compile, generateUIDL } from "../src/index.js";

const examples = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../../examples");

interface Node {
  id: string;
  props?: Record<string, unknown>;
  events?: Record<string, { setState?: { path: string; value: unknown } }[]>;
  children?: Node[];
}

const nodesOf = (node: Node): Node[] => [node, ...(node.children ?? []).flatMap(nodesOf)];

/** Runs the actions of a screen in the runtime that shows it, as a widget does. */
function open(document: { state?: Record<string, unknown>; root: unknown }) {
  const store = createDocumentState(structuredClone(document.state ?? {})).getState();
  const commands: unknown[] = [];
  const interpreter = new ActionInterpreter({
    stateStore: store,
    commandHandler: async (command: unknown) => void commands.push(command),
  });
  const nodes = nodesOf(document.root as Node);
  const fire = (node: Node, event: string, value?: unknown) => {
    for (const action of node.events?.[event] ?? []) interpreter.execute(action as never, value);
  };
  return { nodes, fire, commands, read: (binding: string) => resolvePath(binding, { state: store.getValue() as Record<string, unknown> }) };
}

/**
 * A screen writes `state.form.title` and binds `state.form.title`. Up to uidl-runtime 0.3.0 the first
 * was the key `state` below the state, so a field kept its old value however much was typed into it.
 */
describe("what is typed into a generated screen", () => {
  for (const name of ["polyglot/kerangka.json", "invoicing.kerangka.json"]) {
    const screens = Object.entries(generateUIDL(compile(fs.readFileSync(path.join(examples, name), "utf8"))));

    it(`reaches the bindings of every field in ${name}`, () => {
      let fields = 0;
      for (const [, document] of screens) {
        const screen = open(document);
        for (const node of screen.nodes) {
          const binding = (node.props?.checked ?? node.props?.value) as { $bind?: string } | undefined;
          if (!binding?.$bind || !node.events?.onChange) continue;
          screen.fire(node, "onChange", `typed into ${node.id}`);
          expect(screen.read(binding.$bind), node.id).toBe(`typed into ${node.id}`);
          fields += 1;
        }
      }
      expect(fields).toBeGreaterThan(0);
    });

    it(`narrows and turns the pages of every list in ${name}`, () => {
      let lists = 0;
      for (const [, document] of screens) {
        const screen = open(document);
        const search = screen.nodes.find((node) => node.id.endsWith("-search"));
        const pages = screen.nodes.find((node) => node.id.endsWith("-pagebar"));
        if (!search || !pages) continue;
        screen.fire(search, "onChange", "milk");
        // The field is controlled: without its value it would empty itself at each key.
        expect(search.props?.value, search.id).toEqual({ $bind: "state.search" });
        screen.fire(pages, "onPageChange", 3);
        screen.fire(pages, "onPageSizeChange", 50);
        // The three places that the `$query` of the list binds.
        expect([screen.read("state.search"), screen.read("state.page"), screen.read("state.pageSize")]).toEqual(["milk", 3, 50]);
        lists += 1;
      }
      expect(lists).toBeGreaterThan(0);
    });
  }

  it("is what saving the form sends", () => {
    const documents = generateUIDL(compile(fs.readFileSync(path.join(examples, "polyglot/kerangka.json"), "utf8")));
    const screen = open(documents["task-form"]!);
    screen.fire(screen.nodes.find((node) => node.id === "field-title")!, "onChange", "Buy milk");
    screen.fire(screen.nodes.find((node) => node.events?.onSubmit)!, "onSubmit");
    expect(screen.commands).toMatchObject([{ name: "task.save", payload: { form: { title: "Buy milk" } } }]);
  });
});
