/**
 * A real agent, run outside VALOR: Claude, connected over MCP with only the
 * agent contract (next_task, add_note, submit). VALOR does not control it; it
 * just checks what it hands in.
 *
 *   ANTHROPIC_API_KEY=... VALOR_MCP_URL=http://127.0.0.1:7071/mcp AGENT_TOKEN=... npx tsx examples/claude-agent.ts
 *
 * The registry file stands in for the agent's own research tool.
 */
import Anthropic from '@anthropic-ai/sdk';
import { readFileSync } from 'node:fs';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';

const anthropic = new Anthropic();
const registry = process.env.REGISTRY ?? '../valor-example-customer/data/suppliers.json';

const mcp = new Client({ name: 'claude-agent', version: '1' });
await mcp.connect(new StreamableHTTPClientTransport(new URL(process.env.VALOR_MCP_URL ?? 'http://127.0.0.1:7071/mcp'), { requestInit: { headers: { authorization: `Bearer ${process.env.AGENT_TOKEN}` } } }));

const text = (r: unknown) => ((r as { content: { text: string }[] }).content[0]?.text ?? '');

for (;;) {
  const brief = JSON.parse(text(await mcp.callTool({ name: 'next_task', arguments: {} })));
  if (brief.none) {
    await new Promise((r) => setTimeout(r, 3000));
    continue;
  }
  if (brief.goAhead) {
    // This example does not send mail itself; it says so, and VALOR will find nothing sent.
    await mcp.callTool({ name: 'add_note', arguments: { attempt: brief.attempt, note: 'I have no mail tool; a person or another agent must send this.', kind: 'need' } });
    continue;
  }
  const msg = await anthropic.messages.create({
    model: process.env.MODEL ?? 'claude-sonnet-5-5',
    max_tokens: 4000,
    tools: [{ name: 'submit', description: 'Hand in the result as JSON fields.', input_schema: { type: 'object', additionalProperties: true } }],
    tool_choice: { type: 'tool', name: 'submit' },
    messages: [
      {
        role: 'user',
        content: `${brief.title}\n\n${brief.instructions}\n\nInput: ${JSON.stringify(brief.input)}\nItem: ${JSON.stringify(brief.item ?? null)}\nReturn fields: ${JSON.stringify(brief.output?.fields)}\nDone means: ${JSON.stringify(brief.doneWhen)}\n${brief.handoff ? `Earlier attempts: ${brief.handoff}\n` : ''}\nSupplier registry (your research tool):\n${readFileSync(registry, 'utf8')}`,
      },
    ],
  });
  const block = msg.content.find((c) => c.type === 'tool_use');
  const output = block && 'input' in block ? block.input : {};
  console.log(text(await mcp.callTool({ name: 'submit', arguments: { attempt: brief.attempt, output } })));
}
