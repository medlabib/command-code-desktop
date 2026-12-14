'use strict';
/* Regenerates the app icons from `assets/cmdc.svg` (the brand source of truth):
 *
 *   assets/icon.png        512x512   (standalone app icon / Linux)
 *   assets/icon-1024.png   1024x1024 (macOS)
 *   assets/icon.ico        multi-size Windows icon (16..256, PNG-compressed)
 *
 * Rasterization uses headless Microsoft Edge when available (screenshot of a
 * page embedding the SVG at exact size — renders gradients/clips faithfully).
 * If browser spawning is unavailable (for example, in a restricted sandbox),
 * the script falls back to its pure-Node renderer for this icon's primitives.
 * The ICO container packer is pure Buffer work.
 *
 * Usage: node scripts/make-icons.js
 */
const fs = require('fs');
const path = require('path');
const os = require('os');
const { spawnSync } = require('child_process');

const ROOT = path.join(__dirname, '..');
const SVG_PATH = path.join(ROOT, 'assets', 'cmdc.svg');
const EDGE_CANDIDATES = [
  'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
  'C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe',
  'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
  'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe',
];

function findBrowser() {
  for (const c of EDGE_CANDIDATES) { try { if (fs.existsSync(c)) return c; } catch (_) {} }
  return null;
}

/* --- Pure-Node fallback rasterizer (used only when spawning a browser is
 * blocked, e.g. sandboxes): re-renders THIS icon's primitives (rounded
 * tiles, gradients, circles, stroked polylines) with 4x supersampling and
 * encodes PNG via zlib. Faithful for cmdc.svg's shape vocabulary; the
 * browser path above remains canonical whenever spawn works. --- */
const zlib = require('zlib');
function hexRgb(h) { return [parseInt(h.slice(1, 3), 16), parseInt(h.slice(3, 5), 16), parseInt(h.slice(5, 7), 16)]; }
function lerp(a, b, t) { return a + (b - a) * t; }
function mix(c1, c2, t) { return [lerp(c1[0], c2[0], t), lerp(c1[1], c2[1], t), lerp(c1[2], c2[2], t)]; }
function gradLin(x, y, x1, y1, x2, y2, stops) {
  const dx = x2 - x1, dy = y2 - y1;
  let t = ((x - x1) * dx + (y - y1) * dy) / (dx * dx + dy * dy);
  t = Math.max(0, Math.min(1, t));
  for (let i = 1; i < stops.length; i++) {
    if (t <= stops[i][0]) { const [t0, c0] = stops[i - 1], [t1, c1] = stops[i]; return mix(c0, c1, (t - t0) / Math.max(1e-9, t1 - t0)); }
  }
  return stops[stops.length - 1][1];
}
function inRoundedRect(x, y, rx, ry, w, h, r) {
  if (x < rx || x > rx + w || y < ry || y > ry + h) return false;
  const cx = Math.max(rx + r, Math.min(x, rx + w - r));
  const cy = Math.max(ry + r, Math.min(y, ry + h - r));
  const dx = x - (x < rx + r ? rx + r : x > rx + w - r ? rx + w - r : x);
  const dy = y - (y < ry + r ? ry + r : y > ry + h - r ? ry + h - r : y);
  return (x - cx) * (x - cx) + (y - cy) * (y - cy) <= r * r || (dx === 0 || dy === 0);
}
function distSeg(px, py, x1, y1, x2, y2) {
  const dx = x2 - x1, dy = y2 - y1;
  const L2 = dx * dx + dy * dy || 1;
  let t = ((px - x1) * dx + (py - y1) * dy) / L2;
  t = Math.max(0, Math.min(1, t));
  const ex = px - (x1 + t * dx), ey = py - (y1 + t * dy);
  return Math.sqrt(ex * ex + ey * ey);
}
function renderIconFallback(size) {
  const SS = 4, W = size * SS;
  const img = new Float32Array(W * W * 4);
  // The art below is authored in the SVG's 512-unit user space. Every pixel
  // must map onto that space, not onto `size` — mapping to `size` made small
  // icons render the 24..488 artwork entirely outside the canvas (16/24/32/48
  // came out fully transparent and 64/128 clipped; found by icon-qc).
  const K = 512 / W;
  const X0 = (x) => (x + 0.5) * K;
  const bgA = hexRgb('#1E293B'), bgB = hexRgb('#090E1A');
  const accA = hexRgb('#38BDF8'), accB = hexRgb('#10B981');
  const dots = [[104, 76, hexRgb('#FB7185')], [144, 76, hexRgb('#FBBF24')], [184, 76, hexRgb('#34D399')]];
  for (let y = 0; y < W; y++) {
    const Y = X0(y);
    for (let x = 0; x < W; x++) {
      const X = X0(x);
      let r = 0, g = 0, b = 0, a = 0;
      const over = (cr, cg, cb, ca) => { const na = ca + a * (1 - ca); if (na > 0) { r = (cr * ca + r * a * (1 - ca)) / na; g = (cg * ca + g * a * (1 - ca)) / na; b = (cb * ca + b * a * (1 - ca)) / na; } a = na; };
      // clip: rounded rect 24,24,464,464 r104
      if (inRoundedRect(X, Y, 24, 24, 464, 464, 104)) {
        const c = gradLin(X, Y, 24, 24, 488, 488, [[0, bgA], [1, bgB]]);
        over(c[0], c[1], c[2], 1);
        // ambient radial glow (approx: falloff from center-right)
        const dGlow = Math.hypot(X - 256, Y - 304) / 190;
        if (dGlow < 1) { const gc = mix(accA, accB, 0.5); over(gc[0], gc[1], gc[2], 0.16 * (1 - dGlow)); }
        // title bar
        if (Y >= 24 && Y < 120) over(15, 23, 42, 0.75);
        if (Math.abs(Y - 120) < 1.5) over(...hexRgb('#334155'), 1);
        // dots
        for (const [dx0, dy0, dc] of dots) {
          if (Math.hypot(X - dx0, Y - dy0) <= 11) over(dc[0], dc[1], dc[2], 1);
        }
        // chevron stroke (two segments, width 40, round caps ≈ min dist)
        const dChev = Math.min(distSeg(X, Y, 120, 224, 214, 304), distSeg(X, Y, 214, 304, 120, 384));
        if (dChev <= 20) { const c = gradLin(X, Y, 120, 224, 214, 384, [[0, accA], [1, accB]]); over(c[0], c[1], c[2], 1); }
        // underscore stroke
        if (distSeg(X, Y, 268, 384, 388, 384) <= 20) over(...hexRgb('#F1F5F9'), 1);
      }
      // border ring approx: outer edge stroke
      const inOuter = inRoundedRect(X, Y, 26, 26, 460, 460, 102);
      const inInner = inRoundedRect(X, Y, 30, 30, 452, 452, 98);
      if (inOuter && !inInner) { const c = gradLin(X, Y, 24, 24, 488, 488, [[0, hexRgb('#475569')], [1, hexRgb('#1E293B')]]); over(c[0], c[1], c[2], 1); }
      const o = (y * W + x) * 4;
      img[o] = r; img[o + 1] = g; img[o + 2] = b; img[o + 3] = a * 255;
    }
  }
  // downsample SSxSS -> size
  const raw = Buffer.alloc(size * (1 + size * 4));
  for (let y = 0; y < size; y++) {
    const rowOff = y * (1 + size * 4);
    raw[rowOff] = 0;
    for (let x = 0; x < size; x++) {
      let R = 0, G = 0, B = 0, A = 0;
      for (let dy = 0; dy < SS; dy++) for (let dx = 0; dx < SS; dx++) {
        const o = ((y * SS + dy) * W + x * SS + dx) * 4;
        R += img[o]; G += img[o + 1]; B += img[o + 2]; A += img[o + 3];
      }
      const oo = rowOff + 1 + x * 4, n = SS * SS;
      raw[oo] = R / n; raw[oo + 1] = G / n; raw[oo + 2] = B / n; raw[oo + 3] = A / n;
    }
  }
  function chunk(type, data) {
    const len = Buffer.alloc(4); len.writeUInt32BE(data.length);
    const td = Buffer.concat([Buffer.from(type, 'ascii'), data]);
    const crc = Buffer.alloc(4); crc.writeUInt32BE(crc32(td) >>> 0);
    return Buffer.concat([len, td, crc]);
  }
  function crc32(buf) {
    let c = 0xFFFFFFFF;
    for (let i = 0; i < buf.length; i++) {
      c ^= buf[i];
      for (let k = 0; k < 8; k++) c = (c & 1) ? (0xEDB88320 ^ (c >>> 1)) : (c >>> 1);
    }
    return (c ^ 0xFFFFFFFF) >>> 0;
  }
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(size, 0); ihdr.writeUInt32BE(size, 4);
  ihdr[8] = 8; ihdr[9] = 6;
  return Buffer.concat([
    Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
    chunk('IHDR', ihdr),
    chunk('IDAT', zlib.deflateSync(raw, { level: 9 })),
    chunk('IEND', Buffer.alloc(0)),
  ]);
}

function renderPng(browser, size, outPath) {
  const svg = fs.readFileSync(SVG_PATH, 'utf8');
  const html = '<!doctype html><html><head><style>html,body{margin:0;padding:0;overflow:hidden;background:transparent}'
    + 'svg{display:block;width:' + size + 'px;height:' + size + 'px}</style></head><body>'
    + svg.replace('<svg ', '<svg width="' + size + '" height="' + size + '" ')
    + '</body></html>';
  const tmpHtml = path.join(os.tmpdir(), 'cc-icon-' + size + '-' + process.pid + '.html');
  fs.writeFileSync(tmpHtml, html, 'utf8');
  try {
    const r = spawnSync(browser, [
      '--headless=new', '--disable-gpu', '--hide-scrollbars',
      '--window-size=' + size + ',' + size,
      '--screenshot=' + outPath,
      '--virtual-time-budget=3000',
      'file:///' + tmpHtml.split(path.sep).join('/'),
    ], { encoding: 'utf8', timeout: 60000 });
    if (r.error) {
      if (r.error.code === 'EPERM' || r.error.code === 'EACCES') {
        // Sandbox-blocked spawn: pure-Node fallback (same art, supersampled).
        fs.writeFileSync(outPath, renderIconFallback(size));
        return;
      }
      throw r.error;
    }
    if (!fs.existsSync(outPath)) throw new Error('no screenshot produced (exit ' + r.status + ') ' + String(r.stderr || '').slice(0, 200));
  } finally {
    try { fs.unlinkSync(tmpHtml); } catch (_) {}
  }
}

function packIco(pngs) {
  // pngs: [{size, file}] — ICONDIR + entries + PNG blobs (Vista+ PNG ICO).
  const header = Buffer.alloc(6);
  header.writeUInt16LE(0, 0); header.writeUInt16LE(1, 2); header.writeUInt16LE(pngs.length, 4);
  const entries = [];
  let offset = 6 + 16 * pngs.length;
  const blobs = [];
  for (const p of pngs) {
    const data = fs.readFileSync(p.file);
    const e = Buffer.alloc(16);
    e[0] = p.size >= 256 ? 0 : p.size;
    e[1] = p.size >= 256 ? 0 : p.size;
    e[2] = 0; e[3] = 0;
    e.writeUInt16LE(1, 4); e.writeUInt16LE(32, 6);
    e.writeUInt32LE(data.length, 8);
    e.writeUInt32LE(offset, 12);
    entries.push(e);
    blobs.push(data);
    offset += data.length;
  }
  return Buffer.concat([header, ...entries, ...blobs]);
}

function main() {
  const browser = findBrowser();
  if (!browser) {
    console.error('make-icons: no headless Edge/Chrome found at the usual install paths.');
    console.error('Install Microsoft Edge or Google Chrome, or rasterize assets/cmdc.svg manually at 512/1024 and pack icon.ico.');
    process.exit(1);
  }
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cc-icons-'));
  const png512 = path.join(ROOT, 'assets', 'icon.png');
  const png1024 = path.join(ROOT, 'assets', 'icon-1024.png');
  renderPng(browser, 512, png512);
  renderPng(browser, 1024, png1024);
  const icoSizes = [16, 24, 32, 48, 64, 128, 256];
  const icoPngs = icoSizes.map((s) => {
    // Every size gets its own raster at exactly that size (the 256 slot used
    // to reuse icon.png at 512x512 — Windows tolerates it, but the ICO
    // directory then lies about the entry's dimensions).
    const f = path.join(tmpDir, 'icon-' + s + '.png');
    renderPng(browser, s, f);
    return { size: s, file: f };
  });
  const ico = packIco(icoPngs);
  fs.writeFileSync(path.join(ROOT, 'assets', 'icon.ico'), ico);
  console.log('icons written: assets/icon.png (512), assets/icon-1024.png (1024), assets/icon.ico (' + icoSizes.join('/') + ', ' + ico.length + ' bytes) from assets/cmdc.svg via ' + path.basename(browser));
}

main();
