import { createInMemoryAdapter, type DataAdapter } from "uidl-runtime";

/** The frame's data source: synthetic records to read, and a refusal for every write. */
export function readOnlyAdapter(seed: Record<string, Array<Record<string, unknown>>>): DataAdapter {
  const adapter = createInMemoryAdapter({ seed, persist: "none", latencyMs: 0, failureRate: 0 });
  const deny = async (): Promise<never> => {
    throw new Error("The synthetic preview is read-only.");
  };
  return {
    query: adapter.query.bind(adapter),
    get: adapter.get.bind(adapter),
    report: adapter.report.bind(adapter),
    create: deny,
    update: deny,
    remove: deny,
    transition: deny,
  };
}
