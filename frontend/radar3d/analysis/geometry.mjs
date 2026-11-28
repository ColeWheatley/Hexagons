const TWO_PI = Math.PI * 2;
const RAD_TO_DEG = 180 / Math.PI;

export function clamp(value, minimum, maximum) {
    return Math.min(maximum, Math.max(minimum, value));
}

export function normalizeBearing(degrees) {
    const value = Number(degrees);
    if (!Number.isFinite(value)) throw new TypeError('bearing must be finite');
    return ((value % 360) + 360) % 360;
}

/** Bearing clockwise from raster north (negative row direction). */
export function bearingFromCellDelta(deltaColumn, deltaRow) {
    return normalizeBearing(Math.atan2(deltaColumn, -deltaRow) * RAD_TO_DEG);
}

export function isBearingWithinBeam(bearingDegrees, centerDegrees, widthDegrees) {
    const width = clamp(Number(widthDegrees), 0, 360);
    if (!Number.isFinite(width)) throw new TypeError('beam width must be finite');
    if (width >= 360) return true;
    if (width <= 0) return false;
    const bearing = normalizeBearing(bearingDegrees);
    const center = normalizeBearing(centerDegrees);
    const signedDelta = ((bearing - center + 540) % 360) - 180;
    return Math.abs(signedDelta) <= width / 2;
}

export function bearingRadiansFromCellDelta(deltaColumn, deltaRow) {
    let radians = Math.atan2(deltaColumn, -deltaRow);
    if (radians < 0) radians += TWO_PI;
    return radians;
}

export function validateRaster(elevations, width, height) {
    if (!(elevations instanceof Float32Array || elevations instanceof Float64Array)) {
        throw new TypeError('elevations must be Float32Array or Float64Array');
    }
    if (!Number.isInteger(width) || width <= 0 || !Number.isInteger(height) || height <= 0) {
        throw new RangeError('width and height must be positive integers');
    }
    if (elevations.length !== width * height) {
        throw new RangeError('elevation dimensions do not match the raster');
    }
}

export function validateObserverCell(column, row, width, height) {
    if (!Number.isInteger(column) || !Number.isInteger(row)) {
        throw new RangeError('observer column and row must be integer raster cells');
    }
    if (column < 0 || column >= width || row < 0 || row >= height) {
        throw new RangeError('observer cell lies outside the raster');
    }
}

export function uncertaintyAccessor(uncertaintyMeters, cellCount) {
    if (typeof uncertaintyMeters === 'number') {
        if (!Number.isFinite(uncertaintyMeters) || uncertaintyMeters < 0) {
            throw new RangeError('constant vertical uncertainty must be finite and non-negative');
        }
        return () => uncertaintyMeters;
    }
    if (!(uncertaintyMeters instanceof Float32Array || uncertaintyMeters instanceof Float64Array)) {
        throw new TypeError('vertical uncertainty must be a number, Float32Array, or Float64Array');
    }
    if (uncertaintyMeters.length !== cellCount) {
        throw new RangeError('vertical uncertainty dimensions do not match the raster');
    }
    return (index) => {
        const value = uncertaintyMeters[index];
        if (!Number.isFinite(value) || value < 0) {
            throw new RangeError(`invalid vertical uncertainty at cell ${index}`);
        }
        return value;
    };
}

export const EARTH_MEAN_RADIUS_METERS = 6_371_008.8;
export const FULL_CIRCLE_RADIANS = TWO_PI;
