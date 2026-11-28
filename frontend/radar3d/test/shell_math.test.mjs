import assert from 'node:assert/strict';
import test from 'node:test';
import { navigationOverlayState } from '../navigation_overlay.js';
import { cappedDevicePixelRatio } from '../render_policy.js';
import { pointerToNdc } from '../pointer_picker.js';
import { computeSlopeDegrees } from '../terrain_layer.js';

test('render resolution remains capped', () => {
    assert.equal(cappedDevicePixelRatio(3), 2);
    assert.equal(cappedDevicePixelRatio(1.5), 1.5);
    assert.equal(cappedDevicePixelRatio(undefined), 1);
});

test('terrain pointer coordinates map to normalized device coordinates', () => {
    const element = {
        getBoundingClientRect: () => ({ left: 100, top: 50, width: 400, height: 200 }),
    };
    assert.deepEqual(pointerToNdc({ clientX: 300, clientY: 150 }, element), { x: 0, y: 0 });
    assert.deepEqual(pointerToNdc({ clientX: 100, clientY: 50 }, element), { x: -1, y: 1 });
});

test('navigation overlay reports north-up orientation and a useful scale', () => {
    const state = navigationOverlayState({
        camera: { position: { x: 0, y: 1000, z: 1000 }, fov: 60 },
        target: { x: 0, y: 0, z: 0 },
        viewportWidth: 1200,
        viewportHeight: 800,
    });
    assert.equal(state.compassRotation, 0);
    assert.ok(state.meters > 0);
    assert.ok(state.pixels >= 36);
});

test('terrain gradients are expressed as slope degrees in the byte texture', () => {
    const flat = computeSlopeDegrees(new Float32Array(9).fill(100), 3, 3, 10);
    assert.equal(flat[4], 0);

    const fortyFiveDegrees = new Float32Array([
        0, 10, 20,
        0, 10, 20,
        0, 10, 20,
    ]);
    const slopes = computeSlopeDegrees(fortyFiveDegrees, 3, 3, 10);
    const decodedCenterDegrees = slopes[4] / 255 * 90;
    assert.ok(Math.abs(decodedCenterDegrees - 45) < 0.5);
});
