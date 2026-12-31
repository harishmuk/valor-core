import { ImapFlow } from 'imapflow';
import { simpleParser } from 'mailparser';
import { resolveSecret } from '../util/vault.js';
import type { DocumentRef } from '../ledger/documents.js';

interface ImapConfig {
  host: string;
  port?: number;
  secure?: boolean;
  user: string; // secret://NAME or a plain value
  password: string; // secret://NAME
}

type Keep = (f: { name: string; type?: string; bytes: Buffer; source: string }) => Promise<DocumentRef>;

/**
 * A mailbox as a source: read-only (nothing is marked, moved or deleted), one row
 * per message received in the last few days, with its attachments kept as
 * documents. Messages already read are remembered, so each is downloaded once.
 */
export class ImapMailbox {
  private seen = new Map<string, Record<string, unknown>>();
  constructor(
    private readonly source: string,
    private readonly cfg: ImapConfig,
    private readonly keep: Keep,
  ) {}

  async messages(q: { mailbox: string; sinceDays: number; from?: string; to?: string; id?: string }): Promise<Record<string, unknown>[]> {
    const client = new ImapFlow({
      host: resolveSecret(this.cfg.host),
      port: this.cfg.port ?? 993,
      secure: this.cfg.secure ?? true,
      auth: { user: resolveSecret(this.cfg.user), pass: resolveSecret(this.cfg.password) },
      logger: false,
    });
    await client.connect();
    const rows: Record<string, unknown>[] = [];
    try {
      const lock = await client.getMailboxLock(q.mailbox, { readOnly: true });
      try {
        const since = new Date(Date.now() - q.sinceDays * 864e5);
        const uidValidity = String(client.mailbox && typeof client.mailbox === 'object' ? client.mailbox.uidValidity : '');
        const uids = (await client.search({ since }, { uid: true })) || [];
        for (const uid of uids) {
          const key = `${q.mailbox}:${uidValidity}:${uid}`;
          let row = this.seen.get(key);
          if (!row) {
            const msg = await client.fetchOne(String(uid), { source: true }, { uid: true });
            if (!msg || !msg.source) continue;
            row = await this.toRow(msg.source as Buffer, uid);
            this.seen.set(key, row);
          }
          if (q.to && !(row.to as string[]).some((t) => t.toLowerCase() === q.to!.toLowerCase())) continue;
          if (q.from && String(row.from).toLowerCase() !== q.from.toLowerCase()) continue;
          if (q.id && row.id !== q.id) continue;
          rows.push(row);
        }
      } finally {
        lock.release();
      }
    } finally {
      await client.logout().catch(() => {});
    }
    return rows;
  }

  private async toRow(raw: Buffer, uid: number): Promise<Record<string, unknown>> {
    const m = await simpleParser(raw);
    const addrs = (a: unknown): string[] => {
      const list = Array.isArray(a) ? a : a ? [a] : [];
      return list.flatMap((x: { value?: { address?: string }[] }) => (x.value ?? []).map((v) => String(v.address ?? '').toLowerCase())).filter(Boolean);
    };
    const documents: DocumentRef[] = [];
    for (const att of m.attachments ?? []) {
      documents.push(await this.keep({ name: att.filename ?? 'attachment', type: att.contentType, bytes: att.content, source: `${this.source}:${m.messageId ?? uid}` }));
    }
    return {
      id: m.messageId ?? `uid-${uid}`,
      from: addrs(m.from)[0] ?? '',
      to: addrs(m.to),
      subject: m.subject ?? '',
      date: (m.date ?? new Date()).toISOString(),
      text: m.text ?? '',
      documents,
    };
  }
}
