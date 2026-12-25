import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

/** The packages whose code is in the built site, in its scripts, styles or search files. */
const PACKAGES = ["astro", "@astrojs/starlight", "astro-expressive-code", "pagefind"];

const siteRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const release = JSON.parse(fs.readFileSync(path.join(siteRoot, "release.json"), "utf8"));

function licenseOf(directory) {
  const entry = path.join(directory, "LICENSE");
  return fs.readFileSync(fs.statSync(entry).isDirectory() ? path.join(entry, "LICENSE") : entry, "utf8").trim();
}

const notices = PACKAGES.map((name) => {
  const directory = path.join(siteRoot, "node_modules", name);
  const { version, license } = JSON.parse(fs.readFileSync(path.join(directory, "package.json"), "utf8"));
  return `${name} ${version} (${license})\n\n${licenseOf(directory)}\n`;
});

const intro = "Kerangka and these docs are under Apache-2.0. The site also holds code of the packages below.\n";
fs.writeFileSync(
  path.resolve(siteRoot, release.outDir, "licenses.txt"),
  [intro, ...notices].join(`\n${"-".repeat(72)}\n\n`)
);
console.log(`write-licenses: ${PACKAGES.length} notices`);
