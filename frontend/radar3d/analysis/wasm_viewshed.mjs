import { recommendedAzimuthBinCount } from './viewshed.mjs';

const align8 = bytes => Math.ceil(bytes / 8) * 8;
const align4 = bytes => Math.ceil(bytes / 4) * 4;
const STAT_KEYS = [
    'candidates', 'evaluated', 'minimumVisible', 'nominalVisible', 'maximumVisible',
    'enforcedNominal', 'enforcedMaximum', 'azimuthBins', 'radialBins',
];

// A single worker runs one synchronous trace at a time. Each trace copies the
// outputs so later traces and memory growth cannot alter the cached viewshed.
export function createWasmViewshed(bytes) {
    let shouldCancel;
    let reportProgress;
    const module = new WebAssembly.Module(bytes);
    const { exports } = new WebAssembly.Instance(module, {
        env: {
            should_cancel: () => Number(shouldCancel?.() === true),
            report_progress: progress => reportProgress?.(progress),
            hypot_cells: (east, south) => Math.hypot(east, south),
        },
    });
    const { memory, viewshed_run: run, __heap_base: heapBase } = exports;
    const elevationOffset = align8(heapBase.value);

    return function computeWasmViewshed(args) {
        const {
            elevations, width, height, observerColumn, observerRow, pixelSizeMeters,
            maxRangeMeters, observerHeightMeters = 2, verticalUncertaintyMeters = 0,
            observerHeightUncertaintyMeters = 0, effectiveEarthRadiusFactor = 4 / 3,
            azimuthBinCount, angularToleranceRadians = 1e-12,
        } = args;
        const count = width * height;
        const scalar = typeof verticalUncertaintyMeters === 'number';
        // All other inputs use JS's existing validation and numeric behavior.
        if (!(elevations instanceof Float32Array) || elevations.length !== count
            || ![width, height, observerColumn, observerRow].every(Number.isInteger)
            || width < 1 || height < 1 || count > 4_000_000
            || observerColumn < 0 || observerColumn >= width || observerRow < 0 || observerRow >= height
            || ![pixelSizeMeters, maxRangeMeters, observerHeightMeters, observerHeightUncertaintyMeters,
                effectiveEarthRadiusFactor, angularToleranceRadians].every(Number.isFinite)
            || pixelSizeMeters <= 0 || maxRangeMeters < 0 || observerHeightUncertaintyMeters < 0
            || angularToleranceRadians < 0 || (scalar
                ? !Number.isFinite(verticalUncertaintyMeters) || verticalUncertaintyMeters < 0
                : !(verticalUncertaintyMeters instanceof Float32Array) || verticalUncertaintyMeters.length !== count)) {
            return null;
        }
        const radius = Math.ceil(maxRangeMeters / pixelSizeMeters);
        const bins = azimuthBinCount == null
            ? recommendedAzimuthBinCount(maxRangeMeters, pixelSizeMeters) : Math.trunc(Number(azimuthBinCount));
        if (!Number.isInteger(bins) || bins < 8 || bins > 131072 || radius > 100_000) return null;
        if (args.shouldCancel?.()) return { cancelled: true };

        const uncertaintyOffset = elevationOffset + 4 * count;
        const scratch = align8(uncertaintyOffset + (scalar ? 0 : 4 * count));
        // Keep these offsets in sync with viewshed.rs. The horizons and slant
        // ranges need their natural alignment, including on odd-sized rasters.
        const masks = scratch + align8(4 * (count + radius + 1)) + 24 * bins;
        const slant = masks + align4(3 * count);
        const statsOffset = slant + 4 * count;
        const needed = statsOffset + 4 * STAT_KEYS.length;
        if (needed > memory.buffer.byteLength) memory.grow(Math.ceil((needed - memory.buffer.byteLength) / 65536));
        new Float32Array(memory.buffer, elevationOffset, count).set(elevations);
        if (!scalar) new Float32Array(memory.buffer, uncertaintyOffset, count).set(verticalUncertaintyMeters);

        let status;
        shouldCancel = args.shouldCancel;
        reportProgress = args.onProgress;
        try {
            status = run(elevationOffset, scalar ? 0 : uncertaintyOffset, width, height,
                observerColumn, observerRow, pixelSizeMeters, maxRangeMeters, observerHeightMeters,
                scalar ? verticalUncertaintyMeters : 0, observerHeightUncertaintyMeters,
                effectiveEarthRadiusFactor, bins, angularToleranceRadians, scratch);
        } finally {
            shouldCancel = reportProgress = undefined;
        }
        if (status === 5) return { cancelled: true };
        if (status !== 0) return null;

        const ground = elevations[observerRow * width + observerColumn];
        const uncertainty = scalar ? verticalUncertaintyMeters : verticalUncertaintyMeters[observerRow * width + observerColumn];
        const values = new Uint32Array(memory.buffer, statsOffset, STAT_KEYS.length);
        return {
            cancelled: false,
            minimumMask: new Uint8Array(memory.buffer, masks, count).slice(),
            nominalMask: new Uint8Array(memory.buffer, masks + count, count).slice(),
            maximumMask: new Uint8Array(memory.buffer, masks + 2 * count, count).slice(),
            slantRangeMeters: new Float32Array(memory.buffer, slant, count).slice(),
            observer: {
                column: observerColumn,
                row: observerRow,
                groundElevationMeters: ground,
                nominalElevationMeters: ground + observerHeightMeters,
                minimumElevationMeters: ground - uncertainty + observerHeightMeters - observerHeightUncertaintyMeters,
                maximumElevationMeters: ground + uncertainty + observerHeightMeters + observerHeightUncertaintyMeters,
            },
            stats: Object.fromEntries(STAT_KEYS.map((key, index) => [key, values[index]])),
        };
    };
}
