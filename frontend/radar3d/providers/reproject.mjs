// CRS selection and coordinate transforms for client-side site building.
//
// Geographic (EPSG:4326) <-> EPSG:3413 polar stereographic for ArcticDEM
// latitudes, and <-> WGS84 UTM for mid-latitudes, via proj4. Also provides
// the affine grid mapping helpers used by the providers and a mesh-based
// fast approximate mapper for per-pixel reprojection loops.

import proj4 from 'proj4';

export const EPSG3413_DEF =
    '+proj=stere +lat_0=90 +lat_ts=70 +lon_0=-45 +k=1 +x_0=0 +y_0=0 '
    + '+datum=WGS84 +units=m +no_defs +type=crs';

export function utmZoneFor(longitude) {
    const normalized = ((Number(longitude) + 180) % 360 + 360) % 360 - 180;
    return Math.max(1, Math.min(60, Math.floor((normalized + 180) / 6) + 1));
}

export function utmDef(zone, isNorthern) {
    return `+proj=utm +zone=${zone}${isNorthern ? '' : ' +south'} `
        + '+datum=WGS84 +units=m +no_defs +type=crs';
}

export function crsDefForEpsg(code) {
    if (code === 3413) return EPSG3413_DEF;
    if (code >= 32601 && code <= 32660) return utmDef(code - 32600, true);
    if (code >= 32701 && code <= 32760) return utmDef(code - 32700, false);
    if (code === 4326) return '+proj=longlat +datum=WGS84 +no_defs +type=crs';
    throw new Error(`Unsupported EPSG code ${code}`);
}

/**
 * Choose the local metric CRS for a site: EPSG:3413 in ArcticDEM latitudes,
 * a WGS84 UTM zone elsewhere.
 * TODO: Antarctica (< 60S) would be better served by EPSG:3031 + REMA; the
 * UTM/Copernicus path still works there away from the pole itself.
 */
export function selectSiteCrs({ latitude, longitude }) {
    if (latitude >= 60) {
        return Object.freeze({
            authority: 'EPSG',
            code: 3413,
            name: 'WGS 84 / NSIDC Sea Ice Polar Stereographic North',
            units: 'metres',
            kind: 'polar-stereographic-north',
            projDef: EPSG3413_DEF,
        });
    }
    const zone = utmZoneFor(longitude);
    const isNorthern = latitude >= 0;
    return Object.freeze({
        authority: 'EPSG',
        code: (isNorthern ? 32600 : 32700) + zone,
        name: `WGS 84 / UTM zone ${zone}${isNorthern ? 'N' : 'S'}`,
        units: 'metres',
        kind: 'utm',
        projDef: utmDef(zone, isNorthern),
    });
}

/**
 * Bidirectional geographic <-> projected transform for a proj definition.
 */
export function makeTransform(projDef) {
    const converter = proj4(projDef);
    return Object.freeze({
        forward(coordinate) {
            const [x, y] = converter.forward([
                Number(coordinate.longitude),
                Number(coordinate.latitude),
            ]);
            return { x, y };
        },
        inverse(x, y) {
            const [longitude, latitude] = converter.inverse([Number(x), Number(y)]);
            return { latitude, longitude };
        },
    });
}

/**
 * Transform directly between two projected CRSs (used to map the site grid
 * into a Sentinel-2 item's UTM frame without materializing lat/lon).
 */
export function makeProjectedTransform(fromDef, toDef) {
    const converter = proj4(fromDef, toDef);
    return Object.freeze({
        forward(x, y) {
            const [outX, outY] = converter.forward([Number(x), Number(y)]);
            return { x: outX, y: outY };
        },
    });
}

/**
 * North-up target grid centered on a projected coordinate.
 * Matches the site data contract layout: origin upper-left, row-major,
 * rows north-to-south, area pixel interpretation.
 */
export function gridFromCenter({ x, y, sideMeters, cellMeters }) {
    const width = Math.round(sideMeters / cellMeters);
    const height = width;
    const left = x - sideMeters / 2;
    const top = y + sideMeters / 2;
    return Object.freeze({
        width,
        height,
        pixelSizeMeters: { x: cellMeters, y: cellMeters },
        affine: Object.freeze({
            a: cellMeters, b: 0, c: left,
            d: 0, e: -cellMeters, f: top,
        }),
        bounds: Object.freeze({
            left,
            bottom: y - sideMeters / 2,
            right: x + sideMeters / 2,
            top,
        }),
    });
}

/** Projected coordinate of a (possibly fractional) pixel position. */
export function pixelToProjected(affine, col, row) {
    return {
        x: affine.c + col * affine.a + row * affine.b,
        y: affine.f + col * affine.d + row * affine.e,
    };
}

/** Fractional pixel position of a projected coordinate. */
export function projectedToPixel(affine, x, y) {
    // North-up grids only (b = d = 0), like every source this app consumes.
    return {
        col: (x - affine.c) / affine.a,
        row: (y - affine.f) / affine.e,
    };
}

/**
 * Geographic bounds of a projected grid, sampled densely along the edges so
 * curved projections (polar stereographic) are bounded correctly.
 */
export function geographicBoundsOfGrid(transform, bounds, samplesPerEdge = 17) {
    let west = Infinity;
    let south = Infinity;
    let east = -Infinity;
    let north = -Infinity;
    for (let index = 0; index <= samplesPerEdge; index += 1) {
        const t = index / samplesPerEdge;
        const x = bounds.left + t * (bounds.right - bounds.left);
        const y = bounds.bottom + t * (bounds.top - bounds.bottom);
        for (const [px, py] of [
            [x, bounds.bottom], [x, bounds.top],
            [bounds.left, y], [bounds.right, y],
        ]) {
            const { latitude, longitude } = transform.inverse(px, py);
            west = Math.min(west, longitude);
            east = Math.max(east, longitude);
            south = Math.min(south, latitude);
            north = Math.max(north, latitude);
        }
    }
    // TODO: antimeridian-crossing AOIs need a split representation.
    return { west, south, east, north };
}

/**
 * Precompute an expensive pixel->coordinate mapping on a coarse mesh and
 * answer per-pixel queries by bilinear interpolation. Projection mappings
 * are smooth, so a step of a few pixels keeps the error far below one
 * source cell while cutting proj4 calls by ~step^2.
 *
 * @param {number} width grid width in pixels
 * @param {number} height grid height in pixels
 * @param {(col: number, row: number) => {x: number, y: number}} mapPixel
 * @param {number} [step] mesh spacing in pixels
 * @returns {(col: number, row: number) => {x: number, y: number}}
 */
export function makeMeshMapper({ width, height, mapPixel, step = 8 }) {
    const cols = Math.ceil(width / step) + 1;
    const rows = Math.ceil(height / step) + 1;
    const meshX = new Float64Array(cols * rows);
    const meshY = new Float64Array(cols * rows);
    for (let meshRow = 0; meshRow < rows; meshRow += 1) {
        for (let meshCol = 0; meshCol < cols; meshCol += 1) {
            const mapped = mapPixel(meshCol * step, meshRow * step);
            meshX[meshRow * cols + meshCol] = mapped.x;
            meshY[meshRow * cols + meshCol] = mapped.y;
        }
    }
    return function mapApproximate(col, row) {
        const u = Math.max(0, Math.min(cols - 1.000001, col / step));
        const v = Math.max(0, Math.min(rows - 1.000001, row / step));
        const col0 = Math.floor(u);
        const row0 = Math.floor(v);
        const fx = u - col0;
        const fy = v - row0;
        const i00 = row0 * cols + col0;
        const i10 = i00 + 1;
        const i01 = i00 + cols;
        const i11 = i01 + 1;
        return {
            x: meshX[i00] * (1 - fx) * (1 - fy) + meshX[i10] * fx * (1 - fy)
                + meshX[i01] * (1 - fx) * fy + meshX[i11] * fx * fy,
            y: meshY[i00] * (1 - fx) * (1 - fy) + meshY[i10] * fx * (1 - fy)
                + meshY[i01] * (1 - fx) * fy + meshY[i11] * fx * fy,
        };
    };
}
