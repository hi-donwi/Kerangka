/** How a step or action that takes something away is named and drawn. */

import type { LocalizedText } from "uidl-runtime/recipes";
import { humanize, inSentence } from "./labels.js";

/** The first word of a transition or action name that says it undoes or removes something. */
const DESTRUCTIVE = /^(cancel|void|reject|delete|remove|archive|revoke|terminate|batal|batalkan|tolak|hapus)(?![a-z])/;

export const isDestructive = (name: string): boolean => DESTRUCTIVE.test(name);

/**
 * What the button of a step says. A form already has a "Cancel" button that discards the input, so
 * a step of that name says what it cancels.
 */
export function stepLabel(name: string, record: string, lang: "id" | "en"): LocalizedText {
  const words = humanize(name);
  const clashes = words === (lang === "id" ? "Batal" : "Cancel");
  const text = clashes ? `${words} ${inSentence(humanize(record))}` : words;
  return { id: text, en: text };
}

/** The question a destructive action asks before it runs; the model does not say whether it can be undone. */
export function askFirst(label: string): { title: LocalizedText; content: LocalizedText } {
  return {
    title: { id: label, en: label },
    content: { id: `Jalankan "${label}" pada data ini?`, en: `Run "${label}" on this record?` },
  };
}

type Node = { id?: string; props?: Record<string, unknown>; children?: Node[] };

/**
 * Draws the destructive steps of a compiled form as such. The recipe's own `danger` flag would
 * also move them first, which would override the order the view or the model lists them in.
 */
export function withDangerSteps<T extends { root: unknown }>(document: T): T {
  const visit = (node: Node): Node => {
    const name = node.id?.startsWith("transition-") ? node.id.slice("transition-".length) : undefined;
    const styled = name !== undefined && isDestructive(name) ? { ...node, props: { ...node.props, variant: "danger" } } : node;
    return styled.children ? { ...styled, children: styled.children.map(visit) } : styled;
  };
  return { ...document, root: visit(document.root as Node) };
}
