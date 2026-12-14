'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');
const memory = require('../server/memory');

function tmpRoot() { return fs.mkdtempSync(path.join(os.tmpdir(), 'ccui-mem-')); }

test('memory CRUD + lexical retrieval are bounded', () => {
  const root = tmpRoot();
  fs.mkdirSync(path.join(root, '.cmd-ui'), { recursive: true });
  const a = memory.createItem('Tests run with npm test on Node 24', 'project', root, { tags: ['testing'] });
  const b = memory.createItem('Deploy target is the prod server in Frankfurt', 'project', root, {});
  const hits = memory.retrieve(root, 'how do tests run?', { budgetChars: 4000 });
  assert.ok(hits.length >= 1);
  assert.strictEqual(hits[0].id, a.id);
  const updated = memory.updateItem(a.id, 'Tests run with `npm test`', root);
  assert.strictEqual(updated.text, 'Tests run with `npm test`');
  assert.strictEqual(memory.forgetItem(a.id, root), true);
  assert.strictEqual(memory.forgetItem(a.id, root), false);
  assert.ok(memory.allItems(root).some((i) => i.id === b.id));
});

test('secrets are refused from memory', () => {
  const root = tmpRoot();
  assert.throws(() => memory.createItem('my api_key is abc123', 'project', root), /secret/);
  assert.throws(() => memory.createItem('password: hunter2', 'project', root), /secret/);
});

test('instruction discovery finds AGENTS.md at root and in subdirs', () => {
  const root = tmpRoot();
  fs.writeFileSync(path.join(root, 'AGENTS.md'), '# root rules');
  fs.mkdirSync(path.join(root, 'src', 'deep'), { recursive: true });
  fs.writeFileSync(path.join(root, 'src', 'AGENTS.md'), '# src rules');
  const found = memory.discoverInstructions(root, 'src/deep/file.js');
  const rels = found.map((f) => f.rel);
  assert.ok(rels.includes('AGENTS.md'));
  assert.ok(rels.includes('src/AGENTS.md'));
});
