// Minimal TrueType/OpenType reader for laying out overlay text the way the browser would: advance
// widths (cmap + hmtx), the vertical metrics CSS uses (hhea) and the ones libass uses (OS/2 win*).
// No kerning: across a caption line the difference is a few pixels, inside the scrim's padding.
import fs from "node:fs";
import path from "node:path";

// The fonts the overlay uses, as setup.mjs installs them in <project>/assets/fonts (static Google
// Fonts TTFs from @expo-google-fonts: full Latin incl. Turkish, unlike Fontsource's split subsets).
// `ass` is the family libass knows the file by (name ID 1) and the \b flag that picks it.
export const FONTS = {
  "inter-500": { file: "Inter_500Medium.ttf", ass: "Inter Medium", bold: 0 },
  "inter-700": { file: "Inter_700Bold.ttf", ass: "Inter", bold: 1 },
  "inter-800": { file: "Inter_800ExtraBold.ttf", ass: "Inter ExtraBold", bold: 0 },
  "cormorant-400": { file: "CormorantGaramond_400Regular.ttf", ass: "Cormorant Garamond", bold: 0 },
  "cormorant-700": { file: "CormorantGaramond_700Bold.ttf", ass: "Cormorant Garamond", bold: 1 },
};

function parse(buf) {
  const u16 = (o) => buf.readUInt16BE(o), i16 = (o) => buf.readInt16BE(o), u32 = (o) => buf.readUInt32BE(o);
  const tables = {};
  for (let i = 0, n = u16(4); i < n; i++) tables[buf.toString("ascii", 12 + i * 16, 16 + i * 16)] = u32(12 + i * 16 + 8);
  for (const t of ["head", "hhea", "hmtx", "cmap", "OS/2"]) if (tables[t] === undefined) throw new Error(`font has no ${t} table`);
  const upm = u16(tables.head + 18);
  const asc = i16(tables.hhea + 4), desc = -i16(tables.hhea + 6);
  const nMetrics = u16(tables.hhea + 34);
  const os2 = tables["OS/2"];
  const winAsc = u16(os2 + 74), winDesc = u16(os2 + 76);
  const advances = new Uint16Array(nMetrics);
  for (let i = 0; i < nMetrics; i++) advances[i] = u16(tables.hmtx + i * 4);
  // cmap: prefer format 12 (full Unicode), else format 4 (BMP).
  const cmap = new Map();
  let sub4 = null, sub12 = null;
  for (let i = 0, n = u16(tables.cmap + 2); i < n; i++) {
    const rec = tables.cmap + 4 + i * 8;
    const pid = u16(rec), eid = u16(rec + 2), off = tables.cmap + u32(rec + 4);
    const fmt = u16(off);
    if (fmt === 12 && (pid === 3 || pid === 0)) sub12 = off;
    if (fmt === 4 && ((pid === 3 && eid === 1) || pid === 0)) sub4 ??= off;
  }
  if (sub12 !== null) {
    for (let g = 0, n = u32(sub12 + 12); g < n; g++) {
      const o = sub12 + 16 + g * 12;
      const start = u32(o), end = u32(o + 4), gid = u32(o + 8);
      for (let c = start; c <= end; c++) cmap.set(c, gid + c - start);
    }
  } else if (sub4 !== null) {
    const segX2 = u16(sub4 + 6);
    const ends = sub4 + 14, starts = ends + segX2 + 2, deltas = starts + segX2, ranges = deltas + segX2;
    for (let s = 0; s < segX2 / 2; s++) {
      const end = u16(ends + s * 2), start = u16(starts + s * 2), delta = i16(deltas + s * 2), ro = u16(ranges + s * 2);
      for (let c = start; c <= end && c !== 0xffff; c++) {
        let gid;
        if (ro === 0) gid = (c + delta) & 0xffff;
        else {
          const g = u16(ranges + s * 2 + ro + (c - start) * 2);
          gid = g === 0 ? 0 : (g + delta) & 0xffff;
        }
        if (gid) cmap.set(c, gid);
      }
    }
  } else throw new Error("font has no usable cmap");
  const advance = (cp) => {
    const gid = cmap.get(cp) ?? 0;
    return advances[Math.min(gid, nMetrics - 1)];
  };
  return { upm, asc: asc / upm, desc: desc / upm, winAsc: winAsc / upm, winDesc: winDesc / upm, advance, has: (cp) => cmap.has(cp) };
}

const cache = new Map();
export function loadFonts(dir) {
  const out = {};
  for (const [key, def] of Object.entries(FONTS)) {
    const file = path.join(dir, def.file);
    if (!fs.existsSync(file)) throw new Error(`missing font ${file} — run setup.mjs (it installs the overlay fonts)`);
    if (!cache.has(file)) cache.set(file, parse(fs.readFileSync(file)));
    out[key] = { key, ...def, ...cache.get(file) };
  }
  return out;
}

// Width in px of `text` at CSS font-size `size`, with CSS letter-spacing `ls` px after every character.
export function measure(font, text, size, ls = 0) {
  let units = 0, n = 0;
  for (const ch of text) { units += font.advance(ch.codePointAt(0)); n++; }
  return (units / font.upm) * size + n * ls;
}

// libass sizes a font by its win ascent + descent, not by the em: the \fs that gives a CSS font-size.
export const assSize = (font, size) => size * (font.winAsc + font.winDesc);
// With \an7/\an8, libass puts the top of the line box (win ascent above the baseline) at the y of \pos.
export const assTop = (font, size, baseline) => baseline - font.winAsc * size;
// CSS: baseline inside a line box of height `lineHeight` (half-leading above the content area).
export const cssBaseline = (font, size, lineTop, lineHeight) => lineTop + (lineHeight - (font.asc + font.desc) * size) / 2 + font.asc * size;
