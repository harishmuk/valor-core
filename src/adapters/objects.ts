import { mkdirSync, readFileSync, writeFileSync, existsSync } from "node:fs";
import { join } from "node:path";
import { sha256 } from "../util/ids.js";

/**
 * Port: large or binary files (attachments, evidence, snapshots). Git keeps only a pointer with the hash.
 * Reference adapter for Google is Cloud Storage with versioning; it ships with the deployment layer.
 */
export interface ObjectStore {
  put(data: Buffer, contentType?: string): Promise<{ ref: string; sha256: string }>;
  get(ref: string): Promise<Buffer>;
}

export class LocalObjectStore implements ObjectStore {
  constructor(private dir: string) {
    mkdirSync(dir, { recursive: true });
  }
  async put(data: Buffer) {
    const h = sha256(data);
    const p = join(this.dir, h);
    if (!existsSync(p)) writeFileSync(p, data);
    return { ref: `object://${h}`, sha256: h };
  }
  async get(ref: string) {
    return readFileSync(join(this.dir, ref.replace(/^object:\/\//, "")));
  }
}
