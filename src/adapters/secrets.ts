import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
/**
 * Port: where VALOR's own read-only source credentials live. The workspace only ever holds
 * references such as secret://crm. Agents never receive these values.
 * Reference adapter for Google is Secret Manager; it ships with the deployment layer.
 */
export interface SecretStore {
  get(ref: string): Promise<string>;
  /** stores a new value (a new version where the store keeps versions); absent on stores VALOR cannot write */
  set?(ref: string, value: string): Promise<void>;
}

const name = (ref: string) => ref.replace(/^secret:\/\//, "");

/** Reads VALOR_SECRET_<NAME> from the environment (NAME upper-cased, non-alphanumerics as _). */
export class EnvSecretStore implements SecretStore {
  constructor(private prefix = "VALOR_SECRET_") {}
  async get(ref: string) {
    const key = this.prefix + name(ref).toUpperCase().replace(/[^A-Z0-9]/g, "_");
    const v = process.env[key];
    if (v == null) throw new Error(`secret ${ref} not set (expected env ${key})`);
    return v;
  }
}

export class MemorySecretStore implements SecretStore {
  constructor(private values: Record<string, string> = {}) {}
  async get(ref: string) {
    const v = this.values[name(ref)];
    if (v == null) throw new Error(`secret ${ref} not set`);
    return v;
  }
  async set(ref: string, value: string) {
    this.values[name(ref)] = value;
  }
}

/**
 * Secrets in one JSON file on this machine (default .valor/secrets.json, never committed: .valor is ignored),
 * readable only by its owner. For a workspace run from one laptop; a hosted loop uses Secret Manager.
 */
export class FileSecretStore implements SecretStore {
  constructor(private file: string) {}
  private read(): Record<string, string> {
    return existsSync(this.file) ? JSON.parse(readFileSync(this.file, "utf8")) : {};
  }
  async get(ref: string) {
    const v = this.read()[name(ref)];
    if (v == null) throw new Error(`secret ${ref} not set in ${this.file}`);
    return v;
  }
  async set(ref: string, value: string) {
    const all = { ...this.read(), [name(ref)]: value };
    mkdirSync(dirname(this.file), { recursive: true });
    writeFileSync(this.file, JSON.stringify(all, null, 2), { mode: 0o600 });
    chmodSync(this.file, 0o600);
  }
}
