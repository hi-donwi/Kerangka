/**
 * Kerangka K1 Expression Printer
 * Specification Version: 0.1
 * Status: Draft
 * License: Apache-2.0
 *
 * The inverse of the parser: the infix text of an AST, with only the parentheses it needs.
 * A parenthesis costs nesting depth when the text is parsed again, so none is added for looks.
 */

import { ExprNode } from "./types.js";

const PRECEDENCE: Record<string, number> = {
  "||": 1,
  "&&": 2,
  "==": 3,
  "!=": 3,
  "<": 4,
  "<=": 4,
  ">": 4,
  ">=": 4,
  "+": 5,
  "-": 5,
  "*": 6,
  "/": 6,
  "%": 6,
};
const UNARY = 7;
const PRIMARY = 8;

export function printExpression(node: ExprNode): string {
  return print(node).text;
}

function print(node: ExprNode): { text: string; level: number } {
  if ("literal" in node) return { text: printLiteral(node.literal), level: PRIMARY };
  if ("$bind" in node) return { text: node.$bind, level: PRIMARY };

  const { $expr: op, args } = node;
  const [first, second] = args;
  if (args.length === 1 && (op === "!" || op === "-") && first) {
    return { text: `${op}${wrap(first, UNARY)}`, level: UNARY };
  }
  const level = PRECEDENCE[op];
  if (level !== undefined && args.length === 2 && first && second) {
    // Operators group to the left, so the right side needs parentheses at its own level too.
    return { text: `${wrap(first, level)} ${op} ${wrap(second, level + 1)}`, level };
  }
  return { text: `${op}(${args.map(printExpression).join(", ")})`, level: PRIMARY };
}

function wrap(node: ExprNode, minimum: number): string {
  const printed = print(node);
  return printed.level < minimum ? `(${printed.text})` : printed.text;
}

function printLiteral(value: string | number | boolean | null): string {
  if (typeof value === "string") {
    return `'${value.replace(/[\\'\u0000-\u001f]/g, escapeCharacter)}'`;
  }
  if (typeof value === "number") return plainNumber(value);
  return String(value);
}

function escapeCharacter(ch: string): string {
  if (ch === "\\" || ch === "'") return `\\${ch}`;
  return `\\u${ch.charCodeAt(0).toString(16).padStart(4, "0")}`;
}

/** The lexer reads no exponent, so a very large or very small number is written out. */
function plainNumber(value: number): string {
  const text = String(value);
  const match = /^(-?)(\d)(?:\.(\d+))?e([+-]\d+)$/.exec(text);
  if (!match) return text;
  const [, sign, head, tail = "", exponent] = match;
  const digits = `${head}${tail}`;
  const point = 1 + Number(exponent);
  if (point <= 0) return `${sign}0.${"0".repeat(-point)}${digits}`;
  return `${sign}${digits}${"0".repeat(Math.max(0, point - digits.length))}`;
}
