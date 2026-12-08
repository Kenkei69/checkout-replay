/**
 * A controllable virtual clock.
 *
 * Every delay in the checkout, the retry and the simulated provider runs on this
 * scheduler instead of real timers, so a scenario is reproducible to the
 * millisecond and finishes instantly. `runUntil` is the only thing that moves
 * time forward, which is exactly the knob the scenarios turn.
 */
type Timer = {
  id: number
  at: number
  fn: () => void
  cancelled: boolean
}

export class VirtualScheduler {
  private current = 0
  private nextId = 1
  private timers: Timer[] = []

  now(): number {
    return this.current
  }

  setTimeout(fn: () => void, delayMs: number): number {
    const timer: Timer = {
      id: this.nextId,
      at: this.current + Math.max(0, delayMs),
      fn,
      cancelled: false,
    }
    this.nextId += 1
    this.timers.push(timer)
    return timer.id
  }

  clearTimeout(id: number): void {
    const timer = this.timers.find((candidate) => candidate.id === id)
    if (timer) timer.cancelled = true
  }

  sleep(delayMs: number): Promise<void> {
    return new Promise((resolve) => {
      this.setTimeout(resolve, delayMs)
    })
  }

  /** Fires every timer due up to `targetMs`, in time order, then stops. */
  async runUntil(targetMs: number): Promise<void> {
    await flushMicrotasks()

    for (;;) {
      const due = this.timers
        .filter((timer) => !timer.cancelled && timer.at <= targetMs)
        .sort((left, right) => left.at - right.at || left.id - right.id)[0]

      if (!due) break

      this.timers = this.timers.filter((timer) => timer !== due)
      this.current = due.at
      due.fn()
      await flushMicrotasks()
    }

    this.current = Math.max(this.current, targetMs)
  }
}

/**
 * Promise continuations are microtasks: after a timer fires, give the checkout,
 * provider and retry chains enough turns to schedule their next timer.
 */
async function flushMicrotasks(): Promise<void> {
  for (let turn = 0; turn < 10; turn += 1) {
    await Promise.resolve()
  }
}
