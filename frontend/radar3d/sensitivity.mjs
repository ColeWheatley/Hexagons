export const FLOW_SOURCE = Object.freeze({
    title: 'AlpGlacier direction, 2015–2021',
    url: 'https://doi.org/10.57745/XHQ7TL',
    credit: 'Rabatel et al. (2023) · CC BY-NC 4.0 · clipped and resampled',
});

export const SENSITIVITY_LABELS = Object.freeze({
    vertical: 'Vertical sensitivity',
    flow: 'Along-flow sensitivity',
});

export async function loadFlowDirections(dataset, file, signal) {
    const response = await fetch(`${dataset.root}/${file}`, { signal });
    if (!response.ok) throw new Error(`Flow direction download returned HTTP ${response.status}`);
    const { terrainId, column, row, width, height, tenthsOfDegrees } = await response.json();
    if (terrainId !== dataset.metadata.id
        || ![column, row, width, height].every(Number.isInteger)
        || column < 0 || row < 0 || width < 1 || height < 1
        || column + width > dataset.width || row + height > dataset.height
        || !Array.isArray(tenthsOfDegrees) || tenthsOfDegrees.length !== width * height) {
        throw new Error('Flow direction grid does not match this terrain');
    }
    const east = new Float32Array(tenthsOfDegrees.length);
    const north = new Float32Array(tenthsOfDegrees.length);
    const radiansPerTenthDegree = Math.PI / 1800;
    for (let i = 0; i < tenthsOfDegrees.length; i++) {
        const direction = tenthsOfDegrees[i];
        if (!Number.isInteger(direction) || direction < -1 || direction >= 3600) {
            throw new Error('Invalid flow direction');
        }
        if (direction === -1) {
            east[i] = north[i] = NaN;
            continue;
        }
        const radians = direction * radiansPerTenthDegree;
        east[i] = Math.sin(radians);
        north[i] = Math.cos(radians);
    }
    return { column, row, width, height, east, north };
}

// Map |unit motion · unit radar look| into 1..255 and reserve 0 for no data.
// Coverage codes 1/2 and 4/5 include the nominal viewshed in each range band.
export function fillSensitivity(target, dataset, result, mode, flow) {
    target.fill(0);
    if (!result || (mode === 'flow' && !flow)) return 0;
    const { width, height, pixelSize, elevations } = dataset;
    const { observer, observerModel, coverageCodes } = result;
    const alongFlow = mode === 'flow';
    const firstRow = alongFlow ? flow.row : 0;
    const lastRow = alongFlow ? flow.row + flow.height : height;
    const firstColumn = alongFlow ? flow.column : 0;
    const lastColumn = alongFlow ? flow.column + flow.width : width;
    let count = 0;
    for (let row = firstRow; row < lastRow; row++) {
        const north = (observer.row - row) * pixelSize;
        for (let column = firstColumn; column < lastColumn; column++) {
            const index = row * width + column;
            const code = coverageCodes[index];
            if (code !== 1 && code !== 2 && code !== 4 && code !== 5) continue;
            const east = (column - observer.column) * pixelSize;
            const up = elevations[index] - observerModel.nominalElevationMeters;
            const range = Math.sqrt(east * east + north * north + up * up);
            if (!(range > 0)) continue;
            let projection = up;
            if (alongFlow) {
                const directionIndex = (row - flow.row) * flow.width + column - flow.column;
                projection = east * flow.east[directionIndex] + north * flow.north[directionIndex];
                if (!Number.isFinite(projection)) continue;
            }
            target[index] = 1 + Math.round(254 * Math.min(1, Math.abs(projection) / range));
            count++;
        }
    }
    return count;
}
