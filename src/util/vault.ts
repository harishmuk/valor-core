import { existsSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

/**
 * The vault. Credentials are referenced as secret://name and never live in a
 * repo. For local use the vault is a file outside every repo
 * (~/.valor/secrets.env, or VALOR_SECRETS_FILE); a hosted vault can replace it
 * behind the same two functions.
 */
let loaded: Record<string, string> | null = null;

function load(): Record<string, string> {
  if (loaded) return loaded;
  loaded = {};
  const file = process.env.VALOR_SECRETS_FILE ?? join(homedir(), '.valor', 'secrets.env');
  if (existsSync(file)) {
    for (const line of readFileSync(file, 'utf8').split('\n')) {
      const m = /^\s*([A-Za-z0-9_.-]+)\s*=\s*(.*)\s*$/.exec(line);
      if (m && !line.trim().startsWith('#')) loaded[m[1]] = m[2];
    }
  }
  return loaded;
}

/** Look up a secret by name: environment first, then the vault file. */
export function secret(name: string): string | undefined {
  return process.env[name] ?? load()[name];
}

/** Resolve a value that may be a secret://name reference. */
export function resolveSecret(value: string): string {
  if (!value.startsWith('secret://')) return value;
  const name = value.slice('secret://'.length);
  const v = secret(name);
  if (v === undefined) throw new Error(`Secret not found in vault: ${name}`);
  return v;
}

export function requireSecret(name: string): string {
  const v = secret(name);
  if (v === undefined) throw new Error(`Missing ${name}: set it in the environment or ~/.valor/secrets.env`);
  return v;
}
