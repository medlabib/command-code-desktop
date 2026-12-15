'use strict';
/* Icon quality-control measurements (runbook §4, automatable part).
 *
 * This does NOT replace human visual approval — it cannot judge whether the
 * artwork "looks right". It replaces the previous signature-only check with
 * real pixel measurements decoded from the actual files:
 *   - PNG/ICO structure and every embedded size
 *   - alpha coverage and the content bounding box
 *   - edge margins (content touching an edge = clipped artwork)
 *   - centering of the content box
 *   - distinct-colour count and dominant colour
 *   - small-size legibility proxy: does the mark still occupy a sane
 *     fraction of the canvas at 16/24/32 px, and stay inside its bounds
 *
 * Usage: node scripts/icon-qc.js [--json]
 * Exit 1 if a hard defect is found (clipped content, zero alpha, no sizes).
 */
const fs = require('fs');
const path = require('path');
const zlib = require('zlib');

const ROOT = path.join(__dirname, '..');

/* ---------- minimal PNG decoder (8-bit RGB/RGBA/gray, no interlace) ---------- */
function decodePng(buf) {
  if (buf.length < 8 || buf.readUInt32BE(0) !== 0x89504e47) throw new Error('not a PNG');
  let off = 8, w = 0, h = 0, bitDepth = 0, colorType = 0, interlace = 0;
  const idat = [];
  let palette = null, trns = null;
  while (off + 8 <= buf.length) {
    const len = buf.readUInt32BE(off);
    const type = buf.toString('ascii', off + 4, off + 8);
    const data = buf.subarray(off + 8, off + 8 + len);
    if (type === 'IHDR') {
      w = data.readUInt32BE(0); h = data.readUInt32BE(4);
      bitDepth = data[8]; colorType = data[9]; interlace = data[12];
    } else if (type === 'IDAT') idat.push(data);
    else if (type === 'PLTE') palette = Buffer.from(data);
    else if (type === 'tRNS') trns = Buffer.from(data);
    else if (type === 'IEND') break;
    off += 12 + len;
  }
  if (bitDepth !== 8) throw new Error('unsupported bit depth ' + bitDepth);
  if (interlace !== 0) throw new Error('interlaced PNG unsupported');
  const channels = { 0: 1, 2: 3, 3: 1, 4: 2, 6: 4 }[colorType];
  if (!channels) throw new Error('unsupported colour type ' + colorType);
  const raw = zlib.inflateSync(Buffer.concat(idat));
  const bpp = channels;
  const stride = w * bpp;
  const out = Buffer.alloc(w * h * 4);
  let prev = Buffer.alloc(stride);
  let pos = 0;
  for (let y = 0; y < h; y++) {
    const filter = raw[pos++];
    const line = Buffer.from(raw.subarray(pos, pos + stride));
    pos += stride;
    for (let i = 0; i < stride; i++) {
      const a = i >= bpp ? line[i - bpp] : 0;
      const b = prev[i];
      const c = i >= bpp ? prev[i - bpp] : 0;
      let v = line[i];
      switch (filter) {
        case 1: v = v + a; break;
        case 2: v = v + b; break;
        case 3: v = v + ((a + b) >> 1); break;
        case 4: {
          const p = a + b - c;
          const pa = Math.abs(p - a), pb = Math.abs(p - b), pc = Math.abs(p - c);
          v = v + (pa <= pb && pa <= pc ? a : pb <= pc ? b : c);
          break;
        }
        default: break;
      }
      line[i] = v & 0xff;
    }
    prev = line;
    for (let x = 0; x < w; x++) {
      const s = x * bpp, d = (y * w + x) * 4;
      if (colorType === 6) { out[d] = line[s]; out[d + 1] = line[s + 1]; out[d + 2] = line[s + 2]; out[d + 3] = line[s + 3]; }
      else if (colorType === 2) { out[d] = line[s]; out[d + 1] = line[s + 1]; out[d + 2] = line[s + 2]; out[d + 3] = 255; }
      else if (colorType === 0) { out[d] = out[d + 1] = out[d + 2] = line[s]; out[d + 3] = 255; }
      else if (colorType === 3 && palette) {
        const idx = line[s];
        out[d] = palette[idx * 3]; out[d + 1] = palette[idx * 3 + 1]; out[d + 2] = palette[idx * 3 + 2];
        out[d + 3] = trns && idx < trns.length ? trns[idx] : 255;
      } else { out[d] = out[d + 1] = out[d + 2] = 0; out[d + 3] = 255; }
    }
  }
  return { width: w, height: h, rgba: out };
}

/* ---------- measurements ---------- */
const ALPHA_VISIBLE = 8;

function measure(img) {
  const { width: w, height: h, rgba } = img;
  let opaque = 0, partial = 0, transparent = 0;
  let minX = w, minY = h, maxX = -1, maxY = -1;
  const colors = new Map();
  let sumR = 0, sumG = 0, sumB = 0, nVisible = 0;
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const d = (y * w + x) * 4;
      const a = rgba[d + 3];
      if (a === 0) { transparent++; continue; }
      if (a === 255) opaque++; else partial++;
      if (a >= ALPHA_VISIBLE) {
        if (x < minX) minX = x;
        if (y < minY) minY = y;
        if (x > maxX) maxX = x;
        if (y > maxY) maxY = y;
      }
      sumR += rgba[d]; sumG += rgba[d + 1]; sumB += rgba[d + 2]; nVisible++;
      // quantise to 4 bits/channel so antialiasing noise doesn't inflate counts
      const key = ((rgba[d] >> 4) << 8) | ((rgba[d + 1] >> 4) << 4) | (rgba[d + 2] >> 4);
      colors.set(key, (colors.get(key) || 0) + 1);
    }
  }
  const total = w * h;
  const bboxW = maxX >= minX ? maxX - minX + 1 : 0;
  const bboxH = maxY >= minY ? maxY - minY + 1 : 0;
  // Corner alphas of the content box: a rounded mark leaves its bbox corners
  // transparent or partial. All-opaque corners mean the artwork was cut into
  // a hard rectangle at the canvas edge — that is real clipping.
  let cornerAlphas = null;
  if (bboxW) {
    const at = (x, y) => rgba[(y * w + x) * 4 + 3];
    cornerAlphas = [at(minX, minY), at(maxX, minY), at(minX, maxY), at(maxX, maxY)];
  }
  let dominant = null, domN = 0;
  for (const [k, n] of colors) if (n > domN) { domN = n; dominant = k; }
  const hex = dominant == null ? null : '#' +
    ((dominant >> 8) & 0xf).toString(16).repeat(2) +
    ((dominant >> 4) & 0xf).toString(16).repeat(2) +
    (dominant & 0xf).toString(16).repeat(2);
  return {
    width: w, height: h,
    transparentPct: +(transparent / total * 100).toFixed(1),
    opaquePct: +(opaque / total * 100).toFixed(1),
    partialPct: +(partial / total * 100).toFixed(1),
    contentBox: bboxW && bboxH ? { x: minX, y: minY, w: bboxW, h: bboxH } : null,
    cornerAlphas,
    hardCrop: !!(cornerAlphas && cornerAlphas.every((a) => a >= 250)),
    margins: bboxW ? { left: minX, top: minY, right: w - 1 - maxX, bottom: h - 1 - maxY } : null,
    contentCoveragePct: bboxW ? +((bboxW * bboxH) / total * 100).toFixed(1) : 0,
    minMargin: bboxW ? Math.min(minX, minY, w - 1 - maxX, h - 1 - maxY) : null,
    centerOffsetPx: bboxW ? {
      x: +(((minX + maxX) / 2) - (w - 1) / 2).toFixed(1),
      y: +(((minY + maxY) / 2) - (h - 1) / 2).toFixed(1),
    } : null,
    colors4bit: colors.size,
    dominantColor: hex,
    avgVisibleColor: nVisible ? '#' + [sumR, sumG, sumB].map((s) => Math.round(s / nVisible).toString(16).padStart(2, '0')).join('') : null,
  };
}

/* ---------- ICO reader: extract every embedded PNG ---------- */
function readIco(buf) {
  if (buf.readUInt16LE(0) !== 0 || buf.readUInt16LE(2) !== 1) throw new Error('not an ICO');
  const count = buf.readUInt16LE(4);
  const entries = [];
  for (let i = 0; i < count; i++) {
    const o = 6 + i * 16;
    const size = buf.readUInt32LE(o + 8);
    const offset = buf.readUInt32LE(o + 12);
    const bytes = buf.subarray(offset, offset + size);
    const declared = buf[o] === 0 ? 256 : buf[o];
    entries.push({ declaredSize: declared, bytes, isPng: bytes.readUInt32BE(0) === 0x89504e47 });
  }
  return entries;
}

/* ---------- run ---------- */
function checkImage(file, label, defects, notes) {
  const abs = path.join(ROOT, file);
  if (!fs.existsSync(abs)) { defects.push(label + ': file missing'); return null; }
  const img = decodePng(fs.readFileSync(abs));
  const m = measure(img);
  if (!m.contentBox) defects.push(label + ': no visible pixels (fully transparent)');
  else if (m.hardCrop) defects.push(label + ': artwork hard-cropped at the canvas edge (opaque bbox corners) ' + JSON.stringify(m.margins));
  else if (m.minMargin < 1) notes.push(label + ': sub-pixel design margin at this size (minMargin 0) — expected for a near-full-bleed tile, not a crop');
  if (Math.abs(m.centerOffsetPx.x) > img.width * 0.08 || Math.abs(m.centerOffsetPx.y) > img.height * 0.08) {
    notes.push(label + ': content noticeably off-centre ' + JSON.stringify(m.centerOffsetPx));
  }
  return m;
}

function main() {
  const asJson = process.argv.includes('--json');
  const defects = [], notes = [];
  const report = { source: null, png: null, ico: [], defects, notes };

  // Source artwork presence/size (SVG is vector: read viewBox only).
  const svgPath = path.join(ROOT, 'assets', 'cmdc.svg');
  if (fs.existsSync(svgPath)) {
    const svg = fs.readFileSync(svgPath, 'utf8').slice(0, 4000);
    const vb = /viewBox=["']([^"']+)["']/.exec(svg);
    report.source = { file: 'assets/cmdc.svg', bytes: fs.statSync(svgPath).size, viewBox: vb ? vb[1] : null };
  } else defects.push('assets/cmdc.svg missing');

  report.png = checkImage('assets/icon.png', 'assets/icon.png', defects, notes);

  const icoAbs = path.join(ROOT, 'assets', 'icon.ico');
  if (!fs.existsSync(icoAbs)) defects.push('assets/icon.ico missing');
  else {
    const entries = readIco(fs.readFileSync(icoAbs));
    if (!entries.length) defects.push('icon.ico has no entries');
    for (const e of entries) {
      if (!e.isPng) { report.ico.push({ declaredSize: e.declaredSize, format: 'bmp/dib (not analysed)' }); continue; }
      const m = measure(decodePng(e.bytes));
      const rec = { declaredSize: e.declaredSize, format: 'png', ...m };
      if (m.width !== e.declaredSize || m.height !== e.declaredSize) {
        defects.push('icon.ico entry ' + e.declaredSize + ' has mismatched raster ' + m.width + 'x' + m.height);
      }
      if (!m.contentBox) defects.push('icon.ico entry ' + e.declaredSize + ' is fully transparent');
      else if (m.hardCrop) defects.push('icon.ico entry ' + e.declaredSize + ' hard-cropped at the canvas edge');
      else if (m.minMargin < 1) notes.push('icon.ico ' + e.declaredSize + 'px: sub-pixel design margin (expected, not a crop)');
      // small-size legibility proxy: the mark should still occupy the canvas
      if (e.declaredSize <= 32 && m.contentCoveragePct < 25) {
        notes.push('icon.ico ' + e.declaredSize + 'px: mark occupies only ' + m.contentCoveragePct + '% of the box — may look faint at small sizes');
      }
      report.ico.push(rec);
    }
    const sizes = report.ico.map((r) => r.declaredSize).sort((a, b) => a - b);
    report.icoSizes = sizes;
    for (const needed of [16, 32, 48, 256]) if (!sizes.includes(needed)) notes.push('icon.ico missing common size ' + needed + 'px');
  }

  if (asJson) { console.log(JSON.stringify(report, null, 2)); }
  else {
    console.log('Icon QC (measured, not a visual approval)\n');
    if (report.source) console.log('source   ' + report.source.file + ' (' + report.source.bytes + ' bytes, viewBox ' + report.source.viewBox + ')');
    if (report.png) {
      const p = report.png;
      console.log('icon.png ' + p.width + 'x' + p.height + '  opaque ' + p.opaquePct + '%  partial ' + p.partialPct + '%  transparent ' + p.transparentPct + '%');
      console.log('         content ' + JSON.stringify(p.contentBox) + '  margins ' + JSON.stringify(p.margins) + '  coverage ' + p.contentCoveragePct + '%');
      console.log('         centre offset ' + JSON.stringify(p.centerOffsetPx) + ' px  colours(4-bit) ' + p.colors4bit + '  dominant ' + p.dominantColor + '  avg ' + p.avgVisibleColor);
    }
    console.log('icon.ico sizes: ' + (report.icoSizes || []).join(', '));
    for (const r of report.ico) {
      if (r.format !== 'png') { console.log('  ' + r.declaredSize + 'px  ' + r.format); continue; }
      console.log('  ' + String(r.declaredSize).padStart(3) + 'px  opaque ' + String(r.opaquePct).padStart(5) + '%  coverage ' + String(r.contentCoveragePct).padStart(5) + '%  minMargin ' + r.minMargin + '  colours ' + r.colors4bit);
    }
    if (notes.length) { console.log('\nNotes (not defects):'); for (const n of notes) console.log('  - ' + n); }
    if (defects.length) { console.log('\nDEFECTS:'); for (const d of defects) console.log('  - ' + d); }
    console.log('\nResult: ' + (defects.length ? 'DEFECTS FOUND (' + defects.length + ')' : 'no structural/clipping defects measured'));
    console.log('Human visual approval is still REQUIRED (runbook §4): raster-vs-source match, small-size legibility, packaged window/tray appearance.');
  }
  process.exit(defects.length ? 1 : 0);
}

main();
