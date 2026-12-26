'use strict';
const test = require('node:test');
const assert = require('node:assert');
const renderer = require('../lib/renderer');

test('emoji resolve to bundled artwork, with and without U+FE0F and as sequences', () => {
    for (const e of ['🎄', '☀️', '☀', '1️⃣', '🇬🇧', '👍🏽', '👨‍👩‍👧', '🏳️‍🌈', '❤️‍🔥', '👁️‍🗨️']) {
        assert.match(renderer.emojiImage(e) || '', /^data:image\/svg\+xml;base64,/, e);
    }
    assert.strictEqual(renderer.emojiImage('zz'), null);
});

test('emoji from msg render in colour with satori', async () => {
    const img = await renderer.render('<span style="font-size:80px">{{icon}}</span>', { icon: '❤️' }, { width: 120, height: 120 });
    let red = 0;
    for (let i = 0; i < img.data.length; i += 4) if (img.data[i] > 180 && img.data[i + 1] < 90) red++;
    assert.ok(red > 1000, `red pixels: ${red}`);
});
