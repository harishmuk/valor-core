import { execFileSync } from "node:child_process";
import { relative } from "node:path";
import type { CorrectionDef, WorkspaceConfig } from "../workspace/schema.js";

export type AuthResult = { status: "verified"; principal: string } | { status: "pending"; reason: string } | { status: "rejected"; reason: string };

/**
 * Port: proves who wrote a correction. Only a correction authenticated as the goal owner can approve,
 * so an agent session can write the file but can never make it count.
 */
export interface Authenticator {
  verify(def: CorrectionDef, file: string, root: string, config: WorkspaceConfig): Promise<AuthResult>;
}

export interface ChatVerifier {
  /** Confirms that chat message `ref` exists and was sent from one of `chatIds`. */
  verify(ref: string, chatIds: string[]): Promise<boolean>;
}

export class DefaultAuthenticator implements Authenticator {
  constructor(private chat?: ChatVerifier) {}

  async verify(def: CorrectionDef, file: string, root: string, config: WorkspaceConfig): Promise<AuthResult> {
    const owner = config.owners[def.author];
    if (!owner) return { status: "rejected", reason: `author "${def.author}" is not an owner` };
    const method = def.authenticated_by.method;
    if (method === "none") return { status: "rejected", reason: "not authenticated" };
    if (!config.auth.methods.includes(method)) return { status: "rejected", reason: `method ${method} is not enabled in valor.yaml auth.methods` };
    if (method === "local-cli") {
      return config.auth.local_cli_principal === def.author
        ? { status: "verified", principal: def.author }
        : { status: "rejected", reason: "local-cli approvals are not enabled for this author" };
    }
    if (method === "chat") {
      if (!this.chat) return { status: "pending", reason: "no chat verifier configured" };
      if (!def.authenticated_by.ref) return { status: "rejected", reason: "chat approval must cite the message id" };
      return (await this.chat.verify(def.authenticated_by.ref, owner.chat_ids))
        ? { status: "verified", principal: def.author }
        : { status: "rejected", reason: "chat message not found or not from the owner" };
    }
    // git-signature: the commit that added this file must carry a good signature from one of the owner's keys
    const rel = relative(root, file);
    let commit = "";
    try {
      commit = execFileSync("git", ["log", "--diff-filter=A", "--format=%H", "-1", "--", rel], { cwd: root, encoding: "utf8" }).trim();
    } catch {
      return { status: "pending", reason: "not a git repository" };
    }
    if (!commit) return { status: "pending", reason: "correction not committed yet" };
    let out = "";
    try {
      out = execFileSync("git", ["verify-commit", "--raw", commit], { cwd: root, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
    } catch (e: any) {
      out = String(e.stderr ?? "");
      if (!/GOODSIG|VALIDSIG/.test(out)) return { status: "rejected", reason: `commit ${commit.slice(0, 8)} is not signed by a known key` };
    }
    const keys = owner.signing_keys.map((k) => k.replace(/\s/g, "").toUpperCase());
    const fps = [...out.matchAll(/(?:VALIDSIG|GOODSIG)\s+([0-9A-Fa-f]+)/g)].map((m) => m[1].toUpperCase());
    if (fps.some((fp) => keys.some((k) => fp.endsWith(k) || k.endsWith(fp))))
      return { status: "verified", principal: def.author };
    return { status: "rejected", reason: `commit ${commit.slice(0, 8)} is signed, but not with ${def.author}'s key` };
  }
}

/** For tests: accepts any owner-authored correction whose method is not "none". */
export class TrustingAuthenticator implements Authenticator {
  async verify(def: CorrectionDef, _f: string, _r: string, config: WorkspaceConfig): Promise<AuthResult> {
    if (!config.owners[def.author]) return { status: "rejected", reason: `author "${def.author}" is not an owner` };
    if (def.authenticated_by.method === "none") return { status: "rejected", reason: "not authenticated" };
    return { status: "verified", principal: def.author };
  }
}
