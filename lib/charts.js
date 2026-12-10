'use strict';
/**
 * Chart helpers for templates, exposed to Mustache as section lambdas under `chart`:
 *
 *   {{#chart.gauge}}{"value": {{payload.temp}}, "min": 0, "max": 40, "unit": "°C"}{{/chart.gauge}}
 *   {{#chart.sparkline}}{"values": "@payload.history", "width": 400, "height": 120}{{/chart.sparkline}}
 *
 * The section body is rendered with Mustache first, then parsed as JSON. A string value starting
 * with "@" is looked up in the message (e.g. "@payload.history"), which is how arrays are passed.
 * Each helper returns SVG (or flexbox HTML) sized in pixels, which Satori and Chromium both render.
 * Defaults use the pure inks e-paper panels can show; light greys would vanish.
 */

const INK = { black: '#000000', white: '#ffffff', red: '#ff0000', blue: '#0000ff', green: '#00ff00', yellow: '#ffff00' };
const FONT = 'Inter';

const esc = (s) => String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const num = (v, d) => (v === undefined || v === null || v === '' || Number.isNaN(Number(v)) ? d : Number(v));
const f1 = (n) => Math.round(n * 10) / 10;
const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));

function fmt(v, decimals) {
    if (typeof v !== 'number' || !Number.isFinite(v)) return String(v);
    if (decimals !== undefined) return v.toFixed(decimals);
    return Number.isInteger(v) ? String(v) : String(Math.round(v * 10) / 10);
}

function getPath(obj, path) {
    return String(path).split('.').reduce((o, k) => (o === undefined || o === null ? undefined : o[k]), obj);
}

function svg(w, h, body) {
    return `<svg width="${w}" height="${h}" viewBox="0 0 ${w} ${h}" xmlns="http://www.w3.org/2000/svg">${body}</svg>`;
}

function text(x, y, s, size, opts = {}) {
    return `<text x="${f1(x)}" y="${f1(y)}" font-family="${FONT}" font-size="${size}" font-weight="${opts.weight || 400}" ` +
        `text-anchor="${opts.anchor || 'middle'}" fill="${opts.color || INK.black}">${esc(s)}</text>`;
}

// Point on a circle, angle in degrees clockwise from 12 o'clock.
function polar(cx, cy, r, deg) {
    const a = (deg * Math.PI) / 180;
    return [cx + r * Math.sin(a), cy - r * Math.cos(a)];
}

/** Filled annular sector from angle a0 to a1 (degrees clockwise from 12 o'clock). */
function sector(cx, cy, rOut, rIn, a0, a1) {
    if (a1 - a0 >= 359.99) { // full ring: two halves (an arc cannot start and end at the same point)
        const mid = a0 + 180;
        return sector(cx, cy, rOut, rIn, a0, mid) + ' ' + sector(cx, cy, rOut, rIn, mid, a0 + 360);
    }
    const large = a1 - a0 > 180 ? 1 : 0;
    const [x0, y0] = polar(cx, cy, rOut, a0), [x1, y1] = polar(cx, cy, rOut, a1);
    const [x2, y2] = polar(cx, cy, rIn, a1), [x3, y3] = polar(cx, cy, rIn, a0);
    return `M ${f1(x0)} ${f1(y0)} A ${f1(rOut)} ${f1(rOut)} 0 ${large} 1 ${f1(x1)} ${f1(y1)} ` +
        `L ${f1(x2)} ${f1(y2)} A ${f1(rIn)} ${f1(rIn)} 0 ${large} 0 ${f1(x3)} ${f1(y3)} Z`;
}

function fraction(o) {
    const min = num(o.min, 0), max = num(o.max, 100);
    const v = num(o.value, min);
    return { v, min, max, frac: max === min ? 0 : clamp((v - min) / (max - min), 0, 1) };
}

/** Colour for a value: fixed `color`, or the first `zones` entry whose `upTo` the value does not exceed. */
function zoneColor(o, v, fallback) {
    if (Array.isArray(o.zones)) {
        for (const z of o.zones) if (z && (z.upTo === undefined || v <= Number(z.upTo))) return z.color || fallback;
    }
    return o.color || fallback;
}

// ---------------------------------------------------------------------------

/**
 * Arc gauge.
 * value, min=0, max=100, width=300, thickness=width/8, sweep=240 (degrees, 90..300),
 * color=red (or zones:[{upTo, color}]), track=white with black outline, label (default the value),
 * unit, decimals, fontSize, showMinMax=true
 */
function gauge(o) {
    const W = num(o.width, 300);
    const sweep = clamp(num(o.sweep, 240), 90, 300);
    const t = num(o.thickness, Math.round(W / 8));
    const r = W / 2 - 2;
    const cx = W / 2, cy = r + 2;
    const lowest = Math.max(0, -Math.cos((sweep / 2) * Math.PI / 180)) * r; // how far the ends drop below centre
    const fs = num(o.fontSize, Math.round(r * 0.42));
    const minMax = o.showMinMax !== false;
    const H = Math.ceil(cy + Math.max(lowest, fs * 0.45) + (minMax ? fs * 0.45 : 0) + 4);
    const { v, min, max, frac } = fraction(o);
    const a0 = -sweep / 2, a1 = sweep / 2;
    let body = `<path d="${sector(cx, cy, r, r - t, a0, a1)}" fill="${o.track || INK.white}" stroke="${INK.black}" stroke-width="2"/>`;
    if (frac > 0) body += `<path d="${sector(cx, cy, r - 1, r - t + 1, a0, a0 + sweep * frac)}" fill="${zoneColor(o, v, INK.red)}"/>`;
    const label = o.label !== undefined ? String(o.label) : fmt(v, o.decimals) + (o.unit ? o.unit : '');
    const ty = sweep <= 180 ? cy - 4 : cy + fs * 0.35;
    body += text(cx, ty, label, fs, { weight: 700 });
    if (minMax) {
        const [lx, ly] = polar(cx, cy, r - t / 2, a0), [rx] = polar(cx, cy, r - t / 2, a1);
        const my = Math.max(ly, cy) + fs * 0.55;
        body += text(lx, my, fmt(min), Math.round(fs * 0.4)) + text(rx, my, fmt(max), Math.round(fs * 0.4));
    }
    return svg(W, H, body);
}

/** Donut / ring progress. value, min, max, size=200, thickness=size/7, color (or zones), label, unit, decimals, fontSize */
function ring(o) {
    const S = num(o.size, 200);
    const t = num(o.thickness, Math.round(S / 7));
    const r = S / 2 - 2, c = S / 2;
    const { v, frac } = fraction(o);
    const circle = (rad) => `M ${f1(c - rad)} ${f1(c)} a ${f1(rad)} ${f1(rad)} 0 1 0 ${f1(2 * rad)} 0 a ${f1(rad)} ${f1(rad)} 0 1 0 ${f1(-2 * rad)} 0 Z`;
    let body = `<path d="${circle(r)} ${circle(r - t)}" fill="${o.track || INK.white}" stroke="${INK.black}" stroke-width="2" fill-rule="evenodd"/>`;
    if (frac > 0) body += `<path d="${sector(c, c, r - 1, r - t + 1, 0, 360 * frac)}" fill="${zoneColor(o, v, INK.blue)}"/>`;
    const fs = num(o.fontSize, Math.round((r - t) * 0.6));
    const label = o.label !== undefined ? String(o.label) : fmt(v, o.decimals) + (o.unit ? o.unit : '');
    body += text(c, c + fs * 0.35, label, fs, { weight: 700 });
    return svg(S, S, body);
}

/** Horizontal progress bar (HTML). value, min, max, width=300, height=24, color (or zones), label=false, fontSize */
function progress(o) {
    const W = num(o.width, 300), H = num(o.height, 24);
    const { v, frac } = fraction(o);
    const inner = Math.round((W - 4) * frac);
    const bar = `<div style="display:flex;width:${W}px;height:${H}px;border:2px solid #000000;background:#ffffff">` +
        `<div style="display:flex;width:${inner}px;height:${H - 4}px;background:${zoneColor(o, v, INK.black)}"></div></div>`;
    if (!o.label) return bar;
    const label = o.label === true ? fmt(v, o.decimals) + (o.unit || '') : String(o.label);
    return `<div style="display:flex;align-items:center">${bar}` +
        `<span style="margin-left:8px;font-size:${num(o.fontSize, Math.round(H * 0.9))}px">${esc(label)}</span></div>`;
}

/**
 * Bar chart. values (array or "@path"), labels, width=400, height=200, color=blue,
 * colors (per bar), highlightAbove + highlightColor=red, max (default largest value), min (default 0),
 * showValues=true, decimals, fontSize, gap (px between bars, default 25% of a slot)
 */
function bars(o) {
    const vals = (o.values || []).map((x) => num(x, 0));
    const W = num(o.width, 400), H = num(o.height, 200);
    const n = Math.max(1, vals.length);
    const fs = num(o.fontSize, 16);
    const labels = Array.isArray(o.labels) ? o.labels : [];
    const showValues = o.showValues !== false;
    const top = showValues ? fs + 4 : 2, bottom = labels.length ? fs + 6 : 2;
    const min = Math.min(num(o.min, 0), ...vals), max = Math.max(num(o.max, -Infinity), ...vals, min + 1e-9);
    const plotH = H - top - bottom;
    const y = (v) => top + plotH * (1 - (v - min) / (max - min));
    const slot = W / n, gap = num(o.gap, slot * 0.25), bw = Math.max(1, slot - gap);
    const zeroY = y(clamp(0, min, max));
    let body = '';
    vals.forEach((v, i) => {
        const x = i * slot + gap / 2;
        const yv = y(v);
        let color = (Array.isArray(o.colors) && o.colors[i]) || o.color || INK.blue;
        if (o.highlightAbove !== undefined && v > Number(o.highlightAbove)) color = o.highlightColor || INK.red;
        body += `<rect x="${f1(x)}" y="${f1(Math.min(yv, zeroY))}" width="${f1(bw)}" height="${f1(Math.max(1, Math.abs(zeroY - yv)))}" fill="${color}"/>`;
        if (showValues) body += text(x + bw / 2, Math.min(yv, zeroY) - 4, fmt(v, o.decimals), fs);
        if (labels[i] !== undefined) body += text(x + bw / 2, H - 4, labels[i], fs);
    });
    body += `<rect x="0" y="${f1(zeroY - 1)}" width="${W}" height="2" fill="${INK.black}"/>`;
    return svg(W, H, body);
}

/**
 * Line / sparkline. values (array or "@path"), width=400, height=120, color=black, strokeWidth=3,
 * fill (area colour, default none), dot=true (last point), dotColor=red, min/max (auto),
 * showMinMax=false (labels the range at the left), decimals, fontSize
 */
function sparkline(o) {
    const vals = (o.values || []).map((x) => num(x, NaN)).filter(Number.isFinite);
    const W = num(o.width, 400), H = num(o.height, 120);
    const sw = num(o.strokeWidth, 3);
    if (vals.length < 2) return svg(W, H, '');
    const min = num(o.min, Math.min(...vals)), max = num(o.max, Math.max(...vals));
    const fs = num(o.fontSize, 14);
    const pad = Math.max(sw, o.dot === false ? 0 : sw * 2 + 2);
    const left = o.showMinMax ? fs * 2.6 : pad;
    const x = (i) => left + (W - left - pad) * (i / (vals.length - 1));
    const y = (v) => pad + (H - 2 * pad) * (1 - (max === min ? 0.5 : (v - min) / (max - min)));
    const pts = vals.map((v, i) => `${f1(x(i))},${f1(y(v))}`);
    let body = '';
    if (o.fill) body += `<polygon points="${f1(x(0))},${H - pad} ${pts.join(' ')} ${f1(x(vals.length - 1))},${H - pad}" fill="${o.fill}"/>`;
    body += `<polyline points="${pts.join(' ')}" fill="none" stroke="${o.color || INK.black}" stroke-width="${sw}" stroke-linejoin="round" stroke-linecap="round"/>`;
    if (o.dot !== false) {
        body += `<circle cx="${f1(x(vals.length - 1))}" cy="${f1(y(vals[vals.length - 1]))}" r="${sw * 2}" fill="${o.dotColor || INK.red}"/>`;
    }
    if (o.showMinMax) {
        body += text(0, pad + fs * 0.4, fmt(max, o.decimals), fs, { anchor: 'start' }) +
            text(0, H - pad + fs * 0.3, fmt(min, o.decimals), fs, { anchor: 'start' });
    }
    return svg(W, H, body);
}

const CHARTS = { gauge, ring, progress, bars, sparkline };

// ---------------------------------------------------------------------------
// Mustache glue
// ---------------------------------------------------------------------------
const Mustache = require('mustache');
// Inside chart options {{value}} is escaped for a JSON string, not for HTML.
const jsonEscape = (v) => JSON.stringify(String(v)).slice(1, -1);

function resolveRefs(value, view) {
    if (typeof value === 'string' && value.startsWith('@')) return getPath(view, value.slice(1));
    if (Array.isArray(value)) return value.map((v) => resolveRefs(v, view));
    if (value && typeof value === 'object') {
        const o = {};
        for (const [k, v] of Object.entries(value)) o[k] = resolveRefs(v, view);
        return o;
    }
    return value;
}

/** Parse a helper's options: render Mustache in the body (JSON-escaped), JSON.parse, resolve "@path". */
function parseOptions(name, body, render, view) {
    const htmlEscape = Mustache.escape;
    Mustache.escape = jsonEscape; // rendering is synchronous, so this cannot leak into other renders
    let src;
    try { src = render(body).trim(); } finally { Mustache.escape = htmlEscape; }
    if (!src) return {};
    let opts;
    try { opts = JSON.parse(src); } catch (e) {
        throw new Error(`chart.${name}: options must be JSON (${e.message}). Got: ${src.slice(0, 120)}`);
    }
    return resolveRefs(opts, view);
}

/** The `chart` object to put in a Mustache view. */
function helpers(view) {
    const out = {};
    for (const [name, fn] of Object.entries(CHARTS)) {
        out[name] = () => (body, render) => fn(parseOptions(name, body, render, view));
    }
    return out;
}

module.exports = { helpers, ...CHARTS, sector };
