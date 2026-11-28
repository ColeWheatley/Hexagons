const WGS84_A = 6378137.0;
const WGS84_F = 1 / 298.257223563;
const EPSG3413_LON_ORIGIN_RAD = -45 * Math.PI / 180;
const EPSG3413_LAT_TRUE_SCALE_RAD = 70 * Math.PI / 180;

export function clamp(value, min, max) {
    return Math.min(max, Math.max(min, Number(value)));
}

export function normalizeDegrees(value) {
    const normalized = Number(value) % 360;
    return normalized < 0 ? normalized + 360 : normalized;
}

export function signedAngleDegrees(value) {
    const normalized = normalizeDegrees(value);
    return normalized > 180 ? normalized - 360 : normalized;
}

export function inverseEpsg3413(x, y) {
    const eccentricity = Math.sqrt(WGS84_F * (2 - WGS84_F));
    const sinTrueScale = Math.sin(EPSG3413_LAT_TRUE_SCALE_RAD);
    const mc = Math.cos(EPSG3413_LAT_TRUE_SCALE_RAD)
        / Math.sqrt(1 - eccentricity * eccentricity * sinTrueScale * sinTrueScale);
    const tc = Math.tan(Math.PI / 4 - EPSG3413_LAT_TRUE_SCALE_RAD / 2)
        / Math.pow(
            (1 - eccentricity * sinTrueScale) / (1 + eccentricity * sinTrueScale),
            eccentricity / 2,
        );
    const rho = Math.hypot(Number(x), Number(y));
    if (rho < 1e-9) return Object.freeze({ latitude: 90, longitude: -45 });
    const t = rho * tc / (WGS84_A * mc);
    let latitude = Math.PI / 2 - 2 * Math.atan(t);
    for (let iteration = 0; iteration < 8; iteration++) {
        const sinLatitude = Math.sin(latitude);
        const factor = Math.pow(
            (1 - eccentricity * sinLatitude) / (1 + eccentricity * sinLatitude),
            eccentricity / 2,
        );
        const next = Math.PI / 2 - 2 * Math.atan(t * factor);
        if (Math.abs(next - latitude) < 1e-13) {
            latitude = next;
            break;
        }
        latitude = next;
    }
    const longitude = EPSG3413_LON_ORIGIN_RAD + Math.atan2(Number(x), -Number(y));
    return Object.freeze({
        latitude: latitude * 180 / Math.PI,
        longitude: signedAngleDegrees(longitude * 180 / Math.PI),
    });
}

// Standard series-expansion inverse Transverse Mercator (WGS 84 UTM),
// centimetre-class accuracy — plenty for coordinate readouts. Keeps bundled
// non-polar sites (e.g. Hintereisferner, EPSG:32632) free of proj4.
export function inverseUtm(zone, isNorthern, x, y) {
    const k0 = 0.9996;
    const e2 = WGS84_F * (2 - WGS84_F);
    const ep2 = e2 / (1 - e2);
    const easting = Number(x) - 500000;
    const northing = isNorthern ? Number(y) : Number(y) - 10000000;
    const M = northing / k0;
    const mu = M / (WGS84_A * (1 - e2 / 4 - 3 * e2 * e2 / 64 - 5 * e2 * e2 * e2 / 256));
    const e1 = (1 - Math.sqrt(1 - e2)) / (1 + Math.sqrt(1 - e2));
    const phi1 = mu
        + (3 * e1 / 2 - 27 * e1 ** 3 / 32) * Math.sin(2 * mu)
        + (21 * e1 ** 2 / 16 - 55 * e1 ** 4 / 32) * Math.sin(4 * mu)
        + (151 * e1 ** 3 / 96) * Math.sin(6 * mu)
        + (1097 * e1 ** 4 / 512) * Math.sin(8 * mu);
    const sinPhi1 = Math.sin(phi1);
    const cosPhi1 = Math.cos(phi1);
    const tanPhi1 = Math.tan(phi1);
    const C1 = ep2 * cosPhi1 * cosPhi1;
    const T1 = tanPhi1 * tanPhi1;
    const N1 = WGS84_A / Math.sqrt(1 - e2 * sinPhi1 * sinPhi1);
    const R1 = WGS84_A * (1 - e2) / Math.pow(1 - e2 * sinPhi1 * sinPhi1, 1.5);
    const D = easting / (N1 * k0);
    const latitude = phi1 - (N1 * tanPhi1 / R1) * (
        D * D / 2
        - (5 + 3 * T1 + 10 * C1 - 4 * C1 * C1 - 9 * ep2) * D ** 4 / 24
        + (61 + 90 * T1 + 298 * C1 + 45 * T1 * T1 - 252 * ep2 - 3 * C1 * C1) * D ** 6 / 720
    );
    const longitudeOrigin = (Number(zone) - 1) * 6 - 180 + 3;
    const longitude = longitudeOrigin + (
        D
        - (1 + 2 * T1 + C1) * D ** 3 / 6
        + (5 - 2 * C1 + 28 * T1 - 3 * C1 * C1 + 8 * ep2 + 24 * T1 * T1) * D ** 5 / 120
    ) / cosPhi1 * 180 / Math.PI;
    return Object.freeze({
        latitude: latitude * 180 / Math.PI,
        longitude: signedAngleDegrees(longitude),
    });
}

// Projected -> WGS 84 inverse for every CRS a site dataset can declare
// (EPSG:3413 polar stereographic, or a WGS 84 UTM zone). Returns null for
// unsupported codes so callers can fail loudly instead of mislabeling.
export function inverseProjectorForEpsg(code) {
    const epsg = Number(code);
    if (!Number.isFinite(epsg) || epsg === 3413) return inverseEpsg3413;
    if (epsg >= 32601 && epsg <= 32660) return (x, y) => inverseUtm(epsg - 32600, true, x, y);
    if (epsg >= 32701 && epsg <= 32760) return (x, y) => inverseUtm(epsg - 32700, false, x, y);
    return null;
}

export function formatCoordinate(coordinate, digits = 5) {
    if (!coordinate
        || !Number.isFinite(coordinate.latitude)
        || !Number.isFinite(coordinate.longitude)) return '—';
    const northSouth = coordinate.latitude < 0 ? 'S' : 'N';
    const eastWest = coordinate.longitude < 0 ? 'W' : 'E';
    return `${Math.abs(coordinate.latitude).toFixed(digits)}°${northSouth}, `
        + `${Math.abs(coordinate.longitude).toFixed(digits)}°${eastWest}`;
}

export function gridTransform(metadata) {
    const grid = metadata?.grid || metadata;
    const transform = grid?.gdalGeoTransform || metadata?.transform;
    if (!Array.isArray(transform) || transform.length !== 6) {
        throw new TypeError('dataset metadata requires a six-value GDAL transform');
    }
    return transform.map(Number);
}

export function rasterCellToProjected(metadata, column, row) {
    const transform = gridTransform(metadata);
    const col = Number(column) + 0.5;
    const line = Number(row) + 0.5;
    return Object.freeze({
        x: transform[0] + col * transform[1] + line * transform[2],
        y: transform[3] + col * transform[4] + line * transform[5],
    });
}

