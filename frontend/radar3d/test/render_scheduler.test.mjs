import assert from 'node:assert/strict';
import test from 'node:test';
import { RenderScheduler } from '../render_scheduler.js';

test('scheduler sleeps after a clean frame and wakes for changes', () => {
    let callback = null;
    let renders = 0;
    const scheduler = new RenderScheduler({
        frame: ({ requested }) => {
            if (requested) renders++;
            return false;
        },
        requestAnimationFrame: fn => { callback = fn; return 1; },
        cancelAnimationFrame: () => {},
        document: null,
    });

    scheduler.start();
    assert.equal(typeof callback, 'function');
    callback(1);
    assert.equal(renders, 1);
    assert.equal(scheduler.rafId, null);

    scheduler.request('test');
    callback(2);
    assert.equal(renders, 2);
    assert.equal(scheduler.rafId, null);
});

test('continuous holds keep frames scheduled until release', () => {
    const callbacks = [];
    const scheduler = new RenderScheduler({
        frame: () => false,
        requestAnimationFrame: fn => { callbacks.push(fn); return callbacks.length; },
        cancelAnimationFrame: () => {},
        document: null,
    });
    scheduler.start();
    scheduler.hold('camera');
    callbacks.shift()(1);
    assert.equal(callbacks.length, 1);
    scheduler.release('camera');
    callbacks.shift()(2);
    assert.equal(callbacks.length, 0);
});
