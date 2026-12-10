'use strict';
const test = require('node:test');
const assert = require('node:assert');
const enc = require('../lib/encoder');
const P = require('../lib/protocol');

const C = { K: [0, 0, 0], W: [255, 255, 255], R: [255, 0, 0], Y: [255, 255, 0], B: [0, 0, 255], G: [0, 255, 0] };

/** RGBA image from a row of colour letters. */
function row(letters) {
    const px = letters.split('');
    const data = Buffer.alloc(px.length * 4);
    px.forEach((l, i) => { data.set([...C[l], 255], i * 4); });
    return { width: px.length, height: 1, data };
}
const disp = (scheme, width, height = 1, extra = {}) => ({ width, height, rotation: 0, colorScheme: scheme, layout: {}, ...extra });

// Worked examples from https://opendisplay.org/protocol/display-data-format.html
test('MONO: W B W W B B W B -> 0xB2', () => {
    const r = enc.encode(row('WKWWKKWK'), disp(P.COLOR_SCHEME.MONO, 8));
    assert.deepStrictEqual([...r.frame], [0xb2]);
});

test('BWR: two planes, red sets both', () => {
    // plane0 1011 1010 = 0xBA, plane1 0010 1000 = 0x28
    const r = enc.encode(row('WKRWRKWK'), disp(P.COLOR_SCHEME.BWR, 8));
    assert.deepStrictEqual([...r.frame], [0xba, 0x28]);
});

test('BWY: yellow is (0,1)', () => {
    const r = enc.encode(row('WKYWYKWK'), disp(P.COLOR_SCHEME.BWY, 8));
    assert.deepStrictEqual([...r.frame], [0b10010010, 0b00101000]);
});

test('BWRY: W B Y R -> 0x4B', () => {
    const r = enc.encode(row('WKYR'), disp(P.COLOR_SCHEME.BWRY, 4));
    assert.deepStrictEqual([...r.frame], [0x4b]);
});

test('BWGBRY: B,W=0x01 Y,BL=0x25 R,G=0x36', () => {
    const r = enc.encode(row('KWYBRG'), disp(P.COLOR_SCHEME.BWGBRY, 6));
    assert.deepStrictEqual([...r.frame], [0x01, 0x25, 0x36]);
});

test('rows are padded to whole bytes with zero bits', () => {
    const img = { width: 3, height: 2, data: Buffer.alloc(3 * 2 * 4, 255) };
    const r = enc.encode(img, disp(P.COLOR_SCHEME.MONO, 3, 2));
    assert.deepStrictEqual([...r.frame], [0xe0, 0xe0]);
});

test('frame_split HALVES sends the left half then the right half', () => {
    const r = enc.encode(row('KKWWRRGG'), disp(P.COLOR_SCHEME.BWGBRY, 8, 1, { layout: { frameSplit: 1 } }));
    assert.deepStrictEqual([...r.frame], [0x00, 0x11, 0x33, 0x66]);
    // retired scheme 8 means the same thing
    const r8 = enc.encode(row('KKWWRRGG'), disp(P.COLOR_SCHEME.BWGBRY_SPLIT, 8));
    assert.deepStrictEqual(r8.frame, r.frame);
});

test('frame_scan MIRROR_X and LSB_FIRST', () => {
    const d = disp(P.COLOR_SCHEME.MONO, 8, 1, { layout: { frameScan: 2 } });
    assert.deepStrictEqual([...enc.encode(row('WKWWKKWK'), d).frame], [0x4d]);
    const d2 = disp(P.COLOR_SCHEME.MONO, 8, 1, { layout: { frameScan: 8 } });
    assert.deepStrictEqual([...enc.encode(row('WKWWKKWK'), d2).frame], [0x4d]);
});

test('frameSize matches encoded length', () => {
    for (const [s, w, h] of [[0, 296, 128], [1, 400, 300], [3, 250, 122], [4, 800, 480], [5, 400, 300], [6, 100, 50], [8, 800, 480]]) {
        const d = disp(s, w, h);
        const img = { width: w, height: h, data: Buffer.alloc(w * h * 4, 200) };
        assert.strictEqual(enc.encode(img, d).frame.length, enc.frameSize(d), `scheme ${s}`);
    }
});

test('rotation: logical size swaps and preview round-trips', () => {
    for (const rotation of [0, 1, 2, 3]) {
        const d = disp(P.COLOR_SCHEME.BWGBRY, 6, 4, { rotation });
        const ls = enc.logicalSize(d);
        assert.deepStrictEqual(ls, rotation % 2 ? { width: 4, height: 6 } : { width: 6, height: 4 });
        // distinct colour per position, from the 6 inks
        const inks = [C.K, C.W, C.Y, C.R, C.B, C.G];
        const data = Buffer.alloc(ls.width * ls.height * 4);
        for (let i = 0; i < ls.width * ls.height; i++) data.set([...inks[(i * 5 + Math.floor(i / 3)) % 6], 255], i * 4);
        const r = enc.encode({ ...ls, data }, d);
        assert.deepStrictEqual(r.preview.data, data, `rotation ${rotation}`);
    }
});

test('rotation 90 puts the logical top-left at native top-right', () => {
    // native 8 wide x 3 tall, rotation 1 -> draw at 3 wide x 8 tall
    const d = disp(P.COLOR_SCHEME.MONO, 8, 3, { rotation: 1 });
    const ls = enc.logicalSize(d); // 3 x 8
    const data = Buffer.alloc(ls.width * ls.height * 4, 255);
    data.set([0, 0, 0, 255], 0); // logical (0,0) black
    const r = enc.encode({ ...ls, data }, d);
    // clockwise: logical top-left -> native top-right (x=7, y=0)
    assert.deepStrictEqual([...r.frame], [0xfe, 0xff, 0xff]);
});

test('dithering produces only palette colours and mixes for mid tones', () => {
    const w = 32, h = 32;
    const img = { width: w, height: h, data: Buffer.alloc(w * h * 4, 128) };
    const r = enc.encode(img, disp(P.COLOR_SCHEME.MONO, w, h), { dither: 'floyd-steinberg' });
    const ones = [...r.indices].filter((v) => v === 1).length;
    assert.ok(ones > w * h * 0.1 && ones < w * h * 0.9, `white ratio ${ones / (w * h)}`);
});

test('invalid layouts are refused', () => {
    assert.throws(() => enc.frameSize(disp(P.COLOR_SCHEME.BWR, 8, 1, { layout: { frameSplit: 1 } })));
    assert.throws(() => enc.frameSize(disp(P.COLOR_SCHEME.MONO, 8, 1, { layout: { pixelPack: 1 } })));
});
