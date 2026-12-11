import { createServer, Server } from 'node:http';
import { timingSafeEqual } from 'node:crypto';
import { Engine } from '../runtime/engine.js';
import { resolveSecret } from '../util/vault.js';

/**
 * Webhooks that wake push listeners. A source (a FHIR Subscription, for
 * example) posts to /hooks/<listener id> with the listener's bearer secret;
 * VALOR then reads the source as usual. The body is ignored: a push only
 * says "look now", so a forged push can never put data into a run.
 *
 * This runs on its own port, apart from the UI, so it can listen beyond
 * localhost (a container must reach it) while the UI stays local.
 */
export function startHooks(engine: Engine, port: number, host = '127.0.0.1'): Promise<Server> {
  const server = createServer((req, res) => {
    void (async () => {
      const m = /^\/hooks\/([\w-]+)$/.exec(new URL(req.url ?? '/', 'http://x').pathname);
      for await (const _ of req); // drain the body
      if (req.method !== 'POST' || !m) return void res.writeHead(404).end();
      const l = engine.ws.listeners[m[1]]?.def;
      if (!l?.push) return void res.writeHead(404).end();
      const want = Buffer.from(`Bearer ${resolveSecret(l.push.secret)}`);
      const got = Buffer.from(String(req.headers.authorization ?? ''));
      if (want.length !== got.length || !timingSafeEqual(want, got)) return void res.writeHead(401).end();
      res.writeHead(202, { 'content-type': 'application/json' }).end(JSON.stringify({ woke: l.id }));
      await engine.wake(l.id);
    })().catch((e) => {
      engine.errors.push(`hooks: ${(e as Error).message}`);
      if (!res.headersSent) res.writeHead(500).end();
    });
  });
  return new Promise((resolve) => server.listen(port, host, () => resolve(server)));
}
