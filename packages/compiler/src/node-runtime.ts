/**
 * Optional Node runtime access. The compiler works without a filesystem; where Node provides
 * one, these helpers reach it through `process.getBuiltinModule` so no import names a Node module.
 * License: Apache-2.0
 */

export interface NodeFsLike {
  existsSync(path: string): boolean;
  readFileSync(path: string, encoding: string): string;
  writeFileSync(path: string, data: string, encoding: string): void;
  statSync(path: string): { isDirectory(): boolean };
  readdirSync(path: string): string[];
}

export interface NodePathLike {
  join(...parts: string[]): string;
  resolve(...parts: string[]): string;
  dirname(path: string): string;
  basename(path: string): string;
  relative(from: string, to: string): string;
}

interface NodeProcessLike {
  cwd?(): string;
  env?: Record<string, string | undefined>;
  getBuiltinModule?(id: string): unknown;
}

function nodeProcess(): NodeProcessLike | undefined {
  return (globalThis as { process?: NodeProcessLike }).process;
}

/** A Node built-in module, when this runtime has `process.getBuiltinModule` and the module. */
export function nodeBuiltin<T>(name: string): T | undefined {
  const processRef = nodeProcess();
  if (typeof processRef?.getBuiltinModule !== "function") return undefined;
  try {
    return processRef.getBuiltinModule(name) as T | undefined;
  } catch {
    return undefined;
  }
}

export function hasFilesystem(): boolean {
  return nodeBuiltin<NodeFsLike>("node:fs") !== undefined;
}

export function currentDirectory(): string | undefined {
  const processRef = nodeProcess();
  if (!processRef) return undefined;
  try {
    return typeof processRef.cwd === "function" ? processRef.cwd() : processRef.env?.PWD;
  } catch {
    return undefined;
  }
}

function required<T>(name: string): T {
  const module = nodeBuiltin<T>(name);
  if (!module) throw new Error(`This runtime has no access to '${name}'.`);
  return module;
}

export const fs: NodeFsLike = new Proxy({} as NodeFsLike, {
  get(_target, property) {
    const module = required<NodeFsLike>("node:fs");
    const value = Reflect.get(module, property, module) as unknown;
    return typeof value === "function" ? (value as (...args: unknown[]) => unknown).bind(module) : value;
  },
});

export const path: NodePathLike = new Proxy({} as NodePathLike, {
  get(_target, property) {
    const module = required<NodePathLike>("node:path");
    const value = Reflect.get(module, property, module) as unknown;
    return typeof value === "function" ? (value as (...args: unknown[]) => unknown).bind(module) : value;
  },
});

function plainEqual(a: unknown, b: unknown): boolean {
  if (Object.is(a, b)) return true;
  if (typeof a !== "object" || typeof b !== "object" || a === null || b === null) return false;
  if (a instanceof Date || b instanceof Date) return a instanceof Date && b instanceof Date && a.getTime() === b.getTime();
  if (Array.isArray(a) || Array.isArray(b)) {
    return Array.isArray(a) && Array.isArray(b) && a.length === b.length && a.every((item, index) => plainEqual(item, b[index]));
  }
  const aKeys = Object.keys(a as Record<string, unknown>);
  const bKeys = Object.keys(b as Record<string, unknown>);
  if (aKeys.length !== bKeys.length) return false;
  return aKeys.every(
    (key) =>
      Object.hasOwn(b as object, key) &&
      plainEqual((a as Record<string, unknown>)[key], (b as Record<string, unknown>)[key])
  );
}

/** Deep equality, using Node's `util.isDeepStrictEqual` where it exists. */
export function isDeepStrictEqual(a: unknown, b: unknown): boolean {
  const util = nodeBuiltin<{ isDeepStrictEqual?(left: unknown, right: unknown): boolean }>("node:util");
  if (typeof util?.isDeepStrictEqual === "function") return util.isDeepStrictEqual(a, b);
  return plainEqual(a, b);
}
