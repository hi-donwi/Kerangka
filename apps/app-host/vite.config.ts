import { defineConfig } from "vite";

// The server serves this build at `/app`, so asset URLs are absolute under that path in
// `index.html`, where a server with a path prefix rewrites them. Scripts and styles name their
// files from their own address, so they hold under any prefix.
export default defineConfig({
  base: "/app/",
  experimental: { renderBuiltUrl: (_file, { hostType }) => (hostType === "html" ? undefined : { relative: true }) },
  build: {
    assetsInlineLimit: 0,
    sourcemap: false,
    license: { fileName: "assets/licenses.md" },
  },
});
