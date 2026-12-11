import { Authz } from '../ledger/gatekeeper.js';
import { Access } from '../defs/schemas.js';
import { personMay } from '../defs/loader.js';

/** Authz from each workspace's access.yaml: who may approve, review, correct or start work. */
export class WorkspaceAuthz implements Authz {
  private readonly access = new Map<string, () => Access>();
  register(workspace: string, access: () => Access): void {
    this.access.set(workspace, access);
  }
  personMay(workspace: string, person: string, permission: string): boolean {
    const a = this.access.get(workspace)?.();
    return !!a && personMay(a, person, permission);
  }
}
