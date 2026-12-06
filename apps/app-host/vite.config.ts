import { defineConfig } from "vite";

// The server serves this build at `/app`, so asset URLs are absolute under that path.
export default defineConfig({
  base: "/app/",
  build: {
    assetsInlineLimit: 0,
    sourcemap: false,
    license: { fileName: "assets/licenses.md" },
  },
});
