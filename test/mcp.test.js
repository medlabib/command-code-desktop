'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const mcp = require('../server/mcp');

function tmpRoot() { return fs.mkdtempSync(path.join(os.tmpdir(), 'ccui-mcp-')); }
function writeCfg(root, cfg) {
  fs.mkdirSync(path.join(root, '.commandcode'), { recursive: true });
  fs.writeFileSync(path.join(root, '.commandcode', 'mcp.json'), JSON.stringify(cfg));
}

test('missing config yields empty deny-by-default registry', () => {
  const r = mcp.listMcpTools(tmpRoot());
  assert.strictEqual(r.missing, true);
  assert.deepStrictEqual(r.servers, []);
  assert.deepStrictEqual(r.tools, []);
  assert.strictEqual(r.permissions.default, 'deny');
});

test('servers and declared tools are listed with provenance + namespace', () => {
  const root = tmpRoot();
  writeCfg(root, {
    mcpServers: {
      fs: { command: 'npx', args: ['-y', '@modelcontextprotocol/server-filesystem'], tools: [{ name: 'read_file', description: 'Read' }, 'write_file'] },
    },
  });
  const r = mcp.listMcpTools(root);
  assert.deepStrictEqual(r.servers, ['fs']);
  assert.strictEqual(r.tools.length, 2);
  assert.strictEqual(r.tools[0].namespaced, 'mcp:fs:read_file');
  assert.match(r.tools[0].provenance, /mcp\.json/);
  assert.strictEqual(r.tools[0].permission, 'deny'); // default deny
});

test('permission table: explicit allow wins, explicit deny wins over allow', () => {
  const root = tmpRoot();
  writeCfg(root, {
    mcpServers: { s: { command: 'x', tools: ['a', 'b', 'c'] } },
    permissions: { default: 'deny', allow: ['mcp:s:a', 'mcp:s:b'], deny: ['mcp:s:b'] },
  });
  const r = mcp.listMcpTools(root);
  const byName = Object.fromEntries(r.tools.map((t) => [t.name, t.permission]));
  assert.strictEqual(byName.a, 'allow');
  assert.strictEqual(byName.b, 'deny');
  assert.strictEqual(byName.c, 'deny');
});

test('assertMcpAllowed throws for denied tools, passes for allowed', () => {
  const root = tmpRoot();
  writeCfg(root, {
    mcpServers: { s: { command: 'x', tools: ['a'] } },
    permissions: { allow: ['mcp:s:a'] },
  });
  assert.strictEqual(mcp.assertMcpAllowed(root, 'mcp:s:a'), true);
  assert.throws(() => mcp.assertMcpAllowed(root, 'mcp:s:other'), /not permitted/);
});

test('invalid JSON config degrades to empty registry (no throw)', () => {
  const root = tmpRoot();
  fs.mkdirSync(path.join(root, '.commandcode'), { recursive: true });
  fs.writeFileSync(path.join(root, '.commandcode', 'mcp.json'), '{broken');
  const r = mcp.listMcpTools(root);
  assert.deepStrictEqual(r.servers, []);
  assert.strictEqual(r.missing, true);
});

test('mcp registry bounds: oversized config refused visibly, nameless tools dropped, counts capped', () => {
  const mcp = require('../server/mcp');
  const root = tmpRoot();
  const dir = path.join(root, '.commandcode');
  fs.mkdirSync(dir, { recursive: true });
  // Oversized config: refused (not parsed), flagged, still deny-default.
  fs.writeFileSync(path.join(dir, 'mcp.json'), JSON.stringify({ mcpServers: { big: { command: 'x' } }, pad: 'y'.repeat(300 * 1024) }));
  const big = mcp.listMcpTools(root);
  assert.strictEqual(big.oversized, true, 'oversized config flagged');
  assert.deepStrictEqual(big.tools, [], 'oversized config yields no tools');
  assert.strictEqual(big.permissions.default, 'deny', 'still deny-by-default');
  // Nameless tool entries dropped; named kept.
  fs.writeFileSync(path.join(dir, 'mcp.json'), JSON.stringify({ mcpServers: { s: { tools: [{ description: 'no name' }, 'ok-tool', { name: 'also-ok' }] } } }));
  const norm = mcp.listMcpTools(root);
  assert.deepStrictEqual(norm.tools.map((t) => t.name), ['ok-tool', 'also-ok'], 'nameless tools dropped');
  assert.strictEqual(norm.tools[0].permission, 'deny', 'default deny applies');
  assert.throws(() => mcp.assertMcpAllowed(root, 'mcp:s:ok-tool'), /not permitted/, 'executor gate throws for non-allowed');
  const src = fs.readFileSync(path.join(__dirname, '..', 'server', 'mcp.js'), 'utf8');
  assert.match(src, /256 \* 1024/, 'read stat-capped');
  assert.match(src, /slice\(0, 256\)/, 'per-server tools capped');
  assert.match(src, /slice\(0, 64\)/, 'server count capped');
});
