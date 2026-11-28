// Single source of truth for radar3d colors. Dependency-free.
//
// Slope bins mirror frontend/app/terrain_gradient.mjs exactly: hard bins,
// no smoothing, and slopes below 30° keep the plain imagery (color: null).
// Coverage colors are shared by the terrain shader fill, the beam ring and
// outline geometry, and the control-panel legends so they cannot drift.

function hexToRgb(hex) {
    const value = parseInt(hex.slice(1), 16);
    return Object.freeze([
        ((value >> 16) & 0xff) / 255,
        ((value >> 8) & 0xff) / 255,
        (value & 0xff) / 255,
    ]);
}

function coverageColor(hex) {
    return Object.freeze({ hex, int: parseInt(hex.slice(1), 16), rgb: hexToRgb(hex) });
}

// Matches TERRAIN_GRADIENT_BINS in frontend/app/terrain_gradient.mjs.
// color/rgb are null below 30°: those cells render plain imagery.
export const SLOPE_BINS = Object.freeze([
    Object.freeze({ minimumDegrees: 0, maximumDegrees: 30, color: null, rgb: null, label: '< 30° imagery' }),
    Object.freeze({ minimumDegrees: 30, maximumDegrees: 35, color: '#33cc33', rgb: hexToRgb('#33cc33'), label: '30–35°' }),
    Object.freeze({ minimumDegrees: 35, maximumDegrees: 40, color: '#e6e633', rgb: hexToRgb('#e6e633'), label: '35–40°' }),
    Object.freeze({ minimumDegrees: 40, maximumDegrees: 45, color: '#ff9900', rgb: hexToRgb('#ff9900'), label: '40–45°' }),
    Object.freeze({ minimumDegrees: 45, maximumDegrees: 55, color: '#e63333', rgb: hexToRgb('#e63333'), label: '45–55°' }),
    Object.freeze({ minimumDegrees: 55, maximumDegrees: Infinity, color: '#9933cc', rgb: hexToRgb('#9933cc'), label: '≥ 55°' }),
]);

export function slopeBinFor(slopeDegrees) {
    const slope = Number(slopeDegrees);
    if (!Number.isFinite(slope)) return null;
    return SLOPE_BINS.find(
        bin => slope >= bin.minimumDegrees && slope < bin.maximumDegrees,
    ) || SLOPE_BINS.at(-1);
}

// Coverage overlay colors. Every representation (shader vec3, Three.js
// material color, CSS) must come from these exact values.
export const COVERAGE_COLORS = Object.freeze({
    near: coverageColor('#25dfc1'),
    far: coverageColor('#ffb454'),
    observer: coverageColor('#ff6b9d'),
});

// Base opacity of the most-certain coverage band; keeps imagery readable
// underneath. Less-certain bands derive from it via the multipliers below.
export const COVERAGE_ALPHA = 0.55;
export const COVERAGE_CERTAINTY_ALPHA = Object.freeze({
    minimum: 1,
    nominal: 0.67,
    maximum: 0.38,
});
