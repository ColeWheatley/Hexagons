import assert from 'node:assert/strict';
import test from 'node:test';
import { PerspectiveCamera, Vector3 } from 'three';
import { CursorPin, pinScale } from '../cursor_pin.js';

test('pin scale holds a constant apparent size as the camera pulls back', () => {
    const near = pinScale(1_000, 48);
    const far = pinScale(4_000, 48);
    assert.ok(near > 0);
    assert.ok(Math.abs(far / near - 4) < 1e-9);
    assert.ok(pinScale(1_000, 90) > near);
    assert.equal(pinScale(0, 48), 1);
});

test('the hover pin only reports a change when the picture actually changes', () => {
    const pin = new CursorPin({ color: 0x25dfc1 });
    assert.equal(pin.group.visible, false);
    assert.equal(pin.setPoint(null), false);

    assert.equal(pin.setPoint(new Vector3(10, 20, 30)), true);
    assert.equal(pin.group.visible, true);
    assert.deepEqual(pin.group.position.toArray(), [10, 20, 30]);

    // Terrain picks snap to a raster cell, so sub-cell moves repeat the point.
    assert.equal(pin.setPoint(new Vector3(10, 20, 30)), false);
    assert.equal(pin.setPoint(new Vector3(11, 20, 30)), true);

    assert.equal(pin.setPoint(null), true);
    assert.equal(pin.group.visible, false);
    assert.equal(pin.setPoint(null), false);
    pin.dispose();
});

test('a hidden pin ignores camera rescaling', () => {
    const camera = new PerspectiveCamera(48, 1.6, 1, 100_000);
    camera.position.set(0, 1_000, 0);
    const pin = new CursorPin({ color: 0xff6b9d, floating: false });

    pin.updateForCamera(camera);
    assert.equal(pin.group.scale.x, 1);

    pin.setPoint(new Vector3(0, 0, 0));
    pin.updateForCamera(camera);
    assert.ok(Math.abs(pin.group.scale.x - pinScale(1_000, 48)) < 1e-9);
    pin.dispose();
});
