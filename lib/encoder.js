'use strict';
/**
 * Turn an RGBA image into an OpenDisplay frame:
 *   rotate to the panel's native orientation -> quantise to the panel palette (optionally dithered)
 *   -> map palette indices to panel codes -> pack (with the DisplayConfig frame layout).
 * Pixel format: https://opendisplay.org/protocol/display-data-format.html
 */

const { COLOR_SCHEME } = require('./protocol');

// ---------------------------------------------------------------------------
// Palettes. Index order is the order the panel codes below are defined against.
// ---------------------------------------------------------------------------
const hex = (h) => [parseInt(h.slice(1, 3), 16), parseInt(h.slice(3, 5), 16), parseInt(h.slice(5, 7), 16)];

const BLACK = '#000000', WHITE = '#ffffff', YELLOW = '#ffff00', RED = '#ff0000',
    BLUE = '#0000ff', GREEN = '#00ff00', ORANGE = '#ff8000';

const IDEAL = {
    [COLOR_SCHEME.MONO]: [BLACK, WHITE],
    [COLOR_SCHEME.BWR]: [BLACK, WHITE, RED],
    [COLOR_SCHEME.BWY]: [BLACK, WHITE, YELLOW],
    [COLOR_SCHEME.BWRY]: [BLACK, WHITE, YELLOW, RED],
    [COLOR_SCHEME.BWGBRY]: [BLACK, WHITE, YELLOW, RED, BLUE, GREEN],
    [COLOR_SCHEME.GRAY4]: [BLACK, '#555555', '#aaaaaa', WHITE],
    [COLOR_SCHEME.GRAY16]: Array.from({ length: 16 }, (_, i) => {
        const v = (i * 17).toString(16).padStart(2, '0');
        return `#${v}${v}${v}`;
    }),
    [COLOR_SCHEME.SEVEN_COLOR]: [BLACK, WHITE, YELLOW, RED, BLUE, GREEN, ORANGE]
};

// Measured appearance (CIE L*a*b*) of a Waveshare 7.3" Spectra 6, from py-opendisplay (MIT).
// Matching against what the ink really looks like gives better photos; flat UI colours
// usually look better against the ideal palette.
const MEASURED_LAB = {
    [COLOR_SCHEME.BWGBRY]: [
        [17.887, 11.442, -12.320], [100, 0, 0], [95.839, -10.662, 95.278],
        [37.328, 51.678, 37.127], [45.339, 17.649, -52.916], [47.654, -20.735, 14.825]
    ]
};

function labToRgb([L, a, b]) {
    const fy = (L + 16) / 116, fx = fy + a / 500, fz = fy - b / 200;
    const f = (t) => (t ** 3 > 0.008856 ? t ** 3 : (t - 16 / 116) / 7.787);
    const X = 0.95047 * f(fx), Y = 1.0 * f(fy), Z = 1.08883 * f(fz);
    const lin = [
        3.2404542 * X - 1.5371385 * Y - 0.4985314 * Z,
        -0.9692660 * X + 1.8760108 * Y + 0.0415560 * Z,
        0.0556434 * X - 0.2040259 * Y + 1.0572252 * Z
    ];
    return lin.map((c) => {
        const v = c <= 0.0031308 ? 12.92 * c : 1.055 * c ** (1 / 2.4) - 0.055;
        return Math.max(0, Math.min(255, Math.round(v * 255)));
    });
}

function normaliseScheme(scheme) {
    return scheme === COLOR_SCHEME.BWGBRY_SPLIT ? COLOR_SCHEME.BWGBRY : scheme;
}

/** Palette as RGB triples. `mode` is 'ideal' or 'measured' (falls back to ideal). */
function palette(scheme, mode = 'ideal') {
    scheme = normaliseScheme(scheme);
    if (mode === 'measured' && MEASURED_LAB[scheme]) return MEASURED_LAB[scheme].map(labToRgb);
    const p = IDEAL[scheme];
    if (!p) throw new Error(`Unsupported colour scheme ${scheme}`);
    return p.map(hex);
}

// ---------------------------------------------------------------------------
// Geometry
// ---------------------------------------------------------------------------

/** Size to draw at, as the viewer sees it: width/height swap for 90/270 degree mounting. */
function logicalSize(display) {
    const r = display.rotation & 3;
    return r % 2 ? { width: display.height, height: display.width } : { width: display.width, height: display.height };
}

/**
 * Rotate an RGBA image clockwise by rotation*90 degrees (OpenDisplay Rotation semantics),
 * then fit (centre-crop / pad white) to native width x height.
 */
function toNative(img, display) {
    const r = display.rotation & 3;
    const { width: sw, height: sh, data: src } = img;
    const rw = r % 2 ? sh : sw, rh = r % 2 ? sw : sh;
    const W = display.width, H = display.height;
    const out = Buffer.alloc(W * H * 4, 255);
    const ox = Math.floor((W - rw) / 2), oy = Math.floor((H - rh) / 2);
    for (let y = 0; y < rh; y++) {
        const ty = y + oy;
        if (ty < 0 || ty >= H) continue;
        for (let x = 0; x < rw; x++) {
            const tx = x + ox;
            if (tx < 0 || tx >= W) continue;
            // (x,y) in the rotated image -> (sx,sy) in the source
            let sx, sy;
            if (r === 0) { sx = x; sy = y; } else if (r === 1) { sx = y; sy = sh - 1 - x; } else if (r === 2) { sx = sw - 1 - x; sy = sh - 1 - y; } else { sx = sw - 1 - y; sy = x; }
            const si = (sy * sw + sx) * 4, di = (ty * W + tx) * 4;
            // composite over white
            const a = src[si + 3] / 255;
            out[di] = src[si] * a + 255 * (1 - a);
            out[di + 1] = src[si + 1] * a + 255 * (1 - a);
            out[di + 2] = src[si + 2] * a + 255 * (1 - a);
            out[di + 3] = 255;
        }
    }
    return { width: W, height: H, data: out };
}

// ---------------------------------------------------------------------------
// Quantisation
// ---------------------------------------------------------------------------
const toLin = (v) => { v /= 255; return v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4; };
const LIN = Float32Array.from({ length: 256 }, (_, i) => toLin(i));

const KERNELS = {
    'floyd-steinberg': { div: 16, taps: [[1, 0, 7], [-1, 1, 3], [0, 1, 5], [1, 1, 1]] },
    atkinson: { div: 8, taps: [[1, 0, 1], [2, 0, 1], [-1, 1, 1], [0, 1, 1], [1, 1, 1], [0, 2, 1]] },
    stucki: { div: 42, taps: [[1, 0, 8], [2, 0, 4], [-2, 1, 2], [-1, 1, 4], [0, 1, 8], [1, 1, 4], [2, 1, 2], [-2, 2, 1], [-1, 2, 2], [0, 2, 4], [1, 2, 2], [2, 2, 1]] }
};

/**
 * Map each pixel to the nearest palette entry. Matching and error diffusion run in linear
 * light with a perceptual (Rec.709 luma) weighting. Returns Uint8Array of palette indices.
 */
function quantise(img, pal, dither = 'none') {
    const { width: W, height: H, data } = img;
    const pl = pal.map((c) => c.map((v) => LIN[v]));
    const wts = [0.2126, 0.7152, 0.0722].map((w) => w + 0.2); // keep chroma relevant
    const nearest = (r, g, b) => {
        let best = 0, bd = Infinity;
        for (let i = 0; i < pl.length; i++) {
            const dr = r - pl[i][0], dg = g - pl[i][1], db = b - pl[i][2];
            const d = wts[0] * dr * dr + wts[1] * dg * dg + wts[2] * db * db;
            if (d < bd) { bd = d; best = i; }
        }
        return best;
    };
    const out = new Uint8Array(W * H);
    const kernel = KERNELS[dither];
    if (!kernel) {
        const cache = new Map();
        for (let i = 0, p = 0; i < out.length; i++, p += 4) {
            const key = (data[p] << 16) | (data[p + 1] << 8) | data[p + 2];
            let idx = cache.get(key);
            if (idx === undefined) { idx = nearest(LIN[data[p]], LIN[data[p + 1]], LIN[data[p + 2]]); cache.set(key, idx); }
            out[i] = idx;
        }
        return out;
    }
    const buf = new Float32Array(W * H * 3);
    for (let i = 0, p = 0; i < W * H; i++, p += 4) {
        buf[i * 3] = LIN[data[p]]; buf[i * 3 + 1] = LIN[data[p + 1]]; buf[i * 3 + 2] = LIN[data[p + 2]];
    }
    for (let y = 0; y < H; y++) {
        // serpentine scan reduces directional artefacts
        const rev = y & 1;
        for (let k = 0; k < W; k++) {
            const x = rev ? W - 1 - k : k;
            const i = y * W + x;
            const r = buf[i * 3], g = buf[i * 3 + 1], b = buf[i * 3 + 2];
            const idx = nearest(r, g, b);
            out[i] = idx;
            const er = r - pl[idx][0], eg = g - pl[idx][1], eb = b - pl[idx][2];
            for (const [dx0, dy, w] of kernel.taps) {
                const dx = rev ? -dx0 : dx0;
                const nx = x + dx, ny = y + dy;
                if (nx < 0 || nx >= W || ny >= H) continue;
                const j = (ny * W + nx) * 3, f = w / kernel.div;
                buf[j] += er * f; buf[j + 1] += eg * f; buf[j + 2] += eb * f;
            }
        }
    }
    return out;
}

// ---------------------------------------------------------------------------
// Packing
// ---------------------------------------------------------------------------
const GRAY4_CODES = { base: [3, 1, 2, 0], v2: [3, 2, 1, 0] };
const GRAY4_V2_PANELS = new Set([0x0028, 0x0048]);

/**
 * Palette indices -> list of code planes for the scheme, plus bits per code and each plane's white.
 */
function toPlanes(indices, scheme, panelIc) {
    const n = indices.length;
    const map = (fn) => { const o = new Uint8Array(n); for (let i = 0; i < n; i++) o[i] = fn(indices[i]); return o; };
    switch (scheme) {
        case COLOR_SCHEME.MONO:
            return { bits: 1, planes: [map((v) => (v === 1 ? 1 : 0))], whites: [1] };
        case COLOR_SCHEME.BWR: // black (0,0) white (1,0) red (1,1)
            return { bits: 1, planes: [map((v) => (v === 1 || v === 2 ? 1 : 0)), map((v) => (v === 2 ? 1 : 0))], whites: [1, 0] };
        case COLOR_SCHEME.BWY: // black (0,0) white (1,0) yellow (0,1)
            return { bits: 1, planes: [map((v) => (v === 1 ? 1 : 0)), map((v) => (v === 2 ? 1 : 0))], whites: [1, 0] };
        case COLOR_SCHEME.BWRY: // codes 0 black, 1 white, 2 yellow, 3 red
            return { bits: 2, planes: [map((v) => v & 3)], whites: [1] };
        case COLOR_SCHEME.BWGBRY: { // codes 0 black, 1 white, 2 yellow, 3 red, 5 blue, 6 green
            const lut = [0, 1, 2, 3, 5, 6];
            return { bits: 4, planes: [map((v) => lut[v] ?? 0)], whites: [1] };
        }
        case COLOR_SCHEME.GRAY4: {
            const t = GRAY4_V2_PANELS.has(panelIc) ? GRAY4_CODES.v2 : GRAY4_CODES.base;
            return { bits: 1, planes: [map((v) => t[v] & 1), map((v) => (t[v] >> 1) & 1)], whites: [t[3] & 1, (t[3] >> 1) & 1] };
        }
        case COLOR_SCHEME.GRAY16:
            return { bits: 4, planes: [map((v) => v & 15)], whites: [15] };
        case COLOR_SCHEME.SEVEN_COLOR:
            return { bits: 4, planes: [map((v) => v & 15)], whites: [1] };
        default:
            throw new Error(`Unsupported colour scheme ${scheme}`);
    }
}

const SCAN = { COLUMN_MAJOR: 1, MIRROR_X: 2, MIRROR_Y: 4, LSB_FIRST: 8 };

function foldOrder(h) {
    const o = [];
    for (let lo = 0, hi = h - 1; lo <= hi; lo++, hi--) { o.push(hi); if (lo !== hi) o.push(lo); }
    return o;
}

/** Resolve the DisplayConfig layout against a panel (mirrors py-opendisplay resolve_layout). */
function resolveLayout(layout = {}, bits, width, height, planes) {
    const L = { frameSplit: 0, frameScan: 0, partWidth: 0, partStride: 0, planeInvert: 0, pixelPack: 0, rowOrder: 0, ...layout };
    let cellBits = bits;
    if (L.pixelPack === 1) {
        if (bits !== 2) throw new Error('pixel_pack NIBBLE is only for 2-bit codes');
        cellBits = 4;
    } else if (L.pixelPack) throw new Error(`Unknown pixel_pack ${L.pixelPack}`);
    if (L.rowOrder > 2) throw new Error(`Unknown row_order ${L.rowOrder}`);
    if (L.frameScan & ~0x0f) throw new Error(`Unknown frame_scan bits 0x${L.frameScan.toString(16)}`);
    if (L.rowOrder === 2 && (bits !== 2 || cellBits !== 2 || height % 2 || (L.frameScan & SCAN.COLUMN_MAJOR))) {
        throw new Error('row_order INTERLEAVE cannot be used with this panel/scheme');
    }
    let parts = 1, partWidth = width, partStride = 0;
    if (L.frameSplit === 1) {
        if (planes !== 1) throw new Error('frame_split HALVES is only for one-plane schemes');
        parts = 2;
        partWidth = L.partWidth || Math.floor(width / 2);
        partStride = L.partStride || partWidth;
        if ((partWidth * cellBits) % 8 || (partStride * bits) % 8 || partStride >= width) {
            throw new Error('frame_split part geometry does not fall on byte boundaries');
        }
    } else if (L.frameSplit) {
        throw new Error(`Unknown frame_split ${L.frameSplit}`);
    } else if (L.partWidth || L.partStride) {
        throw new Error('part_width/part_stride must be 0 without frame_split');
    }
    return { L, parts, partWidth, partStride, cellBits };
}

function packPlane(codes, width, height, geo, white, planeIdx) {
    const { L, parts, partWidth, partStride, cellBits } = geo;
    const per = 8 / cellBits;
    const rowBytes = Math.ceil(partWidth / per);
    const lsb = !!(L.frameScan & SCAN.LSB_FIRST);
    const mirrorX = !!(L.frameScan & SCAN.MIRROR_X), mirrorY = !!(L.frameScan & SCAN.MIRROR_Y);
    const invert = L.planeInvert & (1 << planeIdx) ? 0xff : 0;
    const out = [];
    for (let part = 0; part < parts; part++) {
        const start = part * partStride;
        // block: height x partWidth of codes
        let rows = [];
        for (let y = 0; y < height; y++) {
            const row = new Uint8Array(partWidth);
            for (let c = 0; c < partWidth; c++) {
                const col = start + c;
                row[c] = col < width ? codes[y * width + col] : white;
            }
            rows.push(mirrorX ? row.reverse() : row);
        }
        if (mirrorY) rows.reverse();
        if (L.rowOrder === 1) rows = foldOrder(height).map((i) => rows[i]);
        else if (L.rowOrder === 2) {
            const r2 = [];
            for (let i = 0; i < height; i += 2) {
                const a = rows[i], b = rows[i + 1], m = new Uint8Array(partWidth * 2);
                for (let c = 0; c < partWidth; c++) { m[c * 2] = b[c]; m[c * 2 + 1] = a[c]; }
                r2.push(m);
            }
            rows = r2;
        }
        const packedRows = rows.map((row) => {
            const rb = Math.ceil(row.length / per);
            const o = Buffer.alloc(rb);
            for (let c = 0; c < row.length; c++) {
                const slot = c % per;
                const shift = lsb ? slot * cellBits : (per - 1 - slot) * cellBits;
                o[Math.floor(c / per)] |= (row[c] & ((1 << cellBits) - 1)) << shift;
            }
            return o;
        });
        let partBuf;
        if (L.frameScan & SCAN.COLUMN_MAJOR) {
            partBuf = Buffer.alloc(rowBytes * packedRows.length);
            let k = 0;
            for (let c = 0; c < rowBytes; c++) for (const r of packedRows) partBuf[k++] = r[c];
        } else {
            partBuf = Buffer.concat(packedRows);
        }
        if (invert) for (let i = 0; i < partBuf.length; i++) partBuf[i] ^= 0xff;
        out.push(partBuf);
    }
    return Buffer.concat(out);
}

/** Expected frame size in bytes for a display. */
function frameSize(display) {
    let scheme = display.colorScheme, layout = display.layout;
    if (scheme === COLOR_SCHEME.BWGBRY_SPLIT) { scheme = COLOR_SCHEME.BWGBRY; layout = { frameSplit: 1 }; }
    const { bits, planes } = toPlanes(new Uint8Array(1), scheme, display.panelIc);
    const geo = resolveLayout(layout, bits, display.width, display.height, planes.length);
    const rows = geo.L.rowOrder === 2 ? display.height / 2 : display.height;
    const rowLen = geo.L.rowOrder === 2 ? geo.partWidth * 2 : geo.partWidth;
    return planes.length * geo.parts * rows * Math.ceil(rowLen * geo.cellBits / 8);
}

/**
 * Encode an RGBA image (logical orientation) for a display.
 * @param {{width:number,height:number,data:Buffer}} img
 * @param {object} display parsed DisplayConfig (width, height, rotation, colorScheme, layout, panelIc)
 * @param {{dither?:string, palette?:'ideal'|'measured'}} opts
 * @returns {{frame:Buffer, indices:Uint8Array, native:{width,height}, preview:{width,height,data}}}
 */
function encode(img, display, opts = {}) {
    let scheme = display.colorScheme, layout = display.layout;
    if (scheme === COLOR_SCHEME.BWGBRY_SPLIT) {
        scheme = COLOR_SCHEME.BWGBRY;
        layout = { frameSplit: 1 };
    }
    const native = toNative(img, display);
    const pal = palette(scheme, opts.palette);
    const indices = quantise(native, pal, opts.dither || 'none');
    const { bits, planes, whites } = toPlanes(indices, scheme, display.panelIc);
    const geo = resolveLayout(layout, bits, native.width, native.height, planes.length);
    const frame = Buffer.concat(planes.map((p, i) => packPlane(p, native.width, native.height, geo, whites[i], i)));
    return { frame, indices, native: { width: native.width, height: native.height }, preview: preview(indices, display, scheme) };
}

/** Render palette indices back to RGBA in the logical (viewer) orientation, using ideal colours. */
function preview(indices, display, scheme) {
    const pal = palette(scheme, 'ideal');
    const W = display.width, H = display.height, r = display.rotation & 3;
    const lw = r % 2 ? H : W, lh = r % 2 ? W : H;
    const data = Buffer.alloc(lw * lh * 4);
    for (let y = 0; y < lh; y++) {
        for (let x = 0; x < lw; x++) {
            // logical (x,y) -> native (nx,ny): inverse of toNative's rotation
            let nx, ny;
            if (r === 0) { nx = x; ny = y; } else if (r === 1) { nx = W - 1 - y; ny = x; } else if (r === 2) { nx = W - 1 - x; ny = H - 1 - y; } else { nx = y; ny = H - 1 - x; }
            const c = pal[indices[ny * W + nx]], o = (y * lw + x) * 4;
            data[o] = c[0]; data[o + 1] = c[1]; data[o + 2] = c[2]; data[o + 3] = 255;
        }
    }
    return { width: lw, height: lh, data };
}

module.exports = { encode, frameSize, logicalSize, palette, quantise, toPlanes, toNative, packPlane, resolveLayout, KERNELS };
