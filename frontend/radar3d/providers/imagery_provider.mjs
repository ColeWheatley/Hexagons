// Sentinel-2 L2A true-colour context imagery via the Element 84 earth-search
// STAC API and windowed COG reads of the `visual` (TCI) asset.
//
// The search prefers recent, low-cloud, summer scenes; the selected COG is
// read at roughly the target cell size and warped onto the site grid with a
// mesh-interpolated projected transform (site CRS -> item UTM CRS).

import {
    createByteTracker,
    makeWindowSampler,
    openCog,
    readCogWindow,
    throwIfAborted,
} from './cog_source.mjs';
import {
    crsDefForEpsg,
    makeMeshMapper,
    makeProjectedTransform,
    pixelToProjected,
} from './reproject.mjs';

export const EARTH_SEARCH_URL = 'https://earth-search.aws.element84.com/v1';
const SENTINEL2_COLLECTION = 'sentinel-2-l2a';

function itemEpsg(item) {
    const properties = item.properties || {};
    if (Number.isFinite(properties['proj:epsg'])) return properties['proj:epsg'];
    const code = properties['proj:code'];
    if (typeof code === 'string' && code.startsWith('EPSG:')) {
        return Number(code.slice(5));
    }
    return null;
}

function monthDistance(monthA, monthB) {
    const difference = Math.abs(monthA - monthB) % 12;
    return Math.min(difference, 12 - difference);
}

/**
 * Score a STAC item: lower is better. Cloud cover dominates; a circular
 * month distance from local summer breaks ties toward well-lit scenes.
 */
export function scoreImageryItem(item, latitude) {
    const properties = item.properties || {};
    const cloud = Number.isFinite(properties['eo:cloud_cover'])
        ? properties['eo:cloud_cover']
        : 50;
    const summerMonth = latitude >= 0 ? 7 : 1;
    const acquiredMonth = new Date(properties.datetime || 0).getUTCMonth() + 1;
    return cloud + 4 * monthDistance(acquiredMonth, summerMonth);
}

/**
 * Search earth-search for candidate Sentinel-2 L2A items over the AOI.
 * Returns items sorted best-first; items covering the AOI center sort ahead
 * of partial overlaps.
 */
export async function searchImagery({
    geographicBounds,
    latitude,
    maxCloudPercent = 40,
    limit = 60,
    yearsBack = 4,
    searchUrl = EARTH_SEARCH_URL,
    signal = null,
}) {
    throwIfAborted(signal);
    const bbox = [
        geographicBounds.west, geographicBounds.south,
        geographicBounds.east, geographicBounds.north,
    ];
    const now = new Date();
    const start = new Date(Date.UTC(now.getUTCFullYear() - yearsBack, 0, 1));
    const body = {
        collections: [SENTINEL2_COLLECTION],
        bbox,
        datetime: `${start.toISOString()}/${now.toISOString()}`,
        limit,
        query: { 'eo:cloud_cover': { lt: maxCloudPercent } },
    };
    const response = await fetch(`${searchUrl}/search`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(body),
        signal: signal || undefined,
    });
    if (!response.ok) {
        throw new Error(`earth-search request failed with HTTP ${response.status}`);
    }
    const result = await response.json();
    const centerLon = (bbox[0] + bbox[2]) / 2;
    const centerLat = (bbox[1] + bbox[3]) / 2;
    const items = (result.features || []).filter(item => {
        const visual = item.assets && item.assets.visual;
        return Boolean(visual && visual.href) && itemEpsg(item) !== null;
    });
    const containsCenter = item => Array.isArray(item.bbox)
        && item.bbox[0] <= centerLon && item.bbox[2] >= centerLon
        && item.bbox[1] <= centerLat && item.bbox[3] >= centerLat;
    return items.sort((a, b) => {
        const coverDelta = Number(containsCenter(b)) - Number(containsCenter(a));
        if (coverDelta !== 0) return coverDelta;
        return scoreImageryItem(a, latitude) - scoreImageryItem(b, latitude);
    });
}

/**
 * Fetch true-colour context pixels aligned to the site grid.
 *
 * @returns {Promise<null | {
 *   rgb: Uint8ClampedArray,        // grid.width * grid.height * 3
 *   coverage: Uint8Array,          // 1 where imagery covered the pixel
 *   coveragePercent: number,
 *   item: {id, datetime, cloudCover, epsg, assetHref, collection},
 * }>} null when no usable scene was found.
 */
export async function fetchContextImagery({
    grid,
    crs,
    geographicBounds,
    latitude,
    maxCloudPercent = 40,
    searchUrl = EARTH_SEARCH_URL,
    tracker = null,
    signal = null,
    onPhase = null,
}) {
    const activeTracker = tracker || createByteTracker();
    if (onPhase) onPhase('search');
    let items = await searchImagery({
        geographicBounds, latitude, maxCloudPercent, searchUrl, signal,
    });
    if (items.length === 0) {
        // Relax the cloud constraint once before giving up.
        items = await searchImagery({
            geographicBounds, latitude, maxCloudPercent: 90, searchUrl, signal,
        });
    }
    if (items.length === 0) return null;
    // TODO: mosaic the top few items to cover AOIs that straddle MGRS tile
    // boundaries; a single best scene is used for now and uncovered pixels
    // fall back to hillshade grey in the composed context image.
    const item = items[0];
    const epsg = itemEpsg(item);
    const assetHref = item.assets.visual.href;

    if (onPhase) onPhase('fetch', item);
    const itemDef = crsDefForEpsg(epsg);
    const toItem = makeProjectedTransform(crs.projDef, itemDef);
    const cell = grid.pixelSizeMeters.x;

    // AOI corners in the item's UTM frame, padded by a couple of cells.
    let minX = Infinity;
    let minY = Infinity;
    let maxX = -Infinity;
    let maxY = -Infinity;
    const { bounds } = grid;
    for (const [x, y] of [
        [bounds.left, bounds.bottom], [bounds.left, bounds.top],
        [bounds.right, bounds.bottom], [bounds.right, bounds.top],
        [(bounds.left + bounds.right) / 2, bounds.top],
        [(bounds.left + bounds.right) / 2, bounds.bottom],
        [bounds.left, (bounds.top + bounds.bottom) / 2],
        [bounds.right, (bounds.top + bounds.bottom) / 2],
    ]) {
        const mapped = toItem.forward(x, y);
        minX = Math.min(minX, mapped.x);
        minY = Math.min(minY, mapped.y);
        maxX = Math.max(maxX, mapped.x);
        maxY = Math.max(maxY, mapped.y);
    }
    const pad = 2 * cell;
    const tiff = await openCog(assetHref, { tracker: activeTracker, signal });
    const read = await readCogWindow(tiff, {
        bbox: [minX - pad, minY - pad, maxX + pad, maxY + pad],
        resolution: Math.max(cell, 10),
        signal,
        fillValue: 0,
        samples: [0, 1, 2],
    });
    if (!read) return null;
    // Sentinel-2 TCI encodes nodata as 0; keep it out of the interpolation.
    read.noDataValue = 0;
    throwIfAborted(signal);

    if (onPhase) onPhase('warp', item);
    const sampler = makeWindowSampler([read]);
    const mapper = makeMeshMapper({
        width: grid.width,
        height: grid.height,
        mapPixel: (col, row) => {
            const projected = pixelToProjected(grid.affine, col, row);
            return toItem.forward(projected.x, projected.y);
        },
    });
    const pixelCount = grid.width * grid.height;
    const rgb = new Uint8ClampedArray(pixelCount * 3);
    const coverage = new Uint8Array(pixelCount);
    let covered = 0;
    for (let row = 0; row < grid.height; row += 1) {
        for (let col = 0; col < grid.width; col += 1) {
            const index = row * grid.width + col;
            const { x, y } = mapper(col + 0.5, row + 0.5);
            const red = sampler(x, y, 0);
            const green = sampler(x, y, 1);
            const blue = sampler(x, y, 2);
            if (Number.isFinite(red) && Number.isFinite(green) && Number.isFinite(blue)) {
                rgb[index * 3] = red;
                rgb[index * 3 + 1] = green;
                rgb[index * 3 + 2] = blue;
                coverage[index] = 1;
                covered += 1;
            }
        }
    }
    const properties = item.properties || {};
    return {
        rgb,
        coverage,
        coveragePercent: (100 * covered) / pixelCount,
        item: {
            id: item.id,
            collection: item.collection || SENTINEL2_COLLECTION,
            datetime: properties.datetime || null,
            cloudCover: properties['eo:cloud_cover'] ?? null,
            epsg,
            assetHref,
        },
    };
}
