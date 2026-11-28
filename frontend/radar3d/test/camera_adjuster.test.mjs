import assert from 'node:assert/strict';
import test from 'node:test';
import {
    directionFromLookAngles,
    flyMotionFromKeys,
    lookAnglesFromDirection,
} from '../camera_adjuster.js';

const DEGREE = Math.PI / 180;

function assertVectorClose(actual, expected, message) {
    assert.ok(
        Math.hypot(actual.x - expected.x, actual.y - expected.y, actual.z - expected.z) < 1e-9,
        `${message}: got ${JSON.stringify(actual)}`,
    );
}

test('look angles use the scene convention of north at -Z', () => {
    const north = lookAnglesFromDirection({ x: 0, y: 0, z: -1 });
    assert.ok(Math.abs(north.yaw) < 1e-12 && Math.abs(north.pitch) < 1e-12);
    // Facing east is a right turn from north, so yaw runs negative clockwise.
    assert.equal(lookAnglesFromDirection({ x: 1, y: 0, z: 0 }).yaw, -90 * DEGREE);
    assert.ok(Math.abs(lookAnglesFromDirection({ x: 0, y: 1, z: -0.0001 }).pitch - Math.PI / 2) < 0.03);
});

test('look angles survive a round trip through the direction vector', () => {
    const angles = { yaw: 1.1, pitch: -0.42 };
    const direction = directionFromLookAngles(angles.yaw, angles.pitch);
    const recovered = lookAnglesFromDirection(direction);
    assert.ok(Math.abs(recovered.yaw - angles.yaw) < 1e-9);
    assert.ok(Math.abs(recovered.pitch - angles.pitch) < 1e-9);
});

test('a degenerate direction falls back to level north', () => {
    assert.deepEqual(lookAnglesFromDirection({ x: 0, y: 0, z: 0 }), { yaw: 0, pitch: 0 });
});

test('pitch stops short of straight up so OrbitControls cannot twist the view', () => {
    const straightUp = lookAnglesFromDirection({ x: 0, y: 1, z: 0 });
    assert.ok(straightUp.pitch < Math.PI / 2);
    assert.ok(straightUp.pitch > Math.PI / 2 - 0.05);
});

test('fly keys move forward along the look direction and strafe horizontally', () => {
    assertVectorClose(flyMotionFromKeys(new Set(['w']), 0, 0), { x: 0, y: 0, z: -1 }, 'north');
    assertVectorClose(flyMotionFromKeys(new Set(['s']), 0, 0), { x: 0, y: 0, z: 1 }, 'south');
    assertVectorClose(flyMotionFromKeys(new Set(['d']), 0, 0), { x: 1, y: 0, z: 0 }, 'east');
    assertVectorClose(flyMotionFromKeys(new Set(['arrowleft']), 0, 0), { x: -1, y: 0, z: 0 }, 'west');
    // Strafing ignores pitch; only forward motion climbs or dives.
    assertVectorClose(flyMotionFromKeys(new Set(['d']), 0, 1), { x: 1, y: 0, z: 0 }, 'pitched strafe');
    assertVectorClose(flyMotionFromKeys(new Set(['w']), 0, Math.PI / 2), { x: 0, y: 1, z: 0 }, 'climb');
});

test('fly keys are world-vertical for lift and cancel when opposed', () => {
    assertVectorClose(flyMotionFromKeys(new Set([' ']), 2.3, 0.4), { x: 0, y: 1, z: 0 }, 'rise');
    assertVectorClose(flyMotionFromKeys(new Set(['c']), 2.3, 0.4), { x: 0, y: -1, z: 0 }, 'fall');
    assertVectorClose(flyMotionFromKeys(new Set(['w', 's']), 0.7, 0.2), { x: 0, y: 0, z: 0 }, 'opposed');
    assertVectorClose(flyMotionFromKeys(new Set(['x']), 0, 0), { x: 0, y: 0, z: 0 }, 'unbound key');
});

test('combined fly keys stay a unit vector so diagonals do not go faster', () => {
    const motion = flyMotionFromKeys(new Set(['w', 'd', ' ']), 0.9, 0.3);
    assert.ok(Math.abs(Math.hypot(motion.x, motion.y, motion.z) - 1) < 1e-9);
});

test('motion output reuses the caller buffer so the fly loop does not allocate', () => {
    const buffer = { x: 0, y: 0, z: 0 };
    assert.equal(flyMotionFromKeys(new Set(['w']), 0, 0, buffer), buffer);
    assert.equal(buffer.z, -1);
});
