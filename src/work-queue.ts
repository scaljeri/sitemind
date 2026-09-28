/** A full queue is temporary busyness, not an outage of the model server. */
export class QueueFullError extends Error {
  readonly code = 'error.busy';
  constructor() { super('The server is busy. Please try again shortly.'); }
}

/** Bound waiting work too; otherwise a limit only moves the memory problem around. */
export class WorkQueue {
  private active = 0;
  private waiting: { start: () => void; cancel: () => void; priority: number }[] = [];

  constructor(private readonly concurrency: number, private readonly capacity: number) {}

  /**
   * The capacity limit deliberately looks at the number of waiters and not at
   * their priority: the limit is there to bound memory, and displacing someone
   * would still let a waiter fail after it had been promised a slot.
   *
   * That does not hollow out the priority. The embed batcher keeps one slot
   * of this queue's `concurrency` free while questions are coming in
   * (`documentSlots`), so document batches never end up in the queue and such
   * a question finds a free slot. Priority alone could not arrange that: it
   * only reorders waiters, and with every slot held by a batch the question
   * waited for a whole batch. The sort below arranges the priority for the
   * cases that do end up in it — among them the first question after a quiet
   * spell, which takes the slot of the first batch to finish.
   */
  run<T>(work: () => Promise<T>, signal?: AbortSignal, priority = 0): Promise<T> {
    signal?.throwIfAborted();
    if (this.active >= this.concurrency && this.waiting.length >= this.capacity) {
      return Promise.reject(new QueueFullError());
    }
    return new Promise<T>((resolve, reject) => {
      const entry = {
        priority,
        cancel: () => {
          const at = this.waiting.indexOf(entry);
          if (at !== -1) this.waiting.splice(at, 1);
          reject(signal?.reason);
        },
        start: () => {
          signal?.removeEventListener('abort', entry.cancel);
          this.active++;
          Promise.resolve().then(() => {
            signal?.throwIfAborted();
            return work();
          }).then(resolve, reject).finally(() => {
            this.active--;
            this.waiting.shift()?.start();
          });
        },
      };
      if (this.active < this.concurrency) entry.start();
      else {
        this.waiting.push(entry);
        // Stable sort: questions may go before waiting embed batches from uploads.
        this.waiting.sort((a, b) => a.priority - b.priority);
        signal?.addEventListener('abort', entry.cancel, { once: true });
      }
    });
  }
}
