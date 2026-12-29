/**
 * Kerangka Package Resolver
 * Specification Version: 0.1
 * Status: Draft
 * License: Apache-2.0
 */

import {
  OFFICIAL_PACKS,
  STD_PACKAGE,
  StdLintPreset,
  StdPackageManifest,
  StdTemplate,
  StdTraitDefinition,
  StdTypeDefinition,
} from "@kerangka/std";
import { parse as parseYaml } from "yaml";
import { pointer } from "../diagnostics.js";
import { currentDirectory, fs, hasFilesystem, isDeepStrictEqual, path } from "../node-runtime.js";
import { sha256Hex } from "../sha256.js";
import { CompilerDiagnostic, RawKerangkaDocument } from "../types.js";
import { findInstalledPackage, isLocalPackage } from "./installed.js";
import { checkManifest } from "./manifest.js";
import { satisfiesRange } from "./semver.js";

export interface ResolvedPackage {
  name: string;
  version: string;
  source: string;
  integrity: string;
  manifest: StdPackageManifest;
  types: Record<string, StdTypeDefinition>;
  traits: Record<string, StdTraitDefinition>;
  templates: Record<string, StdTemplate>;
  presets: Record<string, StdLintPreset>;
}

export interface PackageResolutionResult {
  packages: Record<string, ResolvedPackage>;
  diagnostics: CompilerDiagnostic[];
  types: Record<string, StdTypeDefinition>;
  traits: Record<string, StdTraitDefinition>;
  templates: Record<string, StdTemplate>;
  presets: Record<string, StdLintPreset>;
  /** The bare names of templates that more than one package offers, with those packages. */
  ambiguousTemplates: Record<string, string[]>;
}

/** A hash of everything a package holds. The order in which its keys are written does not count. */
export function computePackageIntegrity(manifest: StdPackageManifest): string {
  const serialized = JSON.stringify(manifest, (_key, value: unknown) =>
    value !== null && typeof value === "object" && !Array.isArray(value)
      ? Object.fromEntries(Object.entries(value).sort(([a], [b]) => (a < b ? -1 : 1)))
      : value
  );
  return `sha256-${sha256Hex(serialized)}`;
}

function parseManifestFile(filePath: string): unknown {
  const content = fs.readFileSync(filePath, "utf8");
  return content.trim().startsWith("{") ? JSON.parse(content) : parseYaml(content);
}

export class PackageResolver {
  private readonly diagnostics: CompilerDiagnostic[] = [];
  private readonly bareTemplates = new Map<string, string[]>();

  constructor(
    private readonly rootDoc: RawKerangkaDocument,
    private readonly basePath?: string
  ) {}

  resolve(): PackageResolutionResult {
    const packages: Record<string, ResolvedPackage> = {};
    const types: Record<string, StdTypeDefinition> = {};
    const traits: Record<string, StdTraitDefinition> = {};
    const templates: Record<string, StdTemplate> = {};
    const presets: Record<string, StdLintPreset> = {};

    // 1. Always make standard library (@kerangka/std) available
    const builtin = `builtin:${STD_PACKAGE.package}@${STD_PACKAGE.version}`;
    const stdResolved = resolved(STD_PACKAGE, STD_PACKAGE.package, STD_PACKAGE.version, builtin);
    packages[STD_PACKAGE.package] = stdResolved;

    this.registerPackageExports(stdResolved, "std", types, traits, templates, presets);

    // 2. Resolve packages declared in root document
    const declaredPackages = this.rootDoc.packages ?? {};
    for (const [pkgName, versionRange] of Object.entries(declaredPackages)) {
      if (pkgName === "@kerangka/std" || pkgName === "std") {
        // Built-in @kerangka/std already registered
        continue;
      }

      const found = this.resolvePackage(pkgName, versionRange);
      if (found) {
        packages[pkgName] = found;
        const prefix = pkgName.startsWith("@") ? pkgName.split("/")[1]! : pkgName;
        this.registerPackageExports(found, prefix, types, traits, templates, presets);
      }
    }

    return {
      packages,
      diagnostics: this.diagnostics,
      types,
      traits,
      templates,
      presets,
      ambiguousTemplates: Object.fromEntries([...this.bareTemplates].filter(([, owners]) => owners.length > 1)),
    };
  }

  private resolvePackage(pkgName: string, versionRange: string): ResolvedPackage | undefined {
    const base = this.basePath ?? currentDirectory();

    // Official packs ship with the compiler, versioned in lockstep with it (ADR-0006,
    // ADR-0043), so naming one is enough: there is nothing to install.
    if (Object.hasOwn(OFFICIAL_PACKS, pkgName)) {
      const official = OFFICIAL_PACKS[pkgName]!;
      return resolved(official, official.package, official.version, `builtin:${official.package}@${official.version}`);
    }

    // Check if local file / folder path
    if (isLocalPackage(pkgName, versionRange)) {
      if (!hasFilesystem() || !base) return this.unavailablePackage(pkgName);
      const targetDir = versionRange.startsWith("file:")
        ? path.resolve(base, versionRange.replace(/^file:/, ""))
        : path.resolve(base, pkgName);

      const candidateFiles = [
        path.join(targetDir, "kerangka.json"),
        path.join(targetDir, "kerangka.yaml"),
        path.join(targetDir, "kerangka.yml"),
      ];

      for (const cand of candidateFiles) {
        if (!fs.existsSync(cand)) continue;
        const manifest = this.readManifest(cand, pkgName);
        if (!manifest) return undefined;
        const source = `file:${path.relative(base, targetDir)}`;
        return resolved(manifest, manifest.package ?? pkgName, manifest.version ?? "0.1.0", source);
      }

      this.diagnostics.push({
        severity: "error",
        code: "PACKAGE_NOT_FOUND",
        message: `Package manifest not found for '${pkgName}' at '${targetDir}'`,
        path: pointer("packages", pkgName),
        hint: "Create a kerangka.json manifest in the target package folder.",
      });
      return undefined;
    }

    if (!hasFilesystem() || !base) return this.unavailablePackage(pkgName);
    const installed = findInstalledPackage(pkgName, base);
    const candidate = installed && path.join(installed.dir, "kerangka.json");
    if (installed && candidate && fs.existsSync(candidate)) {
      const manifest = this.readManifest(candidate, pkgName);
      if (!manifest) return undefined;
      const found = installed.version ?? manifest.version;
      if (found !== undefined && satisfiesRange(found, versionRange) === false) {
        this.diagnostics.push({
          severity: "error",
          code: "PACKAGE_VERSION_MISMATCH",
          message: `Package '${pkgName}' is installed in version ${found}, which '${versionRange}' does not accept.`,
          path: pointer("packages", pkgName),
          hint: "Run 'kerangka pkg install', or change the range.",
        });
      }
      const version = manifest.version ?? versionRange;
      return resolved(manifest, pkgName, version, `npm:${pkgName}@${version}`);
    }

    this.diagnostics.push({
      severity: "error",
      code: "PACKAGE_NOT_FOUND",
      message: `Cannot resolve package '${pkgName}' with range '${versionRange}'`,
      path: pointer("packages", pkgName),
      hint: `Run 'kerangka pkg install', or verify the package name and version range.`,
    });
    return undefined;
  }

  private unavailablePackage(pkgName: string): undefined {
    this.diagnostics.push({
      severity: "error",
      code: "PACKAGE_NOT_FOUND",
      message: `Package '${pkgName}' is not built in, and this runtime cannot read package files.`,
      path: pointer("packages", pkgName),
      hint: "Use a package that ships with the compiler, or compile with the Node entry point.",
    });
    return undefined;
  }

  private readManifest(filePath: string, pkgName: string): StdPackageManifest | undefined {
    let parsed: unknown;
    try {
      parsed = parseManifestFile(filePath);
    } catch (err) {
      this.diagnostics.push({
        severity: "error",
        code: "PACKAGE_PARSE_ERROR",
        message: `Failed to parse package manifest at '${filePath}': ${(err as Error).message}`,
        path: pointer("packages", pkgName),
        hint: "Ensure the package manifest is valid JSON or YAML.",
      });
      return undefined;
    }
    const { manifest, problems } = checkManifest(parsed);
    for (const problem of problems) {
      this.diagnostics.push({
        severity: "error",
        code: problem.code,
        message: `${problem.message} (in package '${pkgName}', at '${problem.at}')`,
        path: pointer("packages", pkgName),
        hint: problem.hint,
      });
    }
    return manifest;
  }

  private registerPackageExports(
    pkg: ResolvedPackage,
    prefix: string,
    types: Record<string, StdTypeDefinition>,
    traits: Record<string, StdTraitDefinition>,
    templates: Record<string, StdTemplate>,
    presets: Record<string, StdLintPreset>
  ): void {
    this.registerNames(pkg.name, prefix, "type", pkg.types, types);
    this.registerNames(pkg.name, prefix, "trait", pkg.traits, traits);
    this.registerNames(pkg.name, prefix, "template", pkg.templates, templates);

    // Presets
    for (const [name, def] of Object.entries(pkg.presets)) {
      presets[name] = def;
      presets[`${prefix}:${name}`] = def;
    }
  }

  /**
   * Each name stands under the prefix of its package, under the package's whole name, and bare.
   * A prefixed name is never taken over by a later package; a bare one stays with the first.
   */
  private registerNames<T>(
    pkgName: string,
    prefix: string,
    kind: "type" | "trait" | "template",
    declared: Record<string, T>,
    into: Record<string, T>
  ): void {
    for (const [name, def] of Object.entries(declared)) {
      for (const key of new Set([`${prefix}:${name}`, `${pkgName}:${name}`])) {
        if (!Object.hasOwn(into, key)) {
          into[key] = def;
        } else if (!isDeepStrictEqual(into[key], def)) {
          this.diagnostics.push({
            severity: "error",
            code: "PACKAGE_NAME_CONFLICT",
            message: `The ${kind} '${key}' is declared by two packages, and '${pkgName}' would replace the first.`,
            path: pointer("packages", pkgName),
            hint: "A name is never overridden silently. Rename the package or the declaration.",
          });
        }
      }
      if (kind === "template") this.bareTemplates.set(name, [...(this.bareTemplates.get(name) ?? []), pkgName]);
      if (!Object.hasOwn(into, name)) into[name] = def;
    }
  }
}

function resolved(manifest: StdPackageManifest, name: string, version: string, source: string): ResolvedPackage {
  return {
    name,
    version,
    source,
    integrity: computePackageIntegrity(manifest),
    manifest,
    types: manifest.types ?? {},
    traits: manifest.traits ?? {},
    templates: manifest.templates ?? {},
    presets: manifest.presets ?? {},
  };
}
