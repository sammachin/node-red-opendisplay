'use strict';
/**
 * HTML template -> RGBA image.
 *   engine 'satori'  : satori (HTML/CSS subset, flexbox) -> SVG -> resvg. Pure JS/WASM, light.
 *   engine 'chromium': headless Chromium via puppeteer (optional dependency). Full HTML/CSS.
 */

const fs = require('fs');
const path = require('path');
const Mustache = require('mustache');
const { PNG } = require('pngjs');
const charts = require('./charts');

// ---------------------------------------------------------------------------
// Fonts (satori needs explicit TTF/OTF/WOFF data; WOFF2 is not supported)
// ---------------------------------------------------------------------------
let defaultFonts = null;
function loadDefaultFonts() {
    if (defaultFonts) return defaultFonts;
    const dir = path.dirname(require.resolve('@fontsource/inter/package.json'));
    defaultFonts = [400, 700].map((weight) => ({
        name: 'Inter',
        weight,
        style: 'normal',
        data: fs.readFileSync(path.join(dir, 'files', `inter-latin-${weight}-normal.woff`))
    }));
    return defaultFonts;
}

const fontCache = new Map();
/**
 * Extra fonts: [{ name, path, weight?, style? }]. Paths must be .ttf, .otf or .woff.
 */
function loadFonts(extra = []) {
    const fonts = [...loadDefaultFonts()];
    for (const f of extra) {
        if (!f || !f.path) continue;
        if (/\.woff2$/i.test(f.path)) throw new Error(`WOFF2 fonts are not supported by the satori engine: ${f.path}`);
        let data = fontCache.get(f.path);
        if (!data) { data = fs.readFileSync(f.path); fontCache.set(f.path, data); }
        fonts.push({ name: f.name, weight: Number(f.weight) || 400, style: f.style || 'normal', data });
    }
    return fonts;
}

// ---------------------------------------------------------------------------
// Emoji: Inter has no emoji glyphs, so satori asks for artwork (Twemoji, bundled SVGs, no network)
// ---------------------------------------------------------------------------
let emojiDir = null;
const emojiCache = new Map();

/** Twemoji SVG for one emoji (a full grapheme, e.g. a ZWJ sequence) as a data URI, or null. */
function emojiImage(text) {
    if (emojiCache.has(text)) return emojiCache.get(text);
    if (!emojiDir) emojiDir = path.dirname(require.resolve('@twemoji/svg/package.json'));
    const points = [...text].map((c) => c.codePointAt(0).toString(16));
    // File names usually omit the U+FE0F variation selector, but some ZWJ sequences keep it.
    const names = [points.join('-'), points.filter((p) => p !== 'fe0f').join('-')];
    let uri = null;
    for (const name of names) {
        const file = path.join(emojiDir, `${name}.svg`);
        if (fs.existsSync(file)) {
            uri = `data:image/svg+xml;base64,${fs.readFileSync(file).toString('base64')}`;
            break;
        }
    }
    emojiCache.set(text, uri);
    return uri;
}

// ---------------------------------------------------------------------------
// Templates
// ---------------------------------------------------------------------------
function renderTemplate(template, view) {
    // Chart helpers live under `chart` so they never shadow message properties.
    const v = view && typeof view === 'object' ? { ...view } : {};
    v.chart = charts.helpers(view || {});
    return Mustache.render(template, v);
}

// ---------------------------------------------------------------------------
// Satori engine
// ---------------------------------------------------------------------------
let satoriMods = null;
async function satoriModules() {
    if (!satoriMods) {
        const [{ default: satori }, { html }] = await Promise.all([import('satori'), import('satori-html')]);
        const { Resvg } = require('@resvg/resvg-js');
        satoriMods = { satori, html, Resvg };
    }
    return satoriMods;
}

async function renderSatori(markup, width, height, opts = {}) {
    const { satori, html, Resvg } = await satoriModules();
    // Wrap so the template always fills the canvas, white by default, Inter as base font.
    const wrapped = `<div style="display:flex;flex-direction:column;width:${width}px;height:${height}px;` +
        `background:#ffffff;color:#000000;font-family:Inter">${markup}</div>`;
    const svg = await satori(html(wrapped), {
        width,
        height,
        fonts: loadFonts(opts.fonts),
        embedFont: true,
        loadAdditionalAsset: async (code, text) => (code === 'emoji' && emojiImage(text)) || []
    });
    const rendered = new Resvg(svg, {
        fitTo: { mode: 'original' },
        background: '#ffffff',
        font: { loadSystemFonts: false },
        shapeRendering: opts.antialias === false ? 1 : 2,
        textRendering: opts.antialias === false ? 0 : 1
    }).render();
    return { width: rendered.width, height: rendered.height, data: Buffer.from(rendered.pixels) };
}

// ---------------------------------------------------------------------------
// Chromium engine (optional)
// ---------------------------------------------------------------------------
let browserPromise = null;
let browserUsers = 0;

function loadPuppeteer() {
    for (const name of ['puppeteer', 'puppeteer-core']) {
        try { return require(name); } catch (e) { /* try next */ }
    }
    throw new Error('Chromium engine needs puppeteer: run "npm install puppeteer" in your Node-RED user directory');
}

async function getBrowser(opts) {
    if (!browserPromise) {
        const puppeteer = loadPuppeteer();
        const launch = { headless: true, args: ['--no-sandbox', '--disable-gpu', '--font-render-hinting=none'] };
        if (opts.executablePath) launch.executablePath = opts.executablePath;
        browserPromise = puppeteer.launch(launch).catch((err) => { browserPromise = null; throw err; });
    }
    return browserPromise;
}

async function renderChromium(markup, width, height, opts = {}) {
    const browser = await getBrowser(opts);
    const page = await browser.newPage();
    try {
        await page.setViewport({ width, height, deviceScaleFactor: 1 });
        const doc = /<html[\s>]/i.test(markup) ? markup
            : `<!DOCTYPE html><html><head><meta charset="utf-8"><style>html,body{margin:0;padding:0;` +
              `width:${width}px;height:${height}px;overflow:hidden;background:#fff;color:#000;` +
              `font-family:sans-serif}</style></head><body>${markup}</body></html>`;
        await page.setContent(doc, { waitUntil: 'networkidle0', timeout: opts.timeout || 15000 });
        const png = await page.screenshot({ type: 'png', clip: { x: 0, y: 0, width, height } });
        return decodePng(Buffer.from(png));
    } finally {
        await page.close().catch(() => {});
    }
}

function acquireChromium() { browserUsers++; }
async function releaseChromium() {
    browserUsers = Math.max(0, browserUsers - 1);
    if (browserUsers === 0 && browserPromise) {
        const p = browserPromise;
        browserPromise = null;
        try { (await p).close(); } catch (e) { /* ignore */ }
    }
}

// ---------------------------------------------------------------------------
// PNG helpers
// ---------------------------------------------------------------------------
function decodePng(buf) {
    const png = PNG.sync.read(buf);
    return { width: png.width, height: png.height, data: png.data };
}

function encodePng(img) {
    const png = new PNG({ width: img.width, height: img.height });
    img.data.copy ? img.data.copy(png.data) : png.data.set(img.data);
    return PNG.sync.write(png);
}

/**
 * Render a Mustache HTML template at width x height.
 * @param {string} template
 * @param {object} view  values for the template
 * @param {{engine?:'satori'|'chromium', width:number, height:number, fonts?:Array, antialias?:boolean}} opts
 */
async function render(template, view, opts) {
    const markup = renderTemplate(template, view);
    const engine = opts.engine || 'satori';
    if (engine === 'chromium') return renderChromium(markup, opts.width, opts.height, opts);
    return renderSatori(markup, opts.width, opts.height, opts);
}

module.exports = { render, renderTemplate, emojiImage, decodePng, encodePng, acquireChromium, releaseChromium };
