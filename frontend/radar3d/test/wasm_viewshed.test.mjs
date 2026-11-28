import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { computeRadialViewshed } from '../analysis/viewshed.mjs';
import { createWasmViewshed } from '../analysis/wasm_viewshed.mjs';

const bytes = readFileSync(new URL('../analysis/wasm/viewshed.wasm', import.meta.url));
const compute = createWasmViewshed(bytes);

function compare(options) {
    const js = computeRadialViewshed(options);
    const wasm = compute(options);
    assert.ok(wasm);
    for (const key of ['minimumMask', 'nominalMask', 'maximumMask', 'observer', 'stats']) {
        assert.deepEqual(wasm[key], js[key], key);
    }
    // At a few cells hypot and sqrt round differently before Float32 storage.
    for (let i = 0; i < js.slantRangeMeters.length; i++) {
        const expected = js.slantRangeMeters[i];
        const observed = wasm.slantRangeMeters[i];
        assert.ok(expected === observed || Math.abs(expected - observed) < 0.002);
    }
}

for (const [site, column, row] of [
    ['hintereisferner', 530, 502], ['dickson_fjord', 500, 500],
]) {
    test(`Wasm agrees with JS for the ${site} preview`, () => {
        const raw = readFileSync(new URL(`../data/${site}/preview/elevation.f32`, import.meta.url));
        const elevations = new Float32Array(raw.buffer, raw.byteOffset, raw.byteLength / 4);
        const uncertainty = new Float32Array(elevations.length).fill(3);
        compare({
            elevations, width: 1000, height: 1000, pixelSizeMeters: 40,
            observerColumn: column, observerRow: row, maxRangeMeters: 16000,
            observerHeightMeters: 2, observerHeightUncertaintyMeters: 0.5,
            verticalUncertaintyMeters: uncertainty,
        });
    });
}

const odd = {
    elevations: Float32Array.from({ length: 35 }, (_, i) => i === 9 ? NaN : i % 7),
    width: 7, height: 5, pixelSizeMeters: 40,
    observerColumn: 3, observerRow: 2, maxRangeMeters: 160,
};

test('Wasm aligns odd rasters and leaves cached results valid across calls', () => {
    const previous = compute(odd);
    const stored = previous.nominalMask.slice();
    compare({ ...odd, observerColumn: 6 });
    assert.deepEqual(previous.nominalMask, stored);
});

test('Wasm reports progress and checks cancellation mid-trace', () => {
    let progress = 0;
    const cancelled = compute({
        ...odd,
        onProgress: p => { progress = p; },
        shouldCancel: () => progress > 0,
    });
    assert.ok(cancelled.cancelled);
    assert.ok(progress > 0 && progress < 1);
    compare(odd);
});

test('invalid uncertainty leaves validation to JS', () => {
    const uncertainty = new Float32Array(35);
    uncertainty[0] = -1;
    const options = { ...odd, verticalUncertaintyMeters: uncertainty };
    assert.equal(compute(options), null);
    assert.throws(() => computeRadialViewshed(options), /invalid vertical uncertainty/);
});
