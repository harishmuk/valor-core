/**
 * Port: where VALOR's own read-only source credentials live. The workspace only ever holds
 * references such as secret://crm. Agents never receive these values.
 * Reference adapter for Google is Secret Manager; it ships with the deployment layer.
 */
export interface SecretStore {
  get(ref: string): Promise<string>;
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
}
