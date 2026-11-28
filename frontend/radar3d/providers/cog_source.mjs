// Shared Cloud-Optimized GeoTIFF access helpers for the radar3d data providers.
//
// Every remote read goes through a byte-counting fetch client so the caller
// can surface real download totals in the loading overlay, and through the
// caller's AbortSignal so Cancel works end-to-end. Only web platform APIs are
// used (fetch, AbortController); the module runs in windows, workers and Node.

import { fromCustomClient } from 'geotiff';

export function createAbortError() {
    if (typeof DOMException !== 'undefined') {
        return new DOMException('The operation was aborted.', 'AbortError');
    }
    const error = new Error('The operation was aborted.');
    error.name = 'AbortError';
    return error;
}

export function throwIfAborted(signal) {
    if (signal && signal.aborted) throw createAbortError();
}

function mergeSignals(a, b) {
    if (!a) return b || undefined;
    if (!b || a === b) return a;
    if (typeof AbortSignal !== 'undefined' && typeof AbortSignal.any === 'function') {
        return AbortSignal.any([a, b]);
    }
    return a;
}

/**
 * Byte tracker shared by all downloads of one buildSite() run.
 * `onChange` is invoked (throttled by the subscriber) after every counted
 * response body so progress UI can show live byte totals.
 */
export function createByteTracker(onChange) {
    const tracker = {
        bytesLoaded: 0,
        requestCount: 0,
        onChange: typeof onChange === 'function' ? onChange : null,
        add(byteCount) {
            tracker.bytesLoaded += byteCount;
            tracker.requestCount += 1;
            if (tracker.onChange) tracker.onChange(tracker);
        },
    };
    return tracker;
}

class TrackedResponse {
    constructor(response, tracker) {
        this.response = response;
        this.tracker = tracker;
    }

    get status() {
        return this.response.status;
    }

    get ok() {
        return this.response.status >= 200 && this.response.status <= 299;
    }

    getHeader(name) {
        return this.response.headers.get(name) || undefined;
    }

    async getData() {
        const data = await this.response.arrayBuffer();
        if (this.tracker) this.tracker.add(data.byteLength);
        return data;
    }
}

/**
 * Duck-typed geotiff.js client (same contract as its internal FetchClient)
 * that counts payload bytes and honors an outer AbortSignal.
 */
export class CountingFetchClient {
    constructor(url, { tracker = null, signal = null } = {}) {
        this.url = url;
        this.tracker = tracker;
        this.signal = signal;
    }

    async request({ headers, signal } = {}) {
        const response = await fetch(this.url, {
            headers,
            signal: mergeSignals(this.signal, signal),
        });
        if (!response.ok && response.status !== 206) {
            // geotiff.js swallows the status into a generic message; tag it
            // here so callers can distinguish a missing ocean tile (404).
            const error = new Error(`HTTP ${response.status} for ${this.url}`);
            error.name = 'CogHttpError';
            error.cogStatus = response.status;
            error.cogUrl = this.url;
            throw error;
        }
        return new TrackedResponse(response, this.tracker);
    }
}

export function isNotFoundError(error) {
    return Boolean(error) && error.cogStatus === 404;
}

/**
 * Open a remote COG with range reads, byte counting, and abort support.
 * Errors carry `cogStatus` when the server answered with a non-success
 * status (404 matters: Copernicus ocean tiles do not exist).
 */
export async function openCog(url, { tracker = null, signal = null } = {}) {
    throwIfAborted(signal);
    const client = new CountingFetchClient(url, { tracker, signal });
    return fromCustomClient(client, { allowFullFile: false }, signal);
}

function pickImageForResolution(images, baseImage, targetResolution) {
    let chosen = { image: baseImage, resX: Math.abs(baseImage.getResolution()[0]) };
    for (const image of images) {
        const [rawResX] = image.getResolution(baseImage);
        const resX = Math.abs(rawResX);
        // Coarsest overview that still meets the requested resolution.
        if (resX <= targetResolution * 1.05 && resX > chosen.resX) {
            chosen = { image, resX };
        }
    }
    return chosen.image;
}

/**
 * Read a georeferenced window from a COG at (approximately) the requested
 * resolution, selecting the appropriate overview level and returning the
 * exact bounding box of the returned samples.
 *
 * @returns {null | {
 *   data: TypedArray, width: number, height: number, bands: number,
 *   bbox: [number, number, number, number], resX: number, resY: number,
 *   noDataValue: number|null,
 * }}
 */
export async function readCogWindow(tiff, {
    bbox,
    resolution,
    signal = null,
    fillValue = NaN,
    samples = null,
} = {}) {
    throwIfAborted(signal);
    const imageCount = await tiff.getImageCount();
    const baseImage = await tiff.getImage(0);
    const images = [baseImage];
    for (let index = 1; index < imageCount; index += 1) {
        images.push(await tiff.getImage(index));
    }

    const image = pickImageForResolution(images, baseImage, resolution);
    const origin = baseImage.getOrigin();
    const [rawResX, rawResY] = image === baseImage
        ? baseImage.getResolution()
        : image.getResolution(baseImage);
    const resX = Math.abs(rawResX);
    const resY = Math.abs(rawResY);
    const originX = origin[0];
    const originY = origin[1]; // top edge; rows run north-to-south

    let left = Math.floor((bbox[0] - originX) / resX);
    let top = Math.floor((originY - bbox[3]) / resY);
    let right = Math.ceil((bbox[2] - originX) / resX);
    let bottom = Math.ceil((originY - bbox[1]) / resY);
    left = Math.max(0, Math.min(image.getWidth(), left));
    right = Math.max(0, Math.min(image.getWidth(), right));
    top = Math.max(0, Math.min(image.getHeight(), top));
    bottom = Math.max(0, Math.min(image.getHeight(), bottom));
    if (right - left <= 0 || bottom - top <= 0) return null;

    const bandList = samples || [0];
    const raster = await image.readRasters({
        window: [left, top, right, bottom],
        samples: bandList,
        interleave: true,
        fillValue,
        signal: signal || undefined,
    });

    return {
        data: raster,
        width: right - left,
        height: bottom - top,
        bands: bandList.length,
        bbox: [
            originX + left * resX,
            originY - bottom * resY,
            originX + right * resX,
            originY - top * resY,
        ],
        resX,
        resY,
        noDataValue: baseImage.getGDALNoData(),
    };
}

/**
 * Build a bilinear sampler over one or more georeferenced window reads
 * (as produced by readCogWindow). Later reads fill pixels the earlier
 * reads could not answer, which handles tile seams and mosaic overlap.
 * NoData/non-finite source samples are excluded from the interpolation.
 */
export function makeWindowSampler(reads) {
    const usable = reads.filter(Boolean);

    function sampleRead(read, x, y, band) {
        const [minX, minY, maxX, maxY] = read.bbox;
        if (x < minX || x > maxX || y < minY || y > maxY) return NaN;
        const noData = read.noDataValue;
        const u = (x - minX) / read.resX - 0.5;
        const v = (maxY - y) / read.resY - 0.5;
        const col0 = Math.max(0, Math.min(read.width - 1, Math.floor(u)));
        const row0 = Math.max(0, Math.min(read.height - 1, Math.floor(v)));
        const col1 = Math.min(read.width - 1, col0 + 1);
        const row1 = Math.min(read.height - 1, row0 + 1);
        const fx = Math.max(0, Math.min(1, u - col0));
        const fy = Math.max(0, Math.min(1, v - row0));

        let weightSum = 0;
        let valueSum = 0;
        const corners = [
            [col0, row0, (1 - fx) * (1 - fy)],
            [col1, row0, fx * (1 - fy)],
            [col0, row1, (1 - fx) * fy],
            [col1, row1, fx * fy],
        ];
        for (const [col, row, weight] of corners) {
            if (weight <= 0) continue;
            const value = read.data[(row * read.width + col) * read.bands + band];
            if (!Number.isFinite(value)) continue;
            if (noData !== null && noData !== undefined && value === noData) continue;
            weightSum += weight;
            valueSum += value * weight;
        }
        if (weightSum <= 0) return NaN;
        return valueSum / weightSum;
    }

    return function sample(x, y, band = 0) {
        for (const read of usable) {
            const value = sampleRead(read, x, y, band);
            if (Number.isFinite(value)) return value;
        }
        return NaN;
    };
}
