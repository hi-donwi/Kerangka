import { cp, rm, stat } from "node:fs/promises";

const source = new URL("../../../apps/app-host/dist/", import.meta.url);
const destination = new URL("../dist/app/", import.meta.url);
if (!(await stat(new URL("index.html", source))).isFile()) throw new Error("Build the app page before packaging it.");
await rm(destination, { recursive: true, force: true });
await cp(source, destination, { recursive: true });
