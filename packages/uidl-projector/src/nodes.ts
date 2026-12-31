/** A walk over the nodes of a compiled screen. */

export type UiNode = { id?: string; type?: string; props?: Record<string, unknown>; children?: UiNode[] };

export function mapNodes(node: UiNode, change: (node: UiNode) => UiNode): UiNode {
  const next = change(node);
  return next.children ? { ...next, children: next.children.map((child) => mapNodes(child, change)) } : next;
}
