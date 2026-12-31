import { createServer, IncomingMessage, Server, ServerResponse } from 'node:http';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { z } from 'zod';
import { Engine } from '../runtime/engine.js';
import { ActorClient } from '../runtime/actors.js';
import { resolveSecret } from '../util/vault.js';
import { RefusedError } from '../ledger/gatekeeper.js';

/**
 * The agent contract over MCP. An agent signs in with its token, asks for its
 * next piece of work, adds notes, and hands in results. It can do nothing
 * else here: verifying, approving and closing belong to VALOR and to people.
 */
function actorForToken(engine: Engine, token: string | undefined): string | null {
  if (!token) return null;
  for (const a of Object.values(engine.ws.agents)) {
    const ad = a.def.adapter;
    if (ad.type !== 'mcp' || !ad.token) continue;
    try {
      if (resolveSecret(ad.token) === token) return `${a.def.kind}:${a.def.id}`;
    } catch {
      // a token not in the vault matches nothing
    }
  }
  return null;
}

function text(value: unknown) {
  return { content: [{ type: 'text' as const, text: typeof value === 'string' ? value : JSON.stringify(value, null, 2) }] };
}

export function buildMcpServer(engine: Engine, actor: string): McpServer {
  const server = new McpServer({ name: 'valor', version: '0.1.0' });
  const client = new ActorClient(engine.ledger, actor);
  const find = async (attempt: string) => {
    await engine.refresh();
    const b = engine.openWorkFor(actor).find((x) => x.attempt === attempt);
    if (!b) throw new Error(`No open work ${attempt} for ${actor}`);
    return b;
  };
  const guarded = async (fn: () => Promise<unknown>) => {
    try {
      return text(await fn());
    } catch (e) {
      return { ...text(e instanceof RefusedError ? `Refused: ${e.reason}` : (e as Error).message), isError: true };
    }
  };

  server.registerTool(
    'next_task',
    { description: 'Get your next piece of work: the brief, what done means, and any go-ahead. Returns {none: true} when there is nothing.' },
    async () => guarded(async () => {
      await engine.refresh();
      return (await engine.openWorkWithMaterial(actor))[0] ?? { none: true };
    }),
  );
  server.registerTool(
    'add_note',
    { description: 'Add a progress note, or say what you need (kind "need").', inputSchema: { attempt: z.string(), note: z.string(), kind: z.enum(['note', 'need']).optional() } },
    async ({ attempt, note, kind }) => guarded(async () => {
      await client.note(await find(attempt), note, kind ?? 'note');
      return 'noted';
    }),
  );
  server.registerTool(
    'submit',
    {
      description: 'Hand in your result for an attempt. For an action, submit after you did exactly what the go-ahead names. VALOR checks it against the real source.',
      inputSchema: {
        attempt: z.string(),
        output: z.record(z.string(), z.unknown()).optional(),
        notes: z.string().optional(),
        pointer: z.object({ system: z.string(), id: z.string(), url: z.string().optional() }).optional(),
        cost: z.object({ usd: z.number().nonnegative(), tokens: z.number().int().nonnegative().optional() }).optional(),
      },
    },
    async ({ attempt, output, notes, pointer, cost }) => guarded(async () => {
      await client.submit(await find(attempt), { output, notes, pointer, cost });
      return 'submitted: VALOR will check it';
    }),
  );
  return server;
}

/** Serve MCP over Streamable HTTP at /mcp, one stateless server per request. */
export function serveMcp(engine: Engine, port: number): Promise<Server> {
  const http = createServer(async (req: IncomingMessage, res: ServerResponse) => {
    if (!req.url?.startsWith('/mcp')) {
      res.writeHead(404).end();
      return;
    }
    const token = /^Bearer (.+)$/.exec(req.headers.authorization ?? '')?.[1];
    const actor = actorForToken(engine, token);
    if (!actor) {
      res.writeHead(401, { 'content-type': 'application/json' }).end(JSON.stringify({ error: 'unknown agent token' }));
      return;
    }
    let body: unknown;
    if (req.method === 'POST') {
      const chunks: Buffer[] = [];
      for await (const c of req) chunks.push(c as Buffer);
      body = chunks.length ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : undefined;
    }
    const server = buildMcpServer(engine, actor);
    const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
    res.on('close', () => {
      void transport.close();
      void server.close();
    });
    await server.connect(transport);
    await transport.handleRequest(req, res, body);
  });
  return new Promise((resolve) => http.listen(port, '127.0.0.1', () => resolve(http)));
}
