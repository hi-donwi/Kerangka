/**
 * Kerangka CLI - Package Command (kerangka pkg lock | install | list)
 * Specification Version: 0.1
 * Status: Draft
 * License: Apache-2.0
 *
 * `install` lets npm fetch what the model names and then locks; `lock` only locks (ADR-0078).
 */

import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import {
  generateLockfile,
  KerangkaLockfile,
  LOCKFILE_NAME,
  PackageResolutionResult,
  PackageResolver,
  planInstall,
  RawKerangkaDocument,
  readLockfile,
  verifyLockfile,
  writeLockfile,
} from "@kerangka/compiler";
import { parse as parseYaml } from "yaml";

/** Runs npm with these arguments in a folder and returns its exit code. */
export type NpmRunner = (args: string[], cwd: string) => number;

export interface PkgCommandOptions {
  output?: string;
  /** Print what would be run and written, and do neither. */
  dryRun?: boolean;
  /** Write nothing; fail unless kerangka.lock matches the packages as they are. */
  frozen?: boolean;
  npm?: NpmRunner;
}

/**
 * npm, started without a shell, so that no range is read as part of a command. On Windows npm is
 * a batch file, which only a shell starts; its script is run by Node instead.
 */
const runNpm: NpmRunner = (args, cwd) => {
  let command = "npm";
  let argv = args;
  if (process.platform === "win32") {
    const script = [
      process.env.npm_execpath,
      path.join(path.dirname(process.execPath), "node_modules", "npm", "bin", "npm-cli.js"),
    ].find((candidate) => candidate?.endsWith("npm-cli.js") && fs.existsSync(candidate));
    if (!script) {
      console.error("ERROR: npm was not found beside Node.js. Run the command of '--dry-run' yourself.");
      return 1;
    }
    command = process.execPath;
    argv = [script, ...args];
  }
  const result = spawnSync(command, argv, { cwd, stdio: "inherit" });
  if (result.error) console.error(`ERROR: npm did not start: ${result.error.message}`);
  return result.status ?? 1;
};

function resolveModelFile(targetPath?: string): { filePath: string; baseDir: string } | undefined {
  const candidate = targetPath ?? "kerangka.json";
  const resolved = path.resolve(candidate);

  if (fs.existsSync(resolved)) {
    if (fs.statSync(resolved).isDirectory()) {
      const jsonFile = path.join(resolved, "kerangka.json");
      const yamlFile = path.join(resolved, "kerangka.yaml");
      if (fs.existsSync(jsonFile)) return { filePath: jsonFile, baseDir: resolved };
      if (fs.existsSync(yamlFile)) return { filePath: yamlFile, baseDir: resolved };
    } else {
      return { filePath: resolved, baseDir: path.dirname(resolved) };
    }
  }

  // If running from directory without argument, check for any *.kerangka.json
  if (!targetPath) {
    const cwd = process.cwd();
    const files = fs.readdirSync(cwd);
    const kFile = files.find((f) => f.endsWith(".kerangka.json") || f.endsWith(".kerangka.yaml"));
    if (kFile) {
      return { filePath: path.join(cwd, kFile), baseDir: cwd };
    }
  }

  return undefined;
}

function loadRawDocument(filePath: string): RawKerangkaDocument {
  const content = fs.readFileSync(filePath, "utf8");
  return (content.trim().startsWith("{") ? JSON.parse(content) : parseYaml(content)) as RawKerangkaDocument;
}

function report(title: string, diagnostics: readonly { code: string; message: string; hint?: string }[]): false {
  console.error(`ERROR: ${title}`);
  for (const diag of diagnostics) {
    console.error(`  - [${diag.code}] ${diag.message}`);
    if (diag.hint) console.error(`    ${diag.hint}`);
  }
  return false;
}

/** Fetch what is missing. Returns false when nothing may follow. */
function fetchPackages(doc: RawKerangkaDocument, baseDir: string, options: PkgCommandOptions): boolean {
  const { specs, diagnostics } = planInstall(doc, baseDir);
  if (diagnostics.length > 0) return report("These packages cannot be installed:", diagnostics);
  if (specs.length === 0) return true;
  // A package is code of someone else: none of its scripts run. `--` ends the options.
  const args = ["install", "--save-exact", "--ignore-scripts", "--", ...specs];
  if (options.dryRun) {
    const shown = args.map((arg) => (/^[\w@./:=+-]+$/.test(arg) ? arg : JSON.stringify(arg)));
    console.log(`Would run in ${baseDir}: npm ${shown.join(" ")}`);
    return true;
  }
  const status = (options.npm ?? runNpm)(args, baseDir);
  if (status !== 0) console.error(`ERROR: npm ended with code ${status}. ${LOCKFILE_NAME} was not written.`);
  return status === 0;
}

function checkFrozen(lockPath: string, resolution: PackageResolutionResult): boolean {
  let lock: KerangkaLockfile | undefined;
  try {
    lock = readLockfile(lockPath);
  } catch (error) {
    console.error(`ERROR: ${lockPath} cannot be read: ${(error as Error).message}`);
    return false;
  }
  if (!lock) {
    console.error(`ERROR: There is no ${lockPath}. Write it with 'kerangka pkg lock' and commit it.`);
    return false;
  }
  const { diagnostics } = verifyLockfile(lock, resolution);
  if (diagnostics.length === 0) {
    for (const name of Object.keys(lock.packages)) {
      if (Object.hasOwn(resolution.packages, name)) continue;
      diagnostics.push({
        severity: "error",
        code: "LOCKFILE_EXTRA_PACKAGE",
        message: `Package '${name}' is locked, and the model does not name it.`,
        path: `/packages/${name}`,
        hint: "Run 'kerangka pkg lock' to update the lockfile.",
      });
    }
  }
  if (diagnostics.length > 0) return report(`${lockPath} does not match the packages:`, diagnostics);
  console.log(`${LOCKFILE_NAME} matches the packages.`);
  return true;
}

function list(resolution: PackageResolutionResult): void {
  console.log(`Resolved packages (${Object.keys(resolution.packages).length}):`);
  for (const [name, pkg] of Object.entries(resolution.packages)) {
    console.log(`\n${name}@${pkg.version} [${pkg.source}]`);
    const templates = Object.entries(pkg.templates);
    const contents: [string, string[]][] = [
      ["Types", Object.keys(pkg.types)],
      ["Traits", Object.keys(pkg.traits)],
      ["Templates", templates.filter(([, template]) => template.type !== "policy").map(([key]) => key)],
      ["Policies", templates.filter(([, template]) => template.type === "policy").map(([key]) => key)],
      ["Defs", Object.keys(pkg.manifest.defs ?? {})],
      ["Decisions", Object.keys(pkg.manifest.decisions ?? {})],
    ];
    for (const [label, names] of contents) {
      if (names.length > 0) console.log(`  ${label}: ${names.join(", ")}`);
    }
  }
}

export function pkgCommand(
  subcommand: string,
  targetFile?: string,
  options: PkgCommandOptions = {}
): boolean {
  if (!["lock", "install", "list"].includes(subcommand)) {
    console.error(`ERROR: Unknown pkg subcommand '${subcommand}'. Valid: lock, install, list`);
    return false;
  }
  const modelInfo = resolveModelFile(targetFile);
  if (targetFile && !modelInfo) {
    console.error(`ERROR: There is no model at '${targetFile}'.`);
    return false;
  }

  // If no model file exists, fallback to minimal document for current workspace
  const doc: RawKerangkaDocument = modelInfo
    ? loadRawDocument(modelInfo.filePath)
    : { kerangka: "0.1", app: path.basename(process.cwd()) };
  const baseDir = modelInfo ? modelInfo.baseDir : process.cwd();
  const lockPath = options.output ?? path.join(baseDir, LOCKFILE_NAME);

  if (subcommand === "install" && !options.frozen) {
    if (!fetchPackages(doc, baseDir, options)) return false;
    // What is not installed yet cannot be read, so a dry run ends here.
    if (options.dryRun) {
      console.log(`Would write ${lockPath}`);
      return true;
    }
  }

  const resolution = new PackageResolver(doc, baseDir).resolve();
  if (resolution.diagnostics.length > 0) {
    return report("Package resolution failed with diagnostics:", resolution.diagnostics);
  }

  if (subcommand === "list") {
    list(resolution);
    return true;
  }
  if (options.frozen) return checkFrozen(lockPath, resolution);

  const lock = generateLockfile(resolution);
  if (options.dryRun) {
    console.log(`Would write ${lockPath}`);
    return true;
  }
  writeLockfile(lockPath, lock);
  console.log(`Wrote ${LOCKFILE_NAME} with ${Object.keys(lock.packages).length} package(s) to ${lockPath}`);
  for (const [name, locked] of Object.entries(lock.packages)) {
    console.log(`  - ${name}@${locked.version} (${locked.resolved})`);
  }
  return true;
}
