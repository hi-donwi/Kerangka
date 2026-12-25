import { describe, expect, it } from "vitest";
import * as fs from "node:fs";
import { fileURLToPath } from "node:url";
import { renderToStaticMarkup } from "react-dom/server";
import { compile } from "@kerangka/compiler";
import { RecipeProjector } from "@kerangka/uidl-projector";
import { Welcome } from "../src/Welcome.js";

const example = (name: string) =>
  compile(fs.readFileSync(fileURLToPath(new URL(`../../../examples/${name}.kerangka.json`, import.meta.url)), "utf8"));

const todo = new RecipeProjector(example("todo"));

describe("Welcome", () => {
  const html = renderToStaticMarkup(<Welcome screens={todo.views()} />);

  it("says hello, as one page heading", () => {
    expect(html).toContain("Hello, World");
    expect(html.match(/<h1/g)).toHaveLength(1);
  });

  it("links every screen that is not a form, named as the navigation names it", () => {
    expect(html).toContain('href="#/todos"');
    expect(html).toContain(">Todo<");
    expect(html).not.toContain("todo-form");
  });

  it("links the developer index and the API description of the same server", () => {
    expect(html).toContain('href="/"');
    expect(html).toContain('href="/openapi.json"');
  });

  it("links them under the server's path prefix", () => {
    const under = renderToStaticMarkup(<Welcome screens={[]} root="/v1" />);
    expect(under).toContain('href="/v1/"');
    expect(under).toContain('href="/v1/openapi.json"');
  });

  it("opens the documentation in a new tab without handing over the opener", () => {
    expect(html).toMatch(/href="https:\/\/github\.com\/hi-donwi\/Kerangka#readme"[^>]*target="_blank"[^>]*rel="noreferrer noopener"/);
    expect(html).toContain("(opens in a new tab)");
  });

  it("tells how to replace itself", () => {
    expect(html).toContain("<code>home</code>");
  });

  it("says so when the model has no screens, and links none", () => {
    const empty = renderToStaticMarkup(<Welcome screens={[]} />);
    expect(empty).toContain("This model has no screens yet");
    expect(empty).not.toContain("welcome-data");
  });

  it("holds no emoji", () => {
    expect(html).not.toMatch(/\p{Extended_Pictographic}/u);
  });
});
