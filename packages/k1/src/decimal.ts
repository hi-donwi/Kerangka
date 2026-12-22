/**
 * Exact decimal arithmetic (spec/semantics/numbers.md, ADR-0004, ADR-0057).
 *
 * A JavaScript number stands for the decimal it prints as, so `0.1` is one tenth. Every decimal of
 * up to 15 digits is held exactly that way, and stays a plain number here. A longer one, which a
 * number would round, is a `Decimal`: an integer of any size and a scale. The arithmetic below is
 * done on integers either way, never on the binary fractions.
 */

import { K1EvaluationError } from "./types.js";

/** The most significant digits a decimal has (spec/semantics/numbers.md section 2.1). */
export const MAX_DECIMAL_DIGITS = 28;

/** The fraction digits of a quotient, or of an irrational result, that asks for no scale. */
const QUOTIENT_SCALE = 10;

/** Below this, an integer and every decimal with as many digits is exact as a number. */
const SAFE_UNITS = 1e15;

/** The largest whole exponent that is raised by multiplying, not by `Math.pow`. */
const MAX_WHOLE_EXPONENT = 1000;

const DECIMAL_TEXT = /^(-?)(\d+)(?:\.(\d+))?$/;
const NUMBER_TEXT = /^(-?)(\d+)(?:\.(\d+))?(?:e([+-]\d+))?$/;

/** A decimal with more digits than a number holds. Compare and compute with it through K1. */
export class Decimal {
  /** The value is `units / 10 ** scale`, and `units` ends in no zero that `scale` could drop. */
  constructor(
    readonly units: bigint,
    readonly scale: number
  ) {}

  /** Every digit, as the decimal travels on the wire. */
  toString(): string {
    return plainText(this.units, this.scale);
  }

  toJSON(): string {
    return this.toString();
  }

  /** The nearest number, for a caller that asks for one. It is not the same value. */
  valueOf(): number {
    return Number(this.toString());
  }
}

/** A decimal: a number when a number holds it exactly, else a `Decimal`. */
export type Numeric = number | Decimal;

export function isNumeric(value: unknown): value is Numeric {
  return typeof value === "number" || value instanceof Decimal;
}

function plainText(units: bigint, scale: number): string {
  const sign = units < 0n ? "-" : "";
  const digits = (units < 0n ? -units : units).toString().padStart(scale + 1, "0");
  return scale === 0 ? `${sign}${digits}` : `${sign}${digits.slice(0, -scale)}.${digits.slice(-scale)}`;
}

const power = (exponent: number): bigint => 10n ** BigInt(exponent);

function partsOf(value: Numeric): { units: bigint; scale: number } {
  if (value instanceof Decimal) return value;
  const [, sign, whole, fraction = "", exponent = "0"] = NUMBER_TEXT.exec(String(value))!;
  const units = BigInt(`${sign}${whole}${fraction}`);
  const scale = fraction.length - Number(exponent);
  return scale < 0 ? { units: units * power(-scale), scale: 0 } : { units, scale };
}

/** `units / divisor` as the nearest integer, and the even one of two that are as near. */
function divideHalfEven(units: bigint, divisor: bigint): bigint {
  const quotient = units / divisor;
  const twice = 2n * (units % divisor);
  const size = (twice < 0n ? -twice : twice) - (divisor < 0n ? -divisor : divisor);
  if (size < 0n || (size === 0n && quotient % 2n === 0n)) return quotient;
  return units < 0n === divisor < 0n ? quotient + 1n : quotient - 1n;
}

/** The decimal `units / 10 ** scale`, held to 28 digits, in the form that holds it exactly. */
function numeric(units: bigint, scale: number): Numeric {
  let digits = (units < 0n ? -units : units).toString();
  const excess = digits.length - MAX_DECIMAL_DIGITS;
  if (excess > 0) {
    units = divideHalfEven(units, power(excess)) * power(Math.max(0, excess - scale));
    scale = Math.max(0, scale - excess);
    digits = (units < 0n ? -units : units).toString();
  }
  let zeros = 0;
  while (zeros < scale && zeros < digits.length && digits.charCodeAt(digits.length - 1 - zeros) === 48) zeros += 1;
  if (zeros > 0) {
    units /= power(zeros);
    scale -= zeros;
  }
  if (units === 0n) return 0;
  const near = Number(plainText(units, scale));
  if (digits.length - zeros <= 15 && scale <= 290) return near;
  if (!Number.isFinite(near)) return new Decimal(units, scale);
  const held = partsOf(near);
  const [left, right] = held.scale > scale ? [held.units, units * power(held.scale - scale)] : [held.units * power(scale - held.scale), units];
  return left === right ? near : new Decimal(units, scale);
}

/**
 * The decimal a wire string names (`"150.00"`), or `undefined` when it is none: another form, or
 * more than 28 digits.
 */
export function exactDecimal(wire: string): Numeric | undefined {
  // So short a text has no more digits than a number holds: the common case, read at its cost.
  if (wire.length <= 15) return DECIMAL_TEXT.test(wire) ? Number(wire) || 0 : undefined;
  const match = DECIMAL_TEXT.exec(wire);
  if (!match) return undefined;
  const [, sign, whole = "", fraction = ""] = match;
  const digits = `${whole}${fraction.replace(/0+$/, "")}`.replace(/^0+/, "");
  if (digits.length <= 15) return Number(wire) || 0;
  if (digits.length > MAX_DECIMAL_DIGITS) return undefined;
  return numeric(BigInt(`${sign}${whole}${fraction}`), fraction.length);
}

/**
 * A number as a small integer and a scale, or `undefined` when it needs the integers above. It is
 * the common case, amounts and quantities, and it is what keeps their arithmetic fast.
 */
function smallUnits(value: Numeric): { units: number; scale: number } | undefined {
  if (typeof value !== "number") return undefined;
  if (Number.isInteger(value)) return Math.abs(value) < SAFE_UNITS ? { units: value, scale: 0 } : undefined;
  for (let scale = 1, factor = 10; scale <= 6; scale += 1, factor *= 10) {
    const units = Math.round(value * factor);
    // The division is correctly rounded, so this holds only for the decimal the number prints as.
    if (Math.abs(units) < SAFE_UNITS && units / factor === value) return { units, scale };
  }
  return undefined;
}

const POWERS = Array.from({ length: 23 }, (_, exponent) => 10 ** exponent);

function sum(a: Numeric, b: Numeric, sign: 1 | -1): Numeric {
  const x = smallUnits(a);
  const y = x && smallUnits(b);
  if (x && y) {
    const scale = Math.max(x.scale, y.scale);
    const units = x.units * POWERS[scale - x.scale]! + sign * y.units * POWERS[scale - y.scale]!;
    const largest = Math.max(Math.abs(x.units * POWERS[scale - x.scale]!), Math.abs(y.units * POWERS[scale - y.scale]!));
    if (largest < SAFE_UNITS && Math.abs(units) < SAFE_UNITS) return units / POWERS[scale]! || 0;
  }
  const [p, q] = [partsOf(a), partsOf(b)];
  const scale = Math.max(p.scale, q.scale);
  return numeric(p.units * power(scale - p.scale) + BigInt(sign) * q.units * power(scale - q.scale), scale);
}

/** Neither infinite nor not-a-number: those follow the rules of numbers, being no decimal. */
const finite = (a: Numeric, b: Numeric = 0): boolean =>
  (typeof a !== "number" || Number.isFinite(a)) && (typeof b !== "number" || Number.isFinite(b));

/** Negative, zero, or positive as `a` is less than, equal to, or greater than `b`; NaN when neither. */
export function compareNumeric(a: Numeric, b: Numeric): number {
  if (typeof a === "number" && typeof b === "number") return a < b ? -1 : a > b ? 1 : a === b ? 0 : Number.NaN;
  if (!finite(a, b)) return compareNumeric(Number(a), Number(b));
  const [p, q] = [partsOf(a), partsOf(b)];
  const scale = Math.max(p.scale, q.scale);
  const [left, right] = [p.units * power(scale - p.scale), q.units * power(scale - q.scale)];
  return left < right ? -1 : left > right ? 1 : 0;
}

/** Whether two values are the same, a decimal by its value and anything else by identity. */
export function sameScalar(a: unknown, b: unknown): boolean {
  return a === b || (isNumeric(a) && isNumeric(b) && compareNumeric(a, b) === 0);
}

/** A decimal in full, rounded HALF_EVEN and padded to `scale` when one is given: `300` to `"300.00"`. */
export function decimalText(value: Numeric, scale?: number): string {
  if (!finite(value)) return String(value);
  const exact = partsOf(scale === undefined ? value : DecimalMath.round(value, scale));
  return plainText(exact.units * power(Math.max(0, (scale ?? 0) - exact.scale)), Math.max(exact.scale, scale ?? 0));
}

/**
 * `value` as plain JSON data, with every `Decimal` in it as its wire string. Anything that holds
 * none comes back as it is, not as a copy.
 */
export function withoutDecimals<T>(value: T): T {
  if (value === null || typeof value !== "object") return value;
  if (value instanceof Decimal) return value.toString() as T;
  if (Array.isArray(value)) {
    let copy: unknown[] | undefined;
    for (let index = 0; index < value.length; index += 1) {
      if (value[index] === null || typeof value[index] !== "object") continue;
      const entry = withoutDecimals(value[index]);
      if (entry !== value[index]) (copy ??= [...value])[index] = entry;
    }
    return (copy ?? value) as T;
  }
  const prototype = Object.getPrototypeOf(value);
  if (prototype !== Object.prototype && prototype !== null) return value;
  let copy: Record<string, unknown> | undefined;
  for (const name of Object.keys(value)) {
    const held = (value as Record<string, unknown>)[name];
    if (held === null || typeof held !== "object") continue;
    const entry = withoutDecimals(held);
    if (entry !== held) (copy ??= { ...value } as Record<string, unknown>)[name] = entry;
  }
  return (copy ?? value) as T;
}

/** The arithmetic K1's operators and functions are defined by. */
export class DecimalMath {
  /** The nearest value with `decimals` fraction digits, HALF_EVEN; a negative one rounds to tens. */
  static round(value: Numeric, decimals = 0): Numeric {
    if (!finite(value) || Number.isNaN(decimals)) return Number(value);
    const places = Math.trunc(decimals);
    const { units, scale } = partsOf(value);
    if (places >= scale) return value;
    // Rounding to more places than there are digits leaves nothing.
    if (scale - places > units.toString().length + 1) return 0;
    const rounded = divideHalfEven(units, power(scale - places));
    return places >= 0 ? numeric(rounded, places) : numeric(rounded * power(-places), 0);
  }

  static add(a: Numeric, b: Numeric): Numeric {
    return finite(a, b) ? sum(a, b, 1) : Number(a) + Number(b);
  }

  static sub(a: Numeric, b: Numeric): Numeric {
    return finite(a, b) ? sum(a, b, -1) : Number(a) - Number(b);
  }

  static mul(a: Numeric, b: Numeric): Numeric {
    if (!finite(a, b)) return Number(a) * Number(b);
    const x = smallUnits(a);
    const y = x && smallUnits(b);
    if (x && y) {
      const units = x.units * y.units;
      if (Math.abs(units) < SAFE_UNITS) return units / POWERS[x.scale + y.scale]! || 0;
    }
    const [p, q] = [partsOf(a), partsOf(b)];
    return numeric(p.units * q.units, p.scale + q.scale);
  }

  /** The quotient to ten fraction digits, or to four more than either operand has if that is more. */
  static div(a: Numeric, b: Numeric): Numeric {
    if (b === 0) {
      throw new K1EvaluationError("Division by zero", "DIVISION_BY_ZERO");
    }
    if (!finite(a, b)) return Number(a) / Number(b);
    const [p, q] = [partsOf(a), partsOf(b)];
    const scale = Math.max(QUOTIENT_SCALE, p.scale + 4, q.scale + 4);
    return numeric(divideHalfEven(p.units * power(scale + q.scale - p.scale), q.units), scale);
  }

  /** The remainder, with the sign of the dividend. */
  static mod(a: Numeric, b: Numeric): Numeric {
    if (b === 0) {
      throw new K1EvaluationError("Modulo by zero", "MODULO_BY_ZERO");
    }
    if (!finite(a, b)) return Number(a) % Number(b);
    const [p, q] = [partsOf(a), partsOf(b)];
    const scale = Math.max(p.scale, q.scale);
    return numeric((p.units * power(scale - p.scale)) % (q.units * power(scale - q.scale)), scale);
  }

  static negate(value: Numeric): Numeric {
    return typeof value === "number" ? -value : new Decimal(-value.units, value.scale);
  }

  static abs(value: Numeric): Numeric {
    return typeof value === "number" ? Math.abs(value) : value.units < 0n ? DecimalMath.negate(value) : value;
  }

  static floor(value: Numeric): Numeric {
    if (typeof value === "number") return Math.floor(value);
    const unit = power(value.scale);
    return numeric(value.units / unit - (value.units < 0n && value.units % unit !== 0n ? 1n : 0n), 0);
  }

  static ceil(value: Numeric): Numeric {
    return typeof value === "number" ? Math.ceil(value) : DecimalMath.negate(DecimalMath.floor(DecimalMath.negate(value)));
  }

  static min(a: Numeric, b: Numeric): Numeric {
    return finite(a, b) ? (compareNumeric(b, a) < 0 ? b : a) : Math.min(Number(a), Number(b));
  }

  static max(a: Numeric, b: Numeric): Numeric {
    return finite(a, b) ? (compareNumeric(b, a) > 0 ? b : a) : Math.max(Number(a), Number(b));
  }

  /** A whole power is exact, to 28 digits; any other has no exact decimal and is `approximate`. */
  static pow(base: Numeric, exponent: Numeric): Numeric {
    if (finite(base) && typeof exponent === "number" && Number.isInteger(exponent) && exponent >= 0 && exponent <= MAX_WHOLE_EXPONENT) {
      const { units, scale } = partsOf(base);
      return numeric(units ** BigInt(exponent), scale * exponent);
    }
    return DecimalMath.approximate(Math.pow(Number(base), Number(exponent)));
  }

  /** A result that has no exact decimal, such as a root or a logarithm, to ten fraction digits. */
  static approximate(value: number): Numeric {
    return DecimalMath.round(value, QUOTIENT_SCALE);
  }
}
