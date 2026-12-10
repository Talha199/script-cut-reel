// The Reel's graphics as an ASS subtitle script, burned in by ffmpeg's `ass` filter (libass) during the
// render — the same layout and timing as the HTML composition build.mjs writes for HyperFrames, without
// a browser. Captions with the spoken word highlighted, the hook headline, the title card, ref chips,
// quote cards, the progress line, fades and the --guides overlay.
//
// How the HTML is reproduced:
// - Every line is placed explicitly (\an8 or \an7 + \pos) at the baseline CSS would give it: the line box
//   uses the font's hhea ascent/descent like Chrome, and libass's own positioning (win ascent) is
//   corrected for (fontmetrics.mjs). Font sizes are converted the same way: libass sizes by win
//   ascent + descent, CSS by the em.
// - Line breaks are computed here (greedy, or CSS `text-wrap: balance`), from advance widths.
// - Rounded scrims are vector drawings measured from the same widths.
// - CSS text-shadow → a second layer with an (almost) transparent fill and a blurred shadow; libass
//   \blur ≈ 0.6 × the CSS blur radius (matched against Chrome's rendering).
// - Opacity, colour and scale animations are \t transforms; eased tweens (power2.out, sine.inOut …)
//   are sampled into short linear steps, so their curves match GSAP's.
// Coordinates are in layout pixels (1080×1920 / 1920×1080): libass scales the whole script to the
// render size, so the same file serves the 4K master, a draft and the stills.
import { assSize, assTop, cssBaseline, loadFonts, measure } from "./fontmetrics.mjs";

const EASES = {
  none: (p) => p,
  "power1.in": (p) => p * p,
  "power1.out": (p) => 1 - (1 - p) ** 2,
  "power2.in": (p) => p ** 3,
  "power2.out": (p) => 1 - (1 - p) ** 3,
  "power2.inOut": (p) => (p < 0.5 ? 4 * p ** 3 : 1 - (-2 * p + 2) ** 3 / 2),
  "sine.inOut": (p) => -(Math.cos(Math.PI * p) - 1) / 2,
};
const STEP = 1 / 30; // sampling of eased tweens

// A value over time: starts at `v0`, then tweens [{t, d, to, ease}] in time order.
function track(v0, tweens = []) {
  const tw = tweens.filter(Boolean).sort((a, b) => a.t - b.t);
  const at = (t) => {
    let v = v0;
    for (const x of tw) {
      if (t <= x.t) break;
      const from = v;
      if (x.d <= 0 || t >= x.t + x.d) v = x.to;
      else return from + (x.to - from) * (EASES[x.ease ?? "none"] ?? EASES.none)((t - x.t) / x.d);
    }
    return v;
  };
  // times where the value may change: tween edges plus samples inside eased tweens
  const times = [];
  for (const x of tw) {
    times.push(x.t, x.t + x.d);
    if ((x.ease ?? "none") !== "none") for (let s = x.t + STEP; s < x.t + x.d - 1e-6; s += STEP) times.push(s);
  }
  return { at, times: [...new Set(times.map((t) => Math.round(t * 1e6) / 1e6))].sort((a, b) => a - b) };
}
const times = (...tracks) => [...new Set(tracks.flatMap((k) => k.times))].sort((a, b) => a - b);

const r2 = (x) => Math.round(x * 100) / 100;
const hex2 = (n) => Math.max(0, Math.min(255, Math.round(n))).toString(16).toUpperCase().padStart(2, "0");
const rgbOf = (c) => (c.startsWith("#") ? [1, 3, 5].map((i) => parseInt(c.slice(i, i + 2), 16)) : c.split(",").map(Number));
const col = (c) => { const [r, g, b] = rgbOf(c); return `&H${hex2(b)}${hex2(g)}${hex2(r)}&`; };
const alpha = (op) => `&H${hex2((1 - Math.max(0, Math.min(1, op))) * 255)}&`;
// ASS times are centiseconds. Floored: frames sit on 1/60 s, so a floored start never catches the frame
// before it and a floored end still includes the last one.
const cs = (t) => Math.floor(Math.max(0, t) * 100 + 1e-6);
const stamp = (t) => { const c = cs(t); return `${Math.floor(c / 360000)}:${String(Math.floor(c / 6000) % 60).padStart(2, "0")}:${String(Math.floor(c / 100) % 60).padStart(2, "0")}.${String(c % 100).padStart(2, "0")}`; };
const escText = (s) => String(s).replace(/\\/g, "\\​").replace(/[{}]/g, (m) => (m === "{" ? "(" : ")")).replace(/\n/g, " ");

// Rounded rectangle as an ASS drawing path (cubic corners).
function rrect(x, y, w, h, r) {
  r = Math.max(0, Math.min(r, w / 2, h / 2));
  const k = r * 0.4477; // 1 − 0.5523 (circle kappa)
  const R = (v) => r2(v);
  const [x1, y1] = [x + w, y + h];
  if (r === 0) return `m ${R(x)} ${R(y)} l ${R(x1)} ${R(y)} ${R(x1)} ${R(y1)} ${R(x)} ${R(y1)}`;
  return `m ${R(x + r)} ${R(y)} l ${R(x1 - r)} ${R(y)} b ${R(x1 - k)} ${R(y)} ${R(x1)} ${R(y + k)} ${R(x1)} ${R(y + r)} ` +
    `l ${R(x1)} ${R(y1 - r)} b ${R(x1)} ${R(y1 - k)} ${R(x1 - k)} ${R(y1)} ${R(x1 - r)} ${R(y1)} ` +
    `l ${R(x + r)} ${R(y1)} b ${R(x + k)} ${R(y1)} ${R(x)} ${R(y1 - k)} ${R(x)} ${R(y1 - r)} ` +
    `l ${R(x)} ${R(y + r)} b ${R(x)} ${R(y + k)} ${R(x + k)} ${R(y)} ${R(x + r)} ${R(y)}`;
}

// Rounded rectangle with its own radius per corner [top-left, top-right, bottom-right, bottom-left];
// `reverse` draws it the other way round, which cuts a hole into a shape drawn before it in the same
// path (libass fills by the non-zero rule).
function rrect4(x, y, w, h, [tl, tr, br, bl], reverse = false) {
  const R = (v) => r2(v), k = 0.4477;
  const pts = [
    ["m", x + tl, y], ["l", x + w - tr, y], ["b", x + w - tr * k, y, x + w, y + tr * k, x + w, y + tr],
    ["l", x + w, y + h - br], ["b", x + w, y + h - br * k, x + w - br * k, y + h, x + w - br, y + h],
    ["l", x + bl, y + h], ["b", x + bl * k, y + h, x, y + h - bl * k, x, y + h - bl],
    ["l", x, y + tl], ["b", x, y + tl * k, x + tl * k, y, x + tl, y],
  ];
  if (!reverse) return pts.map(([c, ...v]) => `${c} ${v.map(R).join(" ")}`).join(" ");
  // reversed: the same outline walked backwards (start at the top-left corner's end, go anticlockwise)
  const seq = [[x + tl, y], ["b", x + tl * k, y, x, y + tl * k, x, y + tl], ["l", x, y + h - bl], ["b", x, y + h - bl * k, x + bl * k, y + h, x + bl, y + h],
    ["l", x + w - br, y + h], ["b", x + w - br * k, y + h, x + w, y + h - br * k, x + w, y + h - br], ["l", x + w, y + tr],
    ["b", x + w, y + tr * k, x + w - tr * k, y, x + w - tr, y], ["l", x + tl, y]];
  return `m ${R(seq[0][0])} ${R(seq[0][1])} ` + seq.slice(1).map(([c, ...v]) => `${c} ${v.map(R).join(" ")}`).join(" ");
}
// CSS `border-left: <bw>px` on a box with border-radius r: the accent edge, and the area inside it.
const borderLeft = (x, y, w, h, r, bw) => {
  const inner = [Math.max(0, r - bw), r, r, Math.max(0, r - bw)];
  return { edge: `${rrect4(x, y, w, h, [r, r, r, r])} ${rrect4(x + bw, y, w - bw, h, inner, true)}`, inside: rrect4(x + bw, y, w - bw, h, inner) };
};

// Rectangle with only the left corners rounded (the title's gradient fades out before the right ones).
function rrectLeft(x, y, w, h, r) {
  const k = r * 0.4477, R = (v) => r2(v);
  return `m ${R(x + r)} ${R(y)} l ${R(x + w)} ${R(y)} ${R(x + w)} ${R(y + h)} ${R(x + r)} ${R(y + h)} ` +
    `b ${R(x + k)} ${R(y + h)} ${R(x)} ${R(y + h - k)} ${R(x)} ${R(y + h - r)} l ${R(x)} ${R(y + r)} b ${R(x)} ${R(y + k)} ${R(x + k)} ${R(y)} ${R(x + r)} ${R(y)}`;
}

// Line breaking from measured widths. `balance` = CSS text-wrap: balance (same line count as the
// greedy fill, at the narrowest width that keeps it).
function wrap(items, maxW, space, balance = false) {
  const greedy = (lim) => {
    const lines = [];
    let cur = [], w = 0;
    for (const it of items) {
      const add = cur.length ? space + it.w : it.w;
      if (cur.length && w + add > lim + 0.01) { lines.push(cur); cur = [it]; w = it.w; }
      else { cur.push(it); w += add; }
    }
    if (cur.length) lines.push(cur);
    return lines;
  };
  let lines = greedy(maxW);
  if (balance && lines.length > 1) {
    let lo = Math.max(...items.map((i) => i.w)), hi = maxW;
    for (let i = 0; i < 24; i++) { const mid = (lo + hi) / 2; if (greedy(mid).length <= lines.length) hi = mid; else lo = mid; }
    lines = greedy(hi);
  }
  return lines;
}
const lineW = (line, space) => line.reduce((s, it, i) => s + it.w + (i ? space : 0), 0);

export function buildOverlay(m) {
  const F = loadFonts(m.fontsDir);
  const { W, H, portrait, theme, lang, total } = m;
  const upper = (s) => String(s ?? "").toLocaleUpperCase(lang);
  const TEXT = theme.text, ACCENT = theme.accent, INK = theme.ink;
  const events = [];

  // One event: `tags` and `body` are ASS text; times are composition seconds. Relative \t times use the
  // event's own (floored) start.
  // Layers follow the HTML's paint order (progress, hook, title, refs, captions, cards, fade, guides):
  // each section draws in its own band, so e.g. a quote card's dim covers the title as in the browser.
  let band = 0;
  const add = (layer, t0, t1, body) => { if (t1 - t0 > 1e-3) events.push({ layer: band + layer, t0, t1, body }); };
  const rel = (t, t0) => Math.max(0, Math.round((t - cs(t0) / 100) * 1000));
  // \t steps that follow `tr` (a track) from t0 to t1, writing tag(v) at each step.
  const anim = (tr, t0, t1, tag) => {
    let s = tag(tr.at(t0));
    let prev = tr.at(t0), pt = t0;
    for (const t of tr.times) {
      if (t <= t0 + 1e-6 || t > t1 + 1e-6) continue;
      const v = tr.at(t);
      if (Math.abs(v - prev) > 1e-4) s += `\\t(${rel(pt, t0)},${rel(t, t0)},${tag(v)})`;
      prev = v; pt = t;
    }
    return s;
  };
  // Opacity of several colour components (base opacities) × the element's opacity track.
  const fade = (op, t0, t1, comps) => {
    const tag = (v) => Object.entries(comps).map(([k, base]) => `\\${k}a${alpha(base * v)}`).join("");
    return anim(op, t0, t1, tag);
  };
  // Text run with a font switch, colour and optional per-word override tags.
  const fontTag = (f, size) => `\\fn${F[f].ass}\\b${F[f].bold}\\fs${r2(assSize(F[f], size))}`;
  // A shadow layer: the same text, an almost transparent fill (libass draws no shadow under a fully
  // transparent one), no border, the CSS offset and blur.
  const shadowTags = (sh) => `\\1a&HFE&\\bord0\\xshad${r2(sh.x ?? 0)}\\yshad${r2(sh.y)}\\4c${col("0,0,0")}\\blur${r2(sh.blur * 0.6)}`;
  const plain = "\\bord0\\shad0";

  // ── progress line (opt-in) ──
  if (m.progress) {
    const { top, height, clips, intro } = m.progress;
    const all = clips.reduce((s, c) => s + c.dur, 0);
    let before = 0;
    const tw = [];
    for (const c of clips) {
      tw.push({ t: c.start, d: 0, to: before / all }, { t: c.start, d: c.dur - 1 / m.fps, to: (before + c.dur) / all });
      before += c.dur;
    }
    const sx = track(0, tw);
    const op = track(0.5, intro ? [{ t: intro.start, d: 0.2, to: 0 }, { t: intro.start + intro.dur, d: 0.3, to: 0.5 }] : []);
    const body = `{\\an7\\pos(0,${top})${plain}\\1c${col(ACCENT)}\\p1${anim(sx, 0, total, (v) => `\\fscx${r2(v * 100)}`)}${fade(op, 0, total, { 1: 1 })}}${rrect(0, 0, W, height, 0)}{\\p0}`;
    add(1, 0, total, body);
  }

  // ── hook headline ──
  band = 2;
  if (m.hook) {
    const h = m.hook;
    const f = F["inter-800"], size = m.S.hookSize, lh = 1.24 * size;
    const padX = 0.32 * size, padY = 0.06 * size;
    const boxL = m.S.pad, boxW = W - 2 * m.S.pad;
    // `*word*` marks accent words; a marked run may span several words
    const tokens = [];
    String(h.text).split("*").forEach((part, i) => part.split(/\s+/).filter(Boolean).forEach((w) => tokens.push({ text: w, em: i % 2 === 1 })));
    const space = measure(f, " ", size);
    tokens.forEach((t) => (t.w = measure(f, t.text, size)));
    const lines = wrap(tokens, boxW - 2 * padX, space, true);
    const op = track(m.hookStatic ? 1 : 0, [
      !m.hookStatic && { t: h.t, d: 0.25, to: 1, ease: "power2.out" },
      { t: h.end - 0.45, d: 0.45, to: 0, ease: "sine.inOut" },
    ]);
    const tExit = h.end - 0.45;
    lines.forEach((line, i) => {
      const base = cssBaseline(f, size, m.hookTop + i * lh, lh);
      const w = lineW(line, space);
      // Chrome centres a soft-wrapped line together with the space it broke at
      const cx = boxL + boxW / 2 - (i < lines.length - 1 ? space / 2 : 0);
      const top = assTop(f, size, base);
      const text = line.map((t) => `{\\1c${col(t.em ? ACCENT : TEXT)}}${escText(t.text)}`).join(" ");
      // entrance: up 12 px; exit: up 8 px (split at the exit so each part has one \move)
      const phases = [[h.t, tExit, m.hookStatic ? 0 : 12, 0, m.hookStatic ? 0 : 250], [tExit, h.end, 0, -8, 450]];
      for (const [a, b, dy0, dy1, dur] of phases) {
        const mv = (y) => (dy0 || dy1 ? `\\move(${r2(cx)},${r2(y + dy0)},${r2(cx)},${r2(y + dy1)},0,${dur})` : `\\pos(${r2(cx)},${r2(y)})`);
        const mvBox = (dy0 || dy1 ? `\\move(0,${r2(dy0)},0,${r2(dy1)},0,${dur})` : "\\pos(0,0)");
        add(0, a, b, `{\\an7${mvBox}${plain}\\1c${col(INK)}\\p1${fade(op, a, b, { 1: 0.62 })}}${rrect(cx - w / 2 - padX, base - f.asc * size - padY, w + 2 * padX, (f.asc + f.desc) * size + 2 * padY, 18)}{\\p0}`);
        add(1, a, b, `{\\an8${mv(top)}${fontTag("inter-800", size)}${shadowTags({ y: 2, blur: 12 })}${fade(op, a, b, { 4: 0.45 })}}${text}`);
        add(2, a, b, `{\\an8${mv(top)}${fontTag("inter-800", size)}${plain}${fade(op, a, b, { 1: 1 })}}${text}`);
      }
    });
  }

  // ── title card ──
  band = 6;
  if (m.title) {
    const T = m.title;
    const left = m.S.pad, top = m.S.titleTop, maxW = W - 2 * m.S.pad;
    const kf = F["inter-700"], kSize = portrait ? 28 : 22, kLs = 0.2 * kSize;
    const hf = F["cormorant-700"], hSize = m.S.titleSize, hLh = 1.02 * hSize;
    const sf = F["inter-500"], sSize = portrait ? 40 : 32, sLh = 1.25 * sSize;
    const ruleW = portrait ? 180 : 150, ruleM = portrait ? 22 : 16;
    const kicker = T.kicker ? upper(T.kicker) : null;
    const words = (font, size, s) => String(s).split(/\s+/).filter(Boolean).map((text) => ({ text, w: measure(font, text, size) }));
    const hLines = wrap(words(hf, hSize, T.title ?? ""), maxW, measure(hf, " ", hSize));
    const sLines = T.subtitle ? wrap(words(sf, sSize, T.subtitle), maxW, measure(sf, " ", sSize)) : [];
    const kW = kicker ? measure(kf, kicker, kSize, kLs) : 0;
    const contentW = Math.min(maxW, Math.max(kW, ruleW, ...hLines.map((l) => lineW(l, measure(hf, " ", hSize))), ...sLines.map((l) => lineW(l, measure(sf, " ", sSize)))));
    // vertical stack: kicker (line-height 1) · rule with margins · h1 · h2
    let y = top;
    const kTop = y; if (kicker) y += kSize;
    const ruleY = y + ruleM; y = ruleY + 3 + ruleM;
    const hTop = y; y += hLines.length * hLh;
    const sTop = y + 12; if (sLines.length) y = sTop + sLines.length * sLh;
    const contentH = y - top;
    const t0 = T.t, tOut = T.t + T.dur, t1 = tOut + 0.6;
    const st = m.titleStatic;
    const opTitle = track(st ? 1 : 0, [!st && { t: t0, d: 0.8, to: 1, ease: "power2.out" }, { t: tOut, d: 0.6, to: 0, ease: "sine.inOut" }]);
    // the h1/h2 fade starts later than the card: opacity = card × child ≈ the later of the two
    const opH1 = st ? opTitle : track(0, [{ t: t0 + 0.3, d: 0.6, to: 1, ease: "power2.out" }, { t: tOut, d: 0.6, to: 0, ease: "sine.inOut" }]);
    const opH2 = st ? opTitle : track(0, [{ t: t0 + 0.42, d: 0.6, to: 1, ease: "power2.out" }, { t: tOut, d: 0.6, to: 0, ease: "sine.inOut" }]);
    // x: −24 → 0 on entrance (power2.out), 0 → −16 on exit. \move is linear; ending it at 60 % of the
    // tween approximates the fast start of power2.out.
    const phases = [[t0, tOut, st ? 0 : -24, 0, st ? 0 : 480], [tOut, t1, 0, -16, 600]];
    // background: linear-gradient(100deg, ink .78, ink .35 70 %, ink 0) in vertical strips
    const bx = left - 44, by = top - 34, bw = contentW + 88, bh = contentH + 68;
    const N = 48;
    const gradAt = (u) => (u < 0.7 ? 0.78 + (0.35 - 0.78) * (u / 0.7) : 0.35 * (1 - (u - 0.7) / 0.3));
    for (const [a, b, dx0, dx1, dur] of phases) {
      const mvAt = (x, yy) => (dx0 || dx1 ? `\\move(${r2(x + dx0)},${r2(yy)},${r2(x + dx1)},${r2(yy)},0,${dur})` : `\\pos(${r2(x)},${r2(yy)})`);
      // the first strip spans the corner radius (≥ 36 px) and carries the rounded left corners
      const first = Math.max(1, Math.ceil((36 * N) / bw));
      for (let i = 0; i < N; i += i === 0 ? first : 1) {
        const span = i === 0 ? first : 1;
        const xa = Math.round(bx + (bw * i) / N), xb = Math.round(bx + (bw * (i + span)) / N);
        const g = gradAt((i + span / 2) / N);
        if (g < 0.004) continue;
        const path = i === 0 ? rrectLeft(0, 0, xb - xa, bh, 18) : rrect(0, 0, xb - xa, bh, 0);
        add(0, a, b, `{\\an7${mvAt(xa, by)}${plain}\\1c${col(INK)}\\p1${fade(opTitle, a, b, { 1: g })}}${path}{\\p0}`);
      }
      if (kicker) {
        const base = cssBaseline(kf, kSize, kTop, kSize);
        add(3, a, b, `{\\an7${mvAt(left, assTop(kf, kSize, base))}${fontTag("inter-700", kSize)}\\fsp${r2(kLs)}${plain}\\1c${col(ACCENT)}${fade(opTitle, a, b, { 1: 1 })}}${escText(kicker)}`);
      }
      // the accent rule grows from the left (scaleX 0 → 1, power2.inOut)
      const sx = track(st ? 1 : 0, st ? [] : [{ t: t0 + 0.2, d: 0.8, to: 1, ease: "power2.inOut" }]);
      add(3, a, b, `{\\an7${mvAt(left, ruleY)}${plain}\\1c${col(ACCENT)}\\p1${anim(sx, a, b, (v) => `\\fscx${r2(v * 100)}`)}${fade(opTitle, a, b, { 1: 1 })}}${rrect(0, 0, ruleW, 3, 0)}{\\p0}`);
      // h1/h2 also rise 14 px as they fade in; the card's x offset is mostly done by then
      const textEv = (font, fKey, size, lh, lines, tTop, op, delay, shadow, opBase) => lines.forEach((line, i) => {
        const base = cssBaseline(font, size, tTop + i * lh, lh);
        const yy = assTop(font, size, base);
        const txt = line.map((w) => escText(w.text)).join(" ");
        let mv;
        if (a === t0 && !st) {
          const p = EASES["power2.out"](Math.min(1, delay / 0.8));
          mv = `\\move(${r2(left - 24 * (1 - p))},${r2(yy + 14)},${r2(left)},${r2(yy)},${Math.round(delay * 1000)},${Math.round((delay + 0.36) * 1000)})`;
        } else mv = mvAt(left, yy);
        if (shadow) add(4, a, b, `{\\an7${mv}${fontTag(fKey, size)}${shadowTags(shadow)}${fade(op, a, b, { 4: shadow.op })}}${txt}`);
        add(5, a, b, `{\\an7${mv}${fontTag(fKey, size)}${plain}\\1c${col(TEXT)}${fade(op, a, b, { 1: opBase })}}${txt}`);
      });
      textEv(hf, "cormorant-700", hSize, hLh, hLines, hTop, opH1, 0.3, { y: 4, blur: 24, op: 0.45 }, 1);
      textEv(sf, "inter-500", sSize, sLh, sLines, sTop, opH2, 0.42, null, 0.92);
    }
  }

  // ── reference chips ──
  band = 12;
  const STAR = [[12, 1.5], [14.6, 5.7], [19.4, 4.5], [18.2, 9.3], [22.5, 12], [18.2, 14.7], [19.4, 19.5], [14.6, 18.3], [12, 22.5], [9.4, 18.3], [4.6, 19.5], [5.8, 14.7], [1.5, 12], [5.8, 9.3], [4.6, 4.5], [9.4, 5.7]];
  const starPath = (size) => { const pts = STAR.map(([px, py]) => `${r2((px * size) / 24)} ${r2((py * size) / 24)}`); return `m ${pts[0]} l ${pts.slice(1).join(" ")}`; };
  for (const r of m.refs ?? []) {
    const kf = F["inter-700"], vf = F["inter-700"];
    const kSize = portrait ? 22 : 17, kLs = 0.18 * kSize, vSize = portrait ? 34 : 27, star = portrait ? 34 : 26;
    const [pt, pr, pb, pl] = portrait ? [16, 28, 16, 20] : [12, 22, 12, 16];
    const kicker = upper(r.kicker ?? "");
    const kW = kicker ? measure(kf, kicker, kSize, kLs) : 0, vW = measure(vf, r.text, vSize);
    const textH = kSize + 8 + 1.1 * vSize;
    const innerH = Math.max(star, textH);
    const w = 4 + pl + star + 16 + Math.max(kW, vW) + pr, h = pt + innerH + pb;
    const x = m.S.pad, y = m.S.refTop;
    const dur = r.dur ?? 4, tOut = r.t + dur, t1 = tOut + 0.35;
    const op = track(0, [{ t: r.t, d: 0.45, to: 1, ease: "power2.out" }, { t: tOut, d: 0.35, to: 0, ease: "power1.in" }]);
    const phases = [[r.t, tOut, -24, 0, 270], [tOut, t1, 0, -16, 350]];
    for (const [a, b, dx0, dx1, dur2] of phases) {
      const mv = (xx, yy) => `\\move(${r2(xx + dx0)},${r2(yy)},${r2(xx + dx1)},${r2(yy)},0,${dur2})`;
      const bl = borderLeft(0, 0, w, h, 14, 4);
      add(0, a, b, `{\\an7${mv(x, y)}${plain}\\1c${col(INK)}\\p1${fade(op, a, b, { 1: 0.62 })}}${bl.inside}{\\p0}`);
      add(1, a, b, `{\\an7${mv(x, y)}${plain}\\1c${col(ACCENT)}\\p1${fade(op, a, b, { 1: 1 })}}${bl.edge}{\\p0}`);
      const sy = y + pt + (innerH - star) / 2, sx = x + 4 + pl;
      add(2, a, b, `{\\an7${mv(sx, sy)}${plain}\\1c${col(ACCENT)}\\p1${fade(op, a, b, { 1: 1 })}}${starPath(star)}{\\p0}`);
      const tx = sx + star + 16, ty = y + pt + (innerH - textH) / 2;
      if (kicker) add(2, a, b, `{\\an7${mv(tx, assTop(kf, kSize, cssBaseline(kf, kSize, ty, kSize)))}${fontTag("inter-700", kSize)}\\fsp${r2(kLs)}${plain}\\1c${col(ACCENT)}${fade(op, a, b, { 1: 1 })}}${escText(kicker)}`);
      add(2, a, b, `{\\an7${mv(tx, assTop(vf, vSize, cssBaseline(vf, vSize, ty + kSize + 8, 1.1 * vSize)))}${fontTag("inter-700", vSize)}${plain}\\1c${col(TEXT)}${fade(op, a, b, { 1: 1 })}}${escText(r.text)}`);
    }
  }

  // ── captions ──
  band = 16;
  const cap = m.cap;
  const cf = F["inter-700"], ef = F["inter-800"];
  for (const cg of m.capGroups) {
    const size = cg.scale < 1 ? Math.round(cap.size * cg.scale) : cap.size;
    const lh = 1.36 * size, padX = 0.42 * size, padY = 0.07 * size;
    const space = measure(cf, " ", size);
    const n = cg.lines.length;
    const fadeIn = Math.min(0.18, (cg.out - cg.in) / 2 - 1 / m.fps);
    const fadeOut = Math.min(0.14, (cg.out - cg.in) / 2 - 1 / m.fps);
    const op = track(0, [{ t: cg.in, d: fadeIn, to: 1, ease: "power2.out" }, { t: cg.out - fadeOut, d: fadeOut, to: 0, ease: "power1.in" }]);
    const cx = W / 2 + cap.offsetX;
    const blockBottom = H - cap.bottom;
    const mvDur = Math.round(fadeIn * 1000 * 0.6);
    const boxes = [], texts = [];
    let wi = 0;
    cg.lines.forEach((line, i) => {
      const lineTop = blockBottom - (n - i) * lh;
      const base = cssBaseline(cf, size, lineTop, lh);
      const w = line.reduce((s, x, j) => s + measure(x.em ? ef : cf, x.text, size) + (j ? space : 0), 0);
      boxes.push(rrect(cx - w / 2 - padX, base - cf.asc * size - padY, w + 2 * padX, (cf.asc + cf.desc) * size + 2 * padY, 14));
      const runs = line.map((x) => {
        const j = wi++;
        if (x.em) return `{\\fn${ef.ass}\\b${ef.bold}\\1c${col(ACCENT)}}${escText(x.text)}{\\fn${cf.ass}\\b${cf.bold}}`;
        // the spoken word takes the highlight colour (0.08 s), then returns (0.12 s)
        const next = cg.words[j + 1];
        const on = Math.max(x.start, cg.in);
        const offT = Math.max(next ? next.start : Math.min(x.end + 0.25, cg.out), x.start + 0.1, cg.in + 0.1);
        return `{\\1c${col(TEXT)}\\t(${rel(on, cg.in)},${rel(on + 0.08, cg.in)},\\1c${col(m.HL)})\\t(${rel(offT, cg.in)},${rel(offT + 0.12, cg.in)},\\1c${col(TEXT)})}${escText(x.text)}`;
      });
      texts.push({ top: assTop(cf, size, base), body: runs.join(" "), plainBody: line.map((x) => (x.em ? `{\\fn${ef.ass}\\b${ef.bold}}${escText(x.text)}{\\fn${cf.ass}\\b${cf.bold}}` : escText(x.text))).join(" ") });
    });
    add(0, cg.in, cg.out, `{\\an7\\move(0,14,0,0,0,${mvDur})${plain}\\1c${col(INK)}\\p1${fade(op, cg.in, cg.out, { 1: cap.scrim })}}${boxes.join(" ")}{\\p0}`);
    for (const t of texts) {
      const mv = `\\move(${r2(cx)},${r2(t.top + 14)},${r2(cx)},${r2(t.top)},0,${mvDur})`;
      add(1, cg.in, cg.out, `{\\an8${mv}${fontTag("inter-700", size)}${shadowTags({ y: 2, blur: 10 })}${fade(op, cg.in, cg.out, { 4: 0.55 })}}${t.plainBody}`);
      add(2, cg.in, cg.out, `{\\an8${mv}${fontTag("inter-700", size)}${plain}${fade(op, cg.in, cg.out, { 1: 1 })}}${t.body}`);
    }
  }

  // ── quote cards ──
  band = 20;
  for (const c of m.cards) {
    const full = c.style === "full";
    const size = m.cardSize(c);
    const qf = F["cormorant-700"], lh = 1.22 * size;
    const sf = F["inter-700"], sSize = portrait ? 26 : 20, sLs = 0.16 * sSize, sLh = 1.2 * sSize;
    const [qOpen, qClose] = m.quoteMarks;
    const items = c.shown.map((t, j) => {
      const text = (j === 0 ? qOpen : "") + t + (j === c.shown.length - 1 ? qClose : "");
      return { j, t, w: measure(qf, text, size) };
    });
    const space = measure(qf, " ", size);
    const boxL = m.S.pad + 18, boxW = W - 2 * boxL;
    const innerW = full ? boxW : boxW - 80;
    const lines = wrap(items, innerW, space, true);
    const src = upper(c.source);
    const qH = lines.length * lh, srcH = 30 + 3 + 22 + sLh;
    let qTop, boxTop = 0, boxH = 0;
    if (full) {
      const top = portrait ? Math.round(H * 0.14) + 20 : 80, bottom = H - (portrait ? Math.round(H * 0.35) : 110);
      qTop = top + (bottom - top - (qH + srcH)) / 2;
    } else {
      boxH = 34 + qH + srcH + 30;
      boxTop = H - cap.bottom - boxH;
      qTop = boxTop + 34;
    }
    const fo = Math.max(c.t + 0.7, c.end - 0.5);
    const t0 = c.t, t1 = fo + 0.5;
    const op = track(0, [{ t: t0, d: 0.6, to: 1, ease: "sine.inOut" }, { t: fo, d: 0.5, to: 0, ease: "sine.inOut" }]);
    const mvDur = 420; // .box rises 16 px over 0.7 s (power2.out)
    if (full) add(0, t0, t1, `{\\an7\\pos(0,0)${plain}\\1c${col(INK)}\\p1${fade(op, t0, t1, { 1: 0.82 })}}${rrect(0, 0, W, H, 0)}{\\p0}`);
    else {
      const bl = borderLeft(0, 0, boxW, boxH, 22, 4);
      add(0, t0, t1, `{\\an7\\move(${boxL},${r2(boxTop + 16)},${boxL},${r2(boxTop)},0,${mvDur})${plain}\\1c${col(INK)}\\p1${fade(op, t0, t1, { 1: 0.82 })}}${bl.inside}{\\p0}`);
      add(1, t0, t1, `{\\an7\\move(${boxL},${r2(boxTop + 16)},${boxL},${r2(boxTop)},0,${mvDur})${plain}\\1c${col(ACCENT)}\\p1${fade(op, t0, t1, { 1: 1 })}}${bl.edge}{\\p0}`);
    }
    // words: .45 until spoken, then 1 (0.12 s); text-shadow .4 rides on the word's opacity
    lines.forEach((line, i) => {
      const base = cssBaseline(qf, size, qTop + i * lh, lh);
      const top = assTop(qf, size, base);
      const x = full ? W / 2 - (i < lines.length - 1 ? space / 2 : 0) : boxL + 40;
      const an = full ? "\\an8" : "\\an7";
      const mv = `\\move(${r2(x)},${r2(top + 16)},${r2(x)},${r2(top)},0,${mvDur})`;
      const run = (shadow) => line.map((it) => {
        const ws = c.words[it.j];
        const on = Math.max(ws.start, c.t + 0.05);
        const wop = track(0.45, [{ t: on, d: 0.12, to: 1 }]);
        const both = { at: (t) => op.at(t) * wop.at(t), times: times(op, wop) };
        const tag = shadow ? fade(both, t0, t1, { 4: 0.4 }) : fade(both, t0, t1, { 1: 1 });
        const open = it.j === 0 ? `{\\1c${col(ACCENT)}}${escText(qOpen)}{\\1c${col(TEXT)}}` : "";
        const close = it.j === c.shown.length - 1 ? `{\\1c${col(ACCENT)}}${escText(qClose)}{\\1c${col(TEXT)}}` : "";
        return `{${tag}}${open}${escText(it.t)}${close}`;
      }).join(" ");
      add(3, t0, t1, `{${an}${mv}${fontTag("cormorant-700", size)}${shadowTags({ y: 2, blur: 16 })}}${run(true)}`);
      add(4, t0, t1, `{${an}${mv}${fontTag("cormorant-700", size)}${plain}\\1c${col(TEXT)}}${run(false)}`);
    });
    // source: a 120 px accent rule, then the uppercase source
    const ruleTop = qTop + qH + 30;
    const srcTop = ruleTop + 3 + 22;
    const sBase = cssBaseline(sf, sSize, srcTop, sLh);
    const rx = full ? W / 2 - 60 : boxL + 40;
    add(4, t0, t1, `{\\an7\\move(${r2(rx)},${r2(ruleTop + 16)},${r2(rx)},${r2(ruleTop)},0,${mvDur})${plain}\\1c${col(ACCENT)}\\p1${fade(op, t0, t1, { 1: 1 })}}${rrect(0, 0, 120, 3, 0)}{\\p0}`);
    const sx = full ? W / 2 : boxL + 40, sTop = assTop(sf, sSize, sBase);
    add(4, t0, t1, `{${full ? "\\an8" : "\\an7"}\\move(${r2(sx)},${r2(sTop + 16)},${r2(sx)},${r2(sTop)},0,${mvDur})${fontTag("inter-700", sSize)}\\fsp${r2(sLs)}${plain}\\1c${col(ACCENT)}${fade(op, t0, t1, { 1: 1 })}}${escText(src)}`);
  }

  // ── fades from / to black ──
  band = 30;
  if (m.startFade > 0) {
    const op = track(1, [{ t: 0, d: m.startFade, to: 0, ease: "power1.out" }]);
    add(0, 0, m.startFade + 0.02, `{\\an7\\pos(0,0)${plain}\\1c&H000000&\\p1${fade(op, 0, m.startFade + 0.02, { 1: 1 })}}${rrect(-2, -2, W + 4, H + 4, 0)}{\\p0}`);
  }
  if (m.endFade > 0) {
    const a = total - m.endFade;
    const op = track(0, [{ t: a, d: m.endFade, to: 1, ease: "power1.in" }]);
    add(0, a, total + 1, `{\\an7\\pos(0,0)${plain}\\1c&H000000&\\p1${fade(op, a, total + 1, { 1: 1 })}}${rrect(-2, -2, W + 4, H + 4, 0)}{\\p0}`);
  }

  // ── --guides: Instagram safe zones and grid crops (stills only) ──
  band = 40;
  if (m.guides) {
    const top = Math.round(H * 0.14), bot = Math.round(H * 0.35), side = Math.round(W * 0.06), railW = Math.round(W * 0.21), railH = Math.round(H * 0.4);
    const crop = (r) => Math.round((H - W * r) / 2);
    const zone = (x, y, w, h) => `{\\an7\\pos(0,0)${plain}\\1c&H3C00FF&\\1a${alpha(0.22)}\\p1}${rrect(x, y, w, h, 0)}{\\p0}`;
    const gl = [zone(0, 0, W, top), zone(0, H - bot, W, bot), zone(0, top, side, H - top - bot), zone(W - side, top, side, H - top - bot),
      `{\\an7\\pos(0,0)\\bord3\\shad0\\1a&HE6&\\3c&H3C00FF&\\p1}${rrect(W - railW, H - railH, railW, railH, 0)}{\\p0}`];
    const line = (y, label, c) => [`{\\an7\\pos(0,0)${plain}\\1c${c}\\p1}${rrect(0, y - 1.5, W, 3, 0)}{\\p0}`,
      `{\\an7\\pos(12,${y + 4})${fontTag("inter-700", 22)}\\bord0\\shad1\\4c&H000000&\\1c&HFFFFFF&}${label}`];
    gl.push(...line(crop(4 / 3), "3:4 grid", "&HFFD200&"), ...line(H - crop(4 / 3), "3:4 grid", "&HFFD200&"), ...line(crop(1), "1:1", "&H00D2FF&"), ...line(H - crop(1), "1:1", "&H00D2FF&"));
    gl.push(`{\\an7\\pos(${W - railW + 12},${H - railH + 4})${fontTag("inter-700", 22)}\\bord0\\shad1\\4c&H000000&\\1c&HFFFFFF&}buttons`);
    for (const g of gl) add(0, 0, total + 1, g);
  }

  const header = `[Script Info]
; Script-cut Reel overlay (build.mjs) — rendered by ffmpeg's ass filter
ScriptType: v4.00+
PlayResX: ${W}
PlayResY: ${H}
WrapStyle: 2
ScaledBorderAndShadow: yes
YCbCr Matrix: TV.709

[V4+ Styles]
Format: Name, Fontname, Fontsize, PrimaryColour, SecondaryColour, OutlineColour, BackColour, Bold, Italic, Underline, StrikeOut, ScaleX, ScaleY, Spacing, Angle, BorderStyle, Outline, Shadow, Alignment, MarginL, MarginR, MarginV, Encoding
Style: D,Inter,64,&H00FFFFFF,&H00FFFFFF,&H00000000,&H00000000,1,0,0,0,100,100,0,0,1,0,0,7,0,0,0,1

[Events]
Format: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text
`;
  events.sort((a, b) => a.t0 - b.t0 || a.layer - b.layer);
  return header + events.map((e) => `Dialogue: ${e.layer},${stamp(e.t0)},${stamp(e.t1)},D,,0,0,0,,${e.body}`).join("\n") + "\n";
}

// ffmpeg before 7.0 converts ASS colours with the BT.601 matrix whatever the video is (trac #9491), which
// shifts the gold accent on BT.709 footage. For those versions, rewrite each colour to the RGB whose
// BT.601 conversion lands on the BT.709 YCbCr of the intended colour.
export function compensateBt601(ass) {
  const toYuv = (r, g, b, kr, kb) => { const y = kr * r + (1 - kr - kb) * g + kb * b; return [y, (b - y) / (2 * (1 - kb)), (r - y) / (2 * (1 - kr))]; };
  const fromYuv = (y, u, v, kr, kb) => { const r = y + 2 * (1 - kr) * v, b = y + 2 * (1 - kb) * u; return [r, (y - kr * r - kb * b) / (1 - kr - kb), b]; };
  return ass.replace(/&H([0-9A-F]{2})([0-9A-F]{2})([0-9A-F]{2})&/g, (all, B, G, R) => {
    const [y, u, v] = toYuv(parseInt(R, 16), parseInt(G, 16), parseInt(B, 16), 0.2126, 0.0722);
    const [r, g, b] = fromYuv(y, u, v, 0.299, 0.114);
    return `&H${hex2(b)}${hex2(g)}${hex2(r)}&`;
  });
}
