'use strict';
/**
 * Buttons, NFC taps and LEDs.
 *
 * Buttons are reported in the BLE advertisement: manufacturer data (company id 0x2446) carries 11 "dynamic"
 * bytes, and each binary-inputs config packet (0x25) names the byte its buttons report into:
 *   bits 0-2 button id, bits 3-6 press count, bit 7 pressed.
 * An NFC reader (0x2A) reports into its own byte: bit 0 field present, bits 1-7 tap counter.
 * LEDs are driven with command 0x0073 and a 12-byte flash pattern.
 */

const DYNAMIC_BYTES = 11;

// ---------------------------------------------------------------------------
// Config
// ---------------------------------------------------------------------------

/** Buttons, NFC and LEDs a display has, from its parsed config packets. */
function parseIo(packets) {
    const buttons = [];
    let nfc = null, leds = 0;
    for (const { type, data: d } of packets) {
        if (type === 0x21) leds++;
        if (type === 0x25 && d[15] < DYNAMIC_BYTES) {
            for (let pin = 0; pin < 8; pin++) {
                if (d[3 + pin] !== 0xff) buttons.push({ button: buttons.length + 1, byte: d[15], id: pin });
            }
        }
        // flags bit 0 = enabled, mode 0 = no field detect
        if (type === 0x2a && !nfc && (d[3] & 1) && d[4] !== 0xff && d[5] !== 0 && d[12] < DYNAMIC_BYTES) nfc = { byte: d[12] };
    }
    return { buttons, nfc, leds };
}

// ---------------------------------------------------------------------------
// Buttons
// ---------------------------------------------------------------------------

/** The 11 dynamic bytes of an advertisement, or null (not OpenDisplay, old format, or display not configured). */
function dynamicBytes(md) {
    if (!md || md.length < 16 || md[0] !== 0x46 || md[1] !== 0x24) return null;
    const d = md.subarray(2, 2 + DYNAMIC_BYTES);
    return d.every((b) => b === 0xff) ? null : Buffer.from(d);
}

/**
 * Turns successive advertisements into events: { button: 1.. | 'nfc', event: 'press'|'release'|'tap', count }.
 * The first advertisement only sets the baseline, so old presses are not replayed.
 */
class ButtonTracker {
    constructor({ buttons = [], nfc = null }) {
        this.buttons = buttons;
        this.nfc = nfc;
        this.bytes = [...new Set(buttons.map((b) => b.byte))];
        this.last = null;
        this.held = new Set(); // button numbers
    }

    number(byte, id) {
        const b = this.buttons.find((x) => x.byte === byte && x.id === id);
        return b ? b.button : null;
    }

    update(md) {
        const cur = dynamicBytes(md);
        const prev = this.last;
        this.last = cur;
        if (!cur) { this.held.clear(); return []; }
        const events = [];
        for (const byte of this.bytes) {
            const raw = cur[byte], id = raw & 7, count = (raw >> 3) & 15, pressed = !!(raw & 0x80);
            const n = this.number(byte, id);
            if (!prev) { if (pressed && n) this.held.add(n); continue; }
            if (raw === prev[byte]) continue;
            const emit = (button, event) => {
                events.push({ button, event, count });
                if (event === 'press') this.held.add(button); else this.held.delete(button);
            };
            if (!pressed && count === 0) {
                // Pressing a second button zeroes the first one's count, so this can be its release.
                if (n && this.held.has(n)) { emit(n, 'release'); continue; }
                // Otherwise the display restarted: anything held is no longer reported.
                for (const b of this.buttons) if (b.byte === byte && this.held.has(b.button)) emit(b.button, 'release');
                continue;
            }
            if (!n) continue;
            // The byte only changes when this button does, so a gap means an advertisement was missed.
            const sameButton = (prev[byte] & 7) === id;
            const prevCount = (prev[byte] >> 3) & 15;
            if (pressed) {
                if (this.held.has(n)) emit(n, 'release');
                emit(n, 'press');
            } else {
                const wasHeld = this.held.has(n);
                if (wasHeld) emit(n, 'release');
                if (!wasHeld || (sameButton && count > prevCount)) { emit(n, 'press'); emit(n, 'release'); }
            }
        }
        if (this.nfc && prev && (cur[this.nfc.byte] >> 1) !== (prev[this.nfc.byte] >> 1) && cur[this.nfc.byte] >> 1) {
            events.push({ button: 'nfc', event: 'tap', count: cur[this.nfc.byte] >> 1 });
        }
        return events;
    }
}

// ---------------------------------------------------------------------------
// LED
// ---------------------------------------------------------------------------
const COLORS = {
    red: 0xe0, green: 0x1c, blue: 0x03, yellow: 0xfc, cyan: 0x1f, magenta: 0xe3, purple: 0x62,
    orange: 0xe8, white: 0xff
};

/** Colour name or #rrggbb to the firmware's RGB332 byte. */
function ledColor(c) {
    const s = String(c === undefined || c === null ? '' : c).trim().toLowerCase();
    if (Object.prototype.hasOwnProperty.call(COLORS, s)) return COLORS[s];
    const short = /^#?([0-9a-f])([0-9a-f])([0-9a-f])$/.exec(s);
    const m = /^#?([0-9a-f]{6})$/.exec(short ? short.slice(1).map((x) => x + x).join('') : s);
    if (!m) throw new Error(`Unknown LED colour "${c}": use ${Object.keys(COLORS).join(', ')} or #rrggbb`);
    const v = parseInt(m[1], 16);
    return ((v >> 16) & 0xe0) | (((v >> 8) & 0xe0) >> 3) | ((v & 0xc0) >> 6);
}

function int(name, v, def, min, max) {
    if (v === undefined || v === null || v === '') return def;
    const n = Math.round(Number(v));
    if (!Number.isFinite(n) || n < min || n > max) throw new Error(`LED ${name} must be ${min} to ${max}`);
    return n;
}

const isOff = (v) => v === false || v === 'off' || v === 0;

/**
 * 12-byte flash pattern.
 *   { color, flashes, gap }            same colour, `gap` ms dark between flashes
 *   { colors: [a, b, c], flashes, gap } up to three colours in turn; `flashes` repeats the whole set
 *   { off: true }                      stop
 * `length` 1-15 sets how long each flash stays lit (15 is roughly 170 ms at full brightness).
 */
function ledPattern(o) {
    const buf = Buffer.alloc(12);
    if (o.off) return buf; // mode 0: every target stops, including those without the LED stop command
    const colors = (Array.isArray(o.colors) && o.colors.length ? o.colors : [o.color]).map(ledColor);
    if (colors.length > 3) throw new Error('LED patterns take at most 3 colours');
    const flashes = int('flashes', o.flashes, 3, 1, 254);
    const gap = int('gap', o.gap, 300, 0, 25500);
    const brightness = int('brightness', o.brightness, 16, 1, 16);
    const length = int('length', o.length, 15, 1, 15);
    buf[0] = ((brightness - 1) << 4) | 1;
    colors.forEach((c, i) => {
        buf[1 + i * 3] = c;
        buf[2 + i * 3] = length; // blink count; the high nibble (delay between blinks) stays 0
        buf[3 + i * 3] = Math.round(gap / 100);
    });
    buf[10] = flashes - 1;
    return buf;
}

/** Merge a message payload over the node's settings. Accepts "red", "off", false or an options object. */
function ledOptions(payload, defaults = {}) {
    if (isOff(payload)) return { ...defaults, off: true };
    if (typeof payload === 'string' && payload.trim()) {
        return isOff(payload.trim().toLowerCase()) ? { ...defaults, off: true } : { ...defaults, color: payload };
    }
    if (payload && typeof payload === 'object' && !Array.isArray(payload) && !Buffer.isBuffer(payload)) {
        const o = { ...defaults, ...payload };
        if (payload.color !== undefined && payload.colors === undefined) delete o.colors;
        if (isOff(payload.color)) o.off = true;
        return o;
    }
    return { ...defaults };
}

module.exports = { parseIo, dynamicBytes, ButtonTracker, ledColor, ledPattern, ledOptions };
