import type { TraceEvent, TraceProviderCall, TraceWrite } from './trace.ts'

/**
 * Collects what happened during one checkout run, in the order the application
 * performed it.
 *
 * Sequence numbers are assigned here, per list, starting at 1. They are the
 * authoritative order for the trace: virtual timestamps tie often (several
 * writes happen at 0ms or 670ms), so `seq` is what makes ordering explicit.
 */
export class Recorder {
  private events: TraceEvent[] = []
  private writes: TraceWrite[] = []
  private calls: TraceProviderCall[] = []

  event(atMs: number, kind: string, detail: string): void {
    this.events.push({ seq: this.events.length + 1, atMs, kind, detail })
  }

  write(atMs: number, table: string, action: TraceWrite['action'], key: string): void {
    this.writes.push({ seq: this.writes.length + 1, atMs, table, action, key })
  }

  startProviderCall(call: Omit<TraceProviderCall, 'response'>): void {
    this.calls.push({ ...call, response: null })
  }

  finishProviderCall(callId: string, response: NonNullable<TraceProviderCall['response']>): void {
    const call = this.calls.find((entry) => entry.callId === callId)
    if (!call) throw new Error(`Unknown provider call ${callId}`)
    call.response = response
  }

  snapshot(): { events: TraceEvent[]; writes: TraceWrite[]; calls: TraceProviderCall[] } {
    return {
      events: this.events.map((event) => ({ ...event })),
      writes: this.writes.map((write) => ({ ...write })),
      calls: this.calls.map((call) => ({
        ...call,
        request: { ...call.request },
        response: call.response ? { ...call.response } : null,
      })),
    }
  }
}
