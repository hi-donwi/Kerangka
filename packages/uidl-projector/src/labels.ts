/** Words for people, made from the model's names. The model has no field or entity labels. */

import type { LocalizedText } from "uidl-runtime/recipes";

/** `unitPrice` reads "Unit price": sentence case, with acronyms such as `VAT` left as written. */
export const humanize = (name: string): string =>
  name
    .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
    .replace(/[-_]+/g, " ")
    .split(" ")
    .map((word, index) => (index > 0 && /^[A-Z][a-z0-9]*$/.test(word) ? word.toLowerCase() : word))
    .join(" ")
    .replace(/^./, (c) => c.toUpperCase());

/** A label inside a sentence: "Purchase order" reads "purchase order", "VAT rate" stays. */
export const inSentence = (label: string): string =>
  /^[A-Z](?![A-Z])/.test(label) ? label.charAt(0).toLowerCase() + label.slice(1) : label;

export const both = (text: string): LocalizedText => ({ id: text, en: text });
