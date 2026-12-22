import { defineConfig } from "vite";
import { fileURLToPath } from "node:url";
import { checkBundle, kib } from "./src/bundle-budget.ts";
import { editorCatalog } from "./src/editor-catalog.ts";

export default defineConfig({
  plugins: [{
    name: "studio-editor-catalog",
    generateBundle() {
      this.emitFile({ type: "asset", fileName: "editor-metadata.json", source: JSON.stringify(editorCatalog()) });
    },
  }, {
    name: "studio-bundle-budget",
    generateBundle(_options, bundle) {
      const { steps, problems } = checkBundle(Object.values(bundle).filter((file) => file.type === "chunk"));
      for (const step of steps) console.log(`${step.name}: ${kib(step.bytes)} of ${kib(step.limit)}`);
      if (problems.length) this.error(`The console bundle is over budget.\n${problems.join("\n")}`);
    },
  }],
  base: "./",
  build: {
    assetsInlineLimit: 0,
    sourcemap: false,
    license: { fileName: "assets/licenses.md" },
    rolldownOptions: {
      input: {
        main: fileURLToPath(new URL("index.html", import.meta.url)),
        preview: fileURLToPath(new URL("preview.html", import.meta.url)),
      },
    },
  },
});
