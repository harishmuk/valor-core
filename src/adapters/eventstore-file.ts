import { appendFileSync, closeSync, existsSync, mkdirSync, openSync, readFileSync, rmSync, statSync, writeSync, fsyncSync } from "node:fs";
import { dirname } from "node:path";
import { newId } from "../util/ids.js";
import { ConcurrencyError, type EventStore, type NewEvent, type VEvent } from "../ledger/events.js";

/**
 * Append-only JSON Lines file. The default for a workspace run from Claude Code or Codex: no database needed.
 * A lock file makes appends atomic across processes; the expected-seq check makes claims atomic.
 */
export class FileEventStore implements EventStore {
  constructor(private path: string, private now: () => Date = () => new Date()) {
    mkdirSync(dirname(path), { recursive: true });
  }
  private readAll(): VEvent[] {
    if (!existsSync(this.path)) return [];
    return readFileSync(this.path, "utf8")
      .split("\n")
      .filter(Boolean)
      .map((l) => JSON.parse(l) as VEvent);
  }
  async read(afterSeq = 0) {
    return this.readAll().filter((e) => e.seq > afterSeq);
  }
  async lastSeq() {
    const all = this.readAll();
    return all.length ? all[all.length - 1].seq : 0;
  }
  private lock(): () => void {
    const lockPath = this.path + ".lock";
    const deadline = Date.now() + 10_000;
    for (;;) {
      try {
        const fd = openSync(lockPath, "wx");
        writeSync(fd, String(process.pid));
        closeSync(fd);
        return () => rmSync(lockPath, { force: true });
      } catch (err: any) {
        if (err.code !== "EEXIST") throw err;
        // stale lock (older than 30s) is broken
        try {
          if (Date.now() - statSync(lockPath).mtimeMs > 30_000) rmSync(lockPath, { force: true });
        } catch {}
        if (Date.now() > deadline) throw new Error(`event log is locked: ${lockPath}`);
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 20);
      }
    }
  }
  async append(evs: NewEvent[], expected?: number) {
    const unlock = this.lock();
    try {
      const last = await this.lastSeq();
      if (expected !== undefined && expected !== last) throw new ConcurrencyError(expected, last);
      const at = this.now().toISOString();
      const out = evs.map((e, i) => ({ ...e, seq: last + i + 1, id: newId("E"), at: e.at ?? at }) as VEvent);
      const fd = openSync(this.path, "a");
      try {
        writeSync(fd, out.map((e) => JSON.stringify(e)).join("\n") + "\n");
        fsyncSync(fd);
      } finally {
        closeSync(fd);
      }
      return out;
    } finally {
      unlock();
    }
  }
}
export { appendFileSync };
