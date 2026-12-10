'use strict';
const test = require('node:test');
const assert = require('node:assert');
const renderer = require('../lib/renderer');
const enc = require('../lib/encoder');

test('satori renders a mustache template at the requested size', async () => {
    const tpl = '<div style="display:flex;width:100%;height:100%;background:#ff0000;color:#fff;font-size:40px">{{payload.t}}</div>';
    const img = await renderer.render(tpl, { payload: { t: 'Hi <b>' } }, { width: 120, height: 60 });
    assert.strictEqual(img.width, 120);
    assert.strictEqual(img.height, 60);
    // bottom-right corner is red background
    const o = (59 * 120 + 119) * 4;
    assert.deepStrictEqual([...img.data.subarray(o, o + 3)], [255, 0, 0]);
    // and quantises to red on a BWR panel
    const r = enc.encode(img, { width: 120, height: 60, rotation: 0, colorScheme: 1, layout: {} });
    assert.strictEqual(r.indices[59 * 120 + 119], 2);
});

test('mustache escapes HTML by default', () => {
    assert.strictEqual(renderer.renderTemplate('{{a}}|{{{a}}}', { a: '<b>' }), '&lt;b&gt;|<b>');
});

test('PNG round trip', () => {
    const img = { width: 2, height: 1, data: Buffer.from([255, 0, 0, 255, 0, 0, 255, 255]) };
    const back = renderer.decodePng(renderer.encodePng(img));
    assert.deepStrictEqual([...back.data], [...img.data]);
});
