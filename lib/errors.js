'use strict';

/** Some libraries (noble for one) reject with a plain string or nothing at all; everything here expects an Error. */
function asError(e) {
    if (e instanceof Error && e.message) return e;
    const text = e && e.message ? e.message : e;
    return new Error(text ? String(text) : 'Unknown error');
}

module.exports = { asError };
