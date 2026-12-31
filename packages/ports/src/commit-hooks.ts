/**
 * What waits for a transaction to be stored, such as the delivery of an event published in it.
 * License: Apache-2.0
 */

import { createAsyncContext } from "./async-context.js";

interface OpenTransaction {
  readonly parent?: OpenTransaction;
  readonly waiting: (() => Promise<void>)[];
  over: boolean;
}

const shared = new WeakMap<object, CommitHooks>();

/** The transactions of one store, and what is to happen once they are committed. */
export class CommitHooks {
  private readonly context = createAsyncContext<OpenTransaction>();

  /** The hooks of one connection, because stores that share a connection share its transaction. */
  static of(connection: object): CommitHooks {
    let hooks = shared.get(connection);
    if (!hooks) shared.set(connection, (hooks = new CommitHooks()));
    return hooks;
  }

  /** Runs `work` once the transaction around the caller is committed. Without one it runs at once. */
  async afterCommit(work: () => Promise<void>): Promise<void> {
    const open = this.open();
    if (open) open.waiting.push(work);
    else await work();
  }

  /**
   * Runs a transaction, and then what came to wait for it. The work of a nested one waits for the
   * outermost, and the work of one that fails is dropped.
   */
  async transaction<R>(run: () => Promise<R>, explicitNested = false): Promise<R> {
    const parent = this.open();
    if (parent && !this.context.native && !explicitNested) {
      throw new Error("Overlapping CommitHooks.transaction() calls require AsyncLocalStorage in this runtime.");
    }
    const own: OpenTransaction = { parent, waiting: [], over: false };
    let result: R;
    try {
      result = await this.context.run(own, run);
    } finally {
      own.over = true;
    }
    if (parent) parent.waiting.push(...own.waiting);
    else for (const work of own.waiting) await work();
    return result;
  }

  private open(): OpenTransaction | undefined {
    let open = this.context.getStore();
    while (open?.over) open = open.parent;
    return open;
  }
}
