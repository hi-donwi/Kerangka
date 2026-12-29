/**
 * Keeps the work of one transaction apart from everything else on the same connection.
 * Specification Version: 0.2
 * Status: Draft
 * License: Apache-2.0
 */

import { createAsyncContext } from "./async-context.js";

/** An open transaction, or one nested in another. */
export interface TransactionScope {
  readonly parent?: TransactionScope;
  /** 0 for a transaction, 1 for one nested in it, and so on. */
  readonly depth: number;
  /** Whether it was committed or rolled back. */
  readonly over: boolean;
}

/**
 * A database connection runs one transaction at a time, and every statement sent to it while one
 * is open belongs to that transaction. A server sends the statements of many requests to one
 * connection, so without a gate a request's write lands in another request's transaction: it is
 * reported as stored, and it is gone when that other transaction rolls back.
 *
 * Work done inside the transaction's callback passes at once. Any other work waits until the
 * transaction is over. A transaction started inside another is nested in it, and while the inner
 * one is open the outer one's own work waits too, so an inner rollback undoes only what the inner
 * one did.
 */
export class TransactionGate {
  private readonly context = createAsyncContext<TransactionScope>();
  private readonly endings = new WeakMap<TransactionScope, Promise<void>>();
  private innermost: TransactionScope | undefined;

  /**
   * Runs `work` once it may use the connection. Nothing is awaited between the check and the
   * work, so work that awaits nothing itself cannot find a transaction started halfway.
   *
   * @param bound The transaction the caller was handed, when it was handed one. Work for a
   *   transaction that is over is refused, because it would be stored outside of it.
   */
  async enter<R>(work: () => R | Promise<R>, bound?: TransactionScope): Promise<R> {
    while (this.innermost !== this.callersScope(bound)) await this.innermostEnds();
    return work();
  }

  /** Runs `work` as a transaction, nested when the caller is already in one. */
  async transaction<R>(work: (scope: TransactionScope) => Promise<R>, bound?: TransactionScope): Promise<R> {
    while (this.innermost !== this.callersScope(bound)) await this.innermostEnds();
    const parent = this.innermost;
    const scope = { parent, depth: parent ? parent.depth + 1 : 0, over: false };
    let end!: () => void;
    this.endings.set(scope, new Promise<void>((resolve) => { end = resolve; }));
    this.innermost = scope;
    try {
      return await this.context.run(scope, () => work(scope));
    } finally {
      scope.over = true;
      this.innermost = parent;
      end();
    }
  }

  private innermostEnds(): Promise<void> | undefined {
    return this.innermost && this.endings.get(this.innermost);
  }

  /** The open transaction the caller is in. Work left running after a transaction is in none. */
  private callersScope(bound: TransactionScope | undefined): TransactionScope | undefined {
    if (bound?.over) throw new Error("The transaction is over, and its store cannot be used any more.");
    if (!bound && !this.context.native && this.innermost) {
      throw new Error("Ambient TransactionGate calls require AsyncLocalStorage or an explicit transaction handle.");
    }
    let scope = bound ?? this.context.getStore();
    while (scope?.over) scope = scope.parent;
    return scope;
  }
}
