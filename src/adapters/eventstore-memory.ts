import { newId } from "../util/ids.js";
import { ConcurrencyError, type EventStore, type NewEvent, type VEvent } from "../ledger/events.js";

export class MemoryEventStore implements EventStore {
  private events: VEvent[] = [];
  constructor(private now: () => Date = () => new Date()) {}
  async read(afterSeq = 0) {
    return this.events.filter((e) => e.seq > afterSeq);
  }
  async lastSeq() {
    return this.events.length ? this.events[this.events.length - 1].seq : 0;
  }
  async append(evs: NewEvent[], expected?: number) {
    const last = await this.lastSeq();
    if (expected !== undefined && expected !== last) throw new ConcurrencyError(expected, last);
    const at = this.now().toISOString();
    const out = evs.map((e, i) => ({ ...e, seq: last + i + 1, id: newId("E"), at: e.at ?? at }) as VEvent);
    this.events.push(...out);
    return out;
  }
}
