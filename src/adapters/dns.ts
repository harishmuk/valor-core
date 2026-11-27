import { Resolver } from "node:dns/promises";
import type { Connector } from "../engine/sources.js";

/** The lookups the DNS connector needs; tests pass a fake. */
export interface DnsLookup {
  txt(name: string): Promise<string[]>;
  mx(name: string): Promise<string[]>;
}

export function publicDns(servers?: string[]): DnsLookup {
  const r = new Resolver();
  if (servers?.length) r.setServers(servers);
  const none = (e: any) => {
    if (["ENODATA", "ENOTFOUND", "ESERVFAIL", "ENONAME"].includes(e?.code)) return [];
    throw e;
  };
  return {
    txt: (n) => r.resolveTxt(n).then((rows) => rows.map((parts) => parts.join("")), none),
    mx: (n) => r.resolveMx(n).then((rows) => rows.sort((a, b) => a.priority - b.priority).map((x) => x.exchange), none),
  };
}

/**
 * Public DNS, read-only: mail authentication for a domain.
 * connector: { type: dns, servers?: [1.1.1.1], dkim_selectors?: [default, google, selector1, selector2] }
 * query auth(domain, dkim_selector?) -> one row { domain, spf, dkim, dkim_selector, dkim_record, dmarc, dmarc_policy, mx }
 * spf/dmarc are the record text or null; dkim is true when a selector resolves to a v=DKIM1 key.
 */
export function dnsConnector(lookup: DnsLookup = publicDns()): Connector {
  return {
    async query(source, query, params) {
      if (query !== "auth" && !(source.queries[query] as any)?.auth) throw new Error(`dns source ${source.id} has no query ${query}`);
      const c = source.connector as any;
      const domain = String(params.domain ?? "").toLowerCase().replace(/\.$/, "");
      if (!/^[a-z0-9.-]+\.[a-z]{2,}$/.test(domain)) throw new Error(`not a domain: ${params.domain}`);
      const selectors: string[] = params.dkim_selector ? [String(params.dkim_selector)] : (c.dkim_selectors ?? ["default", "google", "selector1", "selector2", "k1", "s1", "dkim"]);
      const [txt, dmarcTxt, mx] = await Promise.all([lookup.txt(domain), lookup.txt(`_dmarc.${domain}`), lookup.mx(domain)]);
      const spfs = txt.filter((t) => /^v=spf1\b/i.test(t));
      const dmarc = dmarcTxt.find((t) => /^v=DMARC1\b/i.test(t)) ?? null;
      let dkim_selector: string | null = null;
      let dkim_record: string | null = null;
      for (const s of selectors) {
        const rec = (await lookup.txt(`${s}._domainkey.${domain}`)).find((t) => /v=DKIM1|k=rsa|p=/i.test(t));
        if (rec) {
          dkim_selector = s;
          dkim_record = rec;
          break;
        }
      }
      return [
        {
          domain,
          spf: spfs.length === 1 ? spfs[0] : spfs.length ? `MULTIPLE: ${spfs.join(" | ")}` : null,
          dkim: Boolean(dkim_record && !/\bp=\s*(;|$)/.test(dkim_record)),
          dkim_selector,
          dkim_record,
          dmarc,
          dmarc_policy: dmarc ? (/\bp=(\w+)/i.exec(dmarc)?.[1]?.toLowerCase() ?? null) : null,
          mx,
        },
      ];
    },
  };
}
