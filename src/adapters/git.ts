import { execFileSync } from "node:child_process";

/** Port: commits files VALOR's code wrote (records, STATE.md). Agents never write these. */
export interface GitPort {
  commit(files: string[], message: string): Promise<void>;
}

export class NoGit implements GitPort {
  async commit() {}
}

export class CliGit implements GitPort {
  constructor(private root: string, private author = "VALOR <valor@localhost>") {}
  async commit(files: string[], message: string) {
    execFileSync("git", ["add", "--", ...files], { cwd: this.root });
    execFileSync("git", ["-c", "commit.gpgsign=false", "commit", "-q", `--author=${this.author}`, "-m", message, "--", ...files], { cwd: this.root });
  }
}
