import { readFileSync } from 'node:fs';
import { performance } from 'node:perf_hooks';
import { computeRadialViewshed } from '../analysis/viewshed.mjs';
import { createWasmViewshed } from '../analysis/wasm_viewshed.mjs';

const bytes = readFileSync(new URL('../analysis/wasm/viewshed.wasm', import.meta.url));
const start = performance.now();
const wasm = createWasmViewshed(bytes);
console.log(`Wasm ${bytes.byteLength} bytes, ${(performance.now() - start).toFixed(2)} ms to compile and instantiate`);

for (const [site, column, row] of [['hintereisferner', 530, 502], ['dickson_fjord', 500, 500]]) {
    const file = readFileSync(new URL(`../data/${site}/preview/elevation.f32`, import.meta.url));
    const elevations = new Float32Array(file.buffer, file.byteOffset, file.byteLength / 4);
    const options = {
        elevations, width: 1000, height: 1000, pixelSizeMeters: 40,
        observerColumn: column, observerRow: row, maxRangeMeters: 16000,
        verticalUncertaintyMeters: new Float32Array(elevations.length).fill(3),
        observerHeightUncertaintyMeters: 0.5,
        onProgress: () => {}, shouldCancel: () => false,
    };
    const samples = { js: [], wasm: [] };
    for (let i = 0; i < 15; i++) {
        const lanes = i % 2 ? ['wasm', 'js'] : ['js', 'wasm'];
        for (const lane of lanes) {
            const before = performance.now();
            const result = (lane === 'js' ? computeRadialViewshed : wasm)(options);
            if (!result || result.cancelled) throw new Error(`${site} ${lane} trace failed`);
            if (i >= 4) samples[lane].push(performance.now() - before);
        }
    }
    const median = values => values.sort((a, b) => a - b)[Math.floor(values.length / 2)];
    const jsMs = median(samples.js);
    const wasmMs = median(samples.wasm);
    console.log(`${site}: JS ${jsMs.toFixed(1)} ms, Wasm incl. copies ${wasmMs.toFixed(1)} ms (${(jsMs / wasmMs).toFixed(2)}×)`);
}
