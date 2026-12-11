import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { exampleWorkspace } from './helpers.js';
import { loadWorkspace } from '../src/defs/loader.js';
import { compileWorkspace } from '../src/compiler/compile.js';

function editPlay(dir: string, fn: (text: string) => string) {
  const p = join(dir, 'plays', 'vendor-rfq', 'PLAY.md');
  writeFileSync(p, fn(readFileSync(p, 'utf8')));
}

test('step 2: the example workspaces load in layers and compile', () => {
  const ex = exampleWorkspace();
  try {
    const company = compileWorkspace(loadWorkspace(ex.company));
    assert.deepEqual(company.errors, []);
    const ws = loadWorkspace(ex.customer);
    const r = compileWorkspace(ws);
    assert.deepEqual(r.errors, []);
    // Layers: core, company, customer; the customer owns its copy of the play.
    assert.deepEqual(ws.layers.map((l) => l.name), ['core', 'example-company', 'example-customer']);
    assert.equal(ws.plays['vendor-rfq'].layer, 'example-customer');
    assert.equal(ws.plays['vendor-rfq'].def.origin?.version, 1);
    // Inherited from the company: skills, guards, sources, eval cases, roles.
    assert.ok(ws.skills['supplier-research']);
    assert.ok(ws.guards['no-free-mail'] && ws.guards['message-external']);
    assert.equal(ws.evalCases['vendor-rfq'].length, 2);
    assert.ok(ws.access.roles.buyer);
    assert.deepEqual(ws.access.people.map((p) => p.id), ['dana', 'sam']);
  } finally {
    ex.cleanup();
  }
});

test('step 2: unknown step, missing done check, guard that blocks every go-ahead each fail with a reason', () => {
  const ex = exampleWorkspace();
  try {
    editPlay(ex.customer, (t) => t.replace('kind: compute_magic', '').replace('  - id: draft\n    kind: agent_task', '  - id: draft\n    kind: teleport'));
    let r = compileWorkspace(loadWorkspace(ex.customer));
    assert.ok(r.errors.some((e) => /PLAY\.md/.test(e.message) && /kind/.test(e.message)), JSON.stringify(r.errors));

    const ex2 = exampleWorkspace();
    try {
      editPlay(ex2.customer, (t) => t.replace(/    done_checks:\n      - \{ check: required_fields, fields: \[to, subject, body\] \}\n      - \{ check: equals[^\n]*\n      - \{ check: contains[^\n]*\n/, '    done_checks: []\n'));
      r = compileWorkspace(loadWorkspace(ex2.customer));
      assert.ok(r.errors.some((e) => e.where === 'vendor-rfq.draft' && /at least one done check/.test(e.message)), JSON.stringify(r.errors));

      editPlay(ex2.customer, (t) => t.replace('    chase_after: 10m\n    give_up_after: 1h\n', ''));
      r = compileWorkspace(loadWorkspace(ex2.customer));
      assert.ok(r.errors.some((e) => e.where === 'vendor-rfq.send' && /give_up_after/.test(e.message)));
    } finally {
      ex2.cleanup();
    }

    const ex3 = exampleWorkspace();
    try {
      mkdirSync(join(ex3.customer, 'guards'), { recursive: true });
      writeFileSync(join(ex3.customer, 'guards', 'freeze.md'), '---\nid: freeze\ntitle: No outbound mail\napplies_to: { actions: [message.send] }\naction: block\n---\n');
      r = compileWorkspace(loadWorkspace(ex3.customer));
      assert.ok(r.errors.some((e) => e.where === 'vendor-rfq.send' && /can never get a go-ahead/.test(e.message)), JSON.stringify(r.errors));
    } finally {
      ex3.cleanup();
    }
  } finally {
    ex.cleanup();
  }
});

test('step 2: loosening a starter guard needs the owner', () => {
  const ex = exampleWorkspace();
  try {
    mkdirSync(join(ex.customer, 'guards'), { recursive: true });
    const loose = '---\nid: message-external\ntitle: Messages need no approval\napplies_to: { actions: [message.send] }\naction: pause\n';
    writeFileSync(join(ex.customer, 'guards', 'message-external.md'), `${loose}---\n`);
    let r = compileWorkspace(loadWorkspace(ex.customer));
    assert.ok(r.errors.some((e) => e.where === 'guard.message-external' && /owner/.test(e.message)));
    // A buyer cannot approve the loosening; the owner can.
    writeFileSync(join(ex.customer, 'guards', 'message-external.md'), `${loose}loosened_by: sam\n---\n`);
    r = compileWorkspace(loadWorkspace(ex.customer));
    assert.ok(r.errors.some((e) => e.where === 'guard.message-external'));
    writeFileSync(join(ex.customer, 'guards', 'message-external.md'), `${loose}loosened_by: dana\n---\n`);
    r = compileWorkspace(loadWorkspace(ex.customer));
    assert.deepEqual(r.errors, []);
  } finally {
    ex.cleanup();
  }
});
