import assert from 'node:assert/strict';
import test from 'node:test';
import { fillSensitivity } from '../sensitivity.mjs';

const dataset = {
    width: 3,
    height: 2,
    pixelSize: 10,
    elevations: new Float32Array([0, 12, 2, 2, 2, 2]),
};
const result = {
    observer: { column: 1, row: 1 },
    observerModel: { nominalElevationMeters: 2 },
    coverageCodes: Uint8Array.of(3, 5, 2, 4, 0, 1),
};

test('vertical sensitivity uses antenna height and nominal coverage', () => {
    const target = new Uint8Array(6).fill(255);
    assert.equal(fillSensitivity(target, dataset, result, 'vertical'), 4);
    assert.deepEqual([...target], [0, 181, 1, 1, 0, 1]);
});

test('along-flow projection respects direction, crop offsets and missing data', () => {
    const target = new Uint8Array(6);
    const flow = {
        column: 1, row: 0, width: 2, height: 2,
        east: Float32Array.of(0, NaN, 1, -1),
        north: Float32Array.of(1, NaN, 0, 0),
    };
    assert.equal(fillSensitivity(target, dataset, result, 'flow', flow), 2);
    assert.deepEqual([...target], [0, 181, 0, 0, 0, 255]);
});
