'use strict';
/* MCP registry — scoped, honest partial (Phase 4).
 *
 * What this is: a read/validate layer over `.commandcode/mcp.json` that
 *   - discovers configured servers and their declared tool lists (static
 *     `tools` metadata when present in the config),
 *   - enforces a deny-by-default per-tool permission table
 *     (`permissions: {default: 'deny'|'allow', allow: [...], deny: [...]}`),
 *   - surfaces provenance (config path, server name, tool origin) in the
 *     `/api/mcp` response and Settings UI.
 *
 * What this deliberately is NOT (yet): a live MCP client. Executing MCP
 * tools in-process would require owning stdio JSON-RPC process lifecycle,
 * protocol negotiation, and cancellation — a subsystem of its own. Until
 * that is built and tested on a normal shell, MCP execution stays with the
 * CLI engine (`cmdc`, which speaks MCP natively); the API engine refuses
 * MCP tools instead of silently bypassing the permission model.
 * Tool names are namespaced `mcp:<server>:<tool>` so future execution can
 * route through the same approval broker as bash/edits.
 */

const fs = require('fs');
const path = require('path');

function mcpConfigPath(root) { return path.join(root, '.commandcode', 'mcp.json'); }

function loadMcpConfig(root) {
  const p = mcpConfigPath(root);
  try {
    // Stat-capped read (memory-discovery pattern): configs are small; an
    // oversized/hostile file must not parse wholesale on every ad/list.
    const st = fs.statSync(p);
    if (!st.isFile() || st.size > 256 * 1024) return { path: p, servers: [], permissions: { default: 'deny', allow: [], deny: [] }, missing: false, oversized: true };
    const j = JSON.parse(fs.readFileSync(p, 'utf8'));
    const serversRaw = j.mcpServers || j.servers || {};
    const permissions = j.permissions || {};
    return {
      path: p,
      servers: Object.entries(serversRaw).slice(0, 64).map(([name, cfg]) => ({
        name,
        command: cfg.command || null,
        url: cfg.url || null,
        tools: (Array.isArray(cfg.tools) ? cfg.tools : []).slice(0, 256).map((t) => (typeof t === 'string' ? { name: t } : { name: t && t.name, description: (t && t.description) || '' })).filter((t) => typeof t.name === 'string' && t.name.length > 0),
        provenance: 'workspace .commandcode/mcp.json',
      })),
      permissions: {
        default: permissions.default === 'allow' ? 'allow' : 'deny',
        allow: Array.isArray(permissions.allow) ? permissions.allow.map(String) : [],
        deny: Array.isArray(permissions.deny) ? permissions.deny.map(String) : [],
      },
    };
  } catch (_) {
    return { path: p, servers: [], permissions: { default: 'deny', allow: [], deny: [] }, missing: true };
  }
}

/* Flatten servers into namespaced tool entries with provenance. */
function listMcpTools(root) {
  const cfg = loadMcpConfig(root);
  const out = [];
  for (const srv of cfg.servers) {
    for (const t of srv.tools) {
      const namespaced = 'mcp:' + srv.name + ':' + t.name;
      out.push({
        name: t.name,
        namespaced,
        server: srv.name,
        description: t.description || '',
        provenance: srv.provenance + ' → ' + srv.name,
        permission: permissionFor(cfg.permissions, namespaced),
      });
    }
  }
  return { configPath: cfg.path, servers: cfg.servers.map((s) => s.name), permissions: cfg.permissions, tools: out, missing: !!cfg.missing, oversized: !!cfg.oversized };
}

function permissionFor(permissions, namespaced) {
  if (permissions.deny.includes(namespaced)) return 'deny';
  if (permissions.allow.includes(namespaced)) return 'allow';
  return permissions.default;
}

/* Gate used before any future MCP execution: throws unless explicitly allowed. */
function assertMcpAllowed(root, namespaced) {
  const cfg = loadMcpConfig(root);
  const perm = permissionFor(cfg.permissions, namespaced);
  if (perm !== 'allow') {
    throw new Error('MCP tool ' + namespaced + ' is not permitted (policy: ' + perm + '). Allow it in .commandcode/mcp.json permissions.allow.');
  }
  return true;
}

module.exports = { mcpConfigPath, loadMcpConfig, listMcpTools, permissionFor, assertMcpAllowed };
