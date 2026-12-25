/**
 * Version Ranges of Packages
 * Specification Version: 0.1
 * Status: Draft
 * License: Apache-2.0
 *
 * The part of the npm range syntax that says which versions a model accepts: exact versions,
 * `^`, `~`, comparators, `x` and `*`, hyphen ranges and `||`. The compiler has no dependency
 * for it, and reads the rules of npm, including that a prerelease is taken only when the range
 * names a prerelease of the same version.
 */

interface Version {
  main: [number, number, number];
  pre: string[];
}

type Operator = "=" | ">" | ">=" | "<" | "<=";

interface Comparator {
  op: Operator;
  version: Version;
}

const VERSION = /^v?(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?(?:\+[0-9A-Za-z.-]+)?$/;
const PARTIAL = /^v?(\d+|[xX*])(?:\.(\d+|[xX*])(?:\.(\d+|[xX*])(?:-([0-9A-Za-z.-]+))?(?:\+[0-9A-Za-z.-]+)?)?)?$/;
const TOKEN = /^(\^|~>?|>=|<=|>|<|=)?(.*)$/;

function parseVersion(text: string): Version | undefined {
  const found = VERSION.exec(text.trim());
  if (!found) return undefined;
  return { main: [Number(found[1]), Number(found[2]), Number(found[3])], pre: found[4]?.split(".") ?? [] };
}

interface Partial {
  /** The leading numbers that are written: none for `*`, two for `1.2` or `1.2.x`. */
  given: number[];
  pre: string[];
}

function parsePartial(text: string): Partial | undefined {
  const found = PARTIAL.exec(text);
  if (!found) return undefined;
  const given: number[] = [];
  for (const part of [found[1], found[2], found[3]]) {
    if (part === undefined || !/^\d+$/.test(part)) break;
    given.push(Number(part));
  }
  return { given, pre: given.length === 3 ? (found[4]?.split(".") ?? []) : [] };
}

const floor = ({ given, pre }: Partial): Version => ({
  main: [given[0] ?? 0, given[1] ?? 0, given[2] ?? 0],
  pre,
});

/** The first version past every version that starts with `given` up to the part at `index`. */
function above(given: readonly number[], index: number): Version {
  const main: [number, number, number] = [0, 0, 0];
  for (let i = 0; i < index; i++) main[i] = given[i]!;
  main[index] = given[index]! + 1;
  return { main, pre: ["0"] };
}

function comparators(token: string): Comparator[] | undefined {
  const [, op = "", rest = ""] = TOKEN.exec(token)!;
  const partial = parsePartial(rest);
  if (!partial) return undefined;
  const { given } = partial;
  const low = floor(partial);
  const from: Comparator = { op: ">=", version: low };
  const nothing: Comparator = { op: "<", version: { main: [0, 0, 0], pre: ["0"] } };

  if (given.length === 0) return op === ">" || op === "<" ? [nothing] : [];
  const last = given.length - 1;
  if (op === "^") {
    const fixed = given.findIndex((part) => part !== 0);
    return [from, { op: "<", version: above(given, fixed < 0 ? last : fixed) }];
  }
  if (op === "~" || op === "~>") return [from, { op: "<", version: above(given, Math.min(last, 1)) }];
  const whole = given.length === 3;
  if (op === ">=") return [from];
  if (op === "<") return [{ op: "<", version: low }];
  if (op === ">") return whole ? [{ op: ">", version: low }] : [{ op: ">=", version: { ...above(given, last), pre: [] } }];
  if (op === "<=") return [whole ? { op: "<=", version: low } : { op: "<", version: above(given, last) }];
  return whole ? [{ op: "=", version: low }] : [from, { op: "<", version: above(given, last) }];
}

/** The alternatives of a range, or undefined when the text is no version range. */
function parseRange(range: string): Comparator[][] | undefined {
  const sets: Comparator[][] = [];
  for (const alternative of range.split("||")) {
    const text = alternative.trim();
    const hyphen = /^(\S+)\s+-\s+(\S+)$/.exec(text);
    const tokens = hyphen
      ? [`>=${hyphen[1]}`, `<=${hyphen[2]}`]
      : text.replace(/(\^|~>?|>=|<=|>|<|=)\s+/g, "$1").split(/\s+/).filter(Boolean);
    const set: Comparator[] = [];
    for (const token of tokens) {
      const found = comparators(token);
      if (!found) return undefined;
      set.push(...found);
    }
    sets.push(set);
  }
  return sets;
}

function comparePre(a: readonly string[], b: readonly string[]): number {
  if (a.length === 0 || b.length === 0) return b.length - a.length;
  for (let i = 0; i < Math.min(a.length, b.length); i++) {
    const [x, y] = [a[i]!, b[i]!];
    if (x === y) continue;
    const [numberX, numberY] = [/^\d+$/.test(x), /^\d+$/.test(y)];
    if (numberX && numberY) return Number(x) - Number(y);
    if (numberX !== numberY) return numberX ? -1 : 1;
    return x < y ? -1 : 1;
  }
  return a.length - b.length;
}

function compare(a: Version, b: Version): number {
  for (let i = 0; i < 3; i++) {
    if (a.main[i] !== b.main[i]) return a.main[i]! - b.main[i]!;
  }
  return comparePre(a.pre, b.pre);
}

function holds(version: Version, { op, version: bound }: Comparator): boolean {
  const order = compare(version, bound);
  if (op === "=") return order === 0;
  if (op === ">") return order > 0;
  if (op === ">=") return order >= 0;
  if (op === "<") return order < 0;
  return order <= 0;
}

export function isVersionRange(range: string): boolean {
  return parseRange(range) !== undefined;
}

/**
 * Whether `version` is one that `range` accepts. Undefined when the two cannot be compared:
 * the range is a tag or a URL, or the version is not written as one.
 */
export function satisfiesRange(version: string, range: string): boolean | undefined {
  const parsed = parseVersion(version);
  const sets = parseRange(range);
  if (!parsed || !sets) return undefined;
  return sets.some(
    (set) =>
      set.every((comparator) => holds(parsed, comparator)) &&
      (parsed.pre.length === 0 ||
        set.some((c) => c.version.pre.length > 0 && c.version.main.every((part, i) => part === parsed.main[i])))
  );
}
