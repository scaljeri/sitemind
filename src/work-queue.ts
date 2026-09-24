/** Een volle wachtrij is tijdelijke drukte, geen storing van de modelserver. */
export class QueueFullError extends Error {
  readonly code = 'fout.druk';
  constructor() { super('The server is busy. Please try again shortly.'); }
}

/** Begrens ook wachtend werk; anders verplaatst een limiet alleen het geheugenprobleem. */
export class WorkQueue {
  private active = 0;
  private waiting: { start: () => void; cancel: () => void; priority: number }[] = [];

  constructor(private readonly concurrency: number, private readonly capacity: number) {}

  /**
   * De capaciteitsgrens kijkt bewust naar het áántal wachtenden en niet naar
   * hun prioriteit: de grens is er om geheugen te begrenzen, en verdringen zou
   * een wachtende alsnog laten falen ná de toezegging.
   *
   * Dat is geen uitholling van de voorrang. De embed-batcher begrenst zichzelf
   * al op `embedConcurrency` gelijktijdige `embed()`-aanroepen, en dat is exact
   * de `concurrency` van deze wachtrij — documentbatches komen dus nooit in de
   * wachtrij terecht, hoeveel uploads er ook gelijktijdig lopen. De sortering
   * hieronder regelt de voorrang voor de gevallen die er wél in staan.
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
        // Stabiele sortering: vragen mogen vóór wachtende embed-batches van uploads.
        this.waiting.sort((a, b) => a.priority - b.priority);
        signal?.addEventListener('abort', entry.cancel, { once: true });
      }
    });
  }
}
