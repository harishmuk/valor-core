import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { execFileSync } from 'node:child_process';
import YAML from 'yaml';
import { AgentTaskStep } from '../defs/schemas.js';
import { TaskView } from '../ledger/views.js';
import { RuntimeContext } from './context.js';
import { getPath } from '../util/template.js';

/**
 * The record writer. When work has no outside home, VALOR writes it as a
 * record: a record.written entry, plus a readable copy committed to the
 * workspace repo. Entities are matched on their stable key.
 */
export class RecordWriter {
  constructor(private readonly ctx: RuntimeContext) {}

  async write(task: TaskView, step: AgentTaskStep, output: unknown): Promise<string> {
    const type = step.output.record_type!;
    const id = `${type}-${task.id.replace(/^task_/, '')}`;
    const entities: { id: string; type: string; key: string }[] = [];
    const spec = step.output.entity;
    if (spec) {
      const list = getPath(output, spec.path);
      for (const el of Array.isArray(list) ? list : []) {
        const key = String(getPath(el, spec.key) ?? '').trim().toLowerCase();
        if (key) entities.push({ id: `${spec.type}:${key}`, type: spec.type, key });
      }
    }
    await this.ctx.append({ type: 'record.written', subject: id, writer: 'runtime:records', test: task.test, body: { record: id, type, version: 1, data: output, task: task.id, entities } });
    if (!task.test) this.writeReadableCopy(type, id, task, output, entities);
    return id;
  }

  private writeReadableCopy(type: string, id: string, task: TaskView, data: unknown, entities: { id: string }[]): void {
    const dir = join(this.ctx.ws.dir, 'records', type);
    mkdirSync(dir, { recursive: true });
    const file = join(dir, `${id}.md`);
    const front = YAML.stringify({ id, type, version: 1, task: task.id, playrun: task.playrun, entities: entities.map((e) => e.id) });
    const body = `# ${task.title}\n\nWritten by VALOR after the work passed its checks. The ledger holds the history.\n\n\`\`\`yaml\n${YAML.stringify(data)}\`\`\`\n`;
    writeFileSync(file, `---\n${front}---\n\n${body}`);
    if (existsSync(join(this.ctx.ws.dir, '.git'))) {
      try {
        execFileSync('git', ['-C', this.ctx.ws.dir, 'add', file]);
        execFileSync('git', ['-C', this.ctx.ws.dir, 'commit', '-q', '-m', `Record ${id}`, '--', file]);
      } catch {
        // A commit failure never loses the record: the entry is already in the ledger.
      }
    }
  }
}
