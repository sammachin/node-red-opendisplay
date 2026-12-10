'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const charts = require('../lib/charts');
const renderer = require('../lib/renderer');
const enc = require('../lib/encoder');

test('helpers render via Mustache with values from msg', () => {
    const out = renderer.renderTemplate('{{#chart.gauge}}{"value": {{payload.t}}, "max": 40, "unit": "°C"}{{/chart.gauge}}', { payload: { t: 21.4 } });
    assert.match(out, /^<svg /);
    assert.match(out, />21\.4°C<\/text>/);
});

test('"@path" pulls arrays from msg', () => {
    const out = renderer.renderTemplate('{{#chart.sparkline}}{"values": "@payload.h", "width": 100, "height": 50}{{/chart.sparkline}}', { payload: { h: [1, 5, 3] } });
    const pts = out.match(/<polyline points="([^"]+)"/)[1].split(' ');
    assert.strictEqual(pts.length, 3);
});

test('HTML-escaped values still parse as JSON', () => {
    const out = renderer.renderTemplate('{{#chart.ring}}{"value": 50, "label": "{{name}}"}{{/chart.ring}}', { name: 'A "quoted" <b> & co' });
    assert.match(out, /A &quot;quoted&quot; &lt;b&gt; &amp; co/);
});

test('helpers do not shadow msg properties', () => {
    assert.strictEqual(renderer.renderTemplate('{{bars}}', { bars: 'mine' }), 'mine');
});

test('bad JSON gives a useful error', () => {
    assert.throws(() => renderer.renderTemplate('{{#chart.gauge}}{value: 1}{{/chart.gauge}}', {}), /chart\.gauge: options must be JSON/);
});

test('zones pick the colour for the value', () => {
    const zones = [{ upTo: 10, color: '#0000ff' }, { upTo: 20, color: '#00ff00' }, { color: '#ff0000' }];
    assert.match(charts.gauge({ value: 5, max: 30, zones }), /fill="#0000ff"/);
    assert.match(charts.gauge({ value: 15, max: 30, zones }), /fill="#00ff00"/);
    assert.match(charts.gauge({ value: 25, max: 30, zones }), /fill="#ff0000"/);
});

test('gauge at min draws no value arc; values are clamped', () => {
    const empty = charts.gauge({ value: 0 });
    assert.strictEqual((empty.match(/<path /g) || []).length, 1);
    assert.doesNotThrow(() => charts.gauge({ value: 500, max: 100 }));
});

test('bars: one rect per value plus the baseline, highlight above threshold', () => {
    const out = charts.bars({ values: [1, 30, 5], labels: ['a', 'b', 'c'], highlightAbove: 10 });
    assert.strictEqual((out.match(/<rect /g) || []).length, 4);
    assert.strictEqual((out.match(/fill="#ff0000"/g) || []).length, 1);
});

test('progress is HTML with an inner bar proportional to the value', () => {
    const out = charts.progress({ value: 50, width: 104 });
    assert.match(out, /width:50px/);
});

test('example dashboard renders with satori', async () => {
    const tpl = fs.readFileSync(path.join(__dirname, '../examples/dashboard-template.html'), 'utf8');
    const msg = { payload: { title: 'T', time: '1', temperature: 21, humidity: 40, battery: 10, history: [1, 2, 3], energy: [1, 2] } };
    const img = await renderer.render(tpl, msg, { width: 600, height: 448 });
    const r = enc.encode(img, { width: 600, height: 448, rotation: 0, colorScheme: 7, layout: {} });
    const used = new Set(r.indices);
    for (const ink of [0, 1, 3, 4, 5]) assert.ok(used.has(ink), `ink ${ink} used`); // black white red blue green
});
