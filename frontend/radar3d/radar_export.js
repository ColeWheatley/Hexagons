import { formatCoordinate } from './geo.js';
import { FLOW_SOURCE, SENSITIVITY_LABELS } from './sensitivity.mjs';

function drawRoundedRect(context, x, y, width, height, radius) {
    context.beginPath();
    context.roundRect(x, y, width, height, radius);
    context.fill();
}

function areaRange(areas) {
    const minimum = (areas?.minimumNear || 0) + (areas?.minimumFar || 0);
    const nominal = (areas?.nominalNear || 0) + (areas?.nominalFar || 0);
    const maximum = (areas?.maximumNear || 0) + (areas?.maximumFar || 0);
    return { minimum, nominal, maximum };
}

export async function exportProposalPng({
    app,
    site,
    settings,
    areas,
    dataset,
    view = 'planning',
    overlay = 'coverage',
}) {
    if (!site) throw new Error('Choose a radar site before exporting');
    const { canvas: source, renderNow } = app.snapshotContext();
    renderNow();
    const output = document.createElement('canvas');
    output.width = Math.max(1600, source.width);
    output.height = Math.max(1000, source.height);
    const context = output.getContext('2d');
    context.fillStyle = '#090d12';
    context.fillRect(0, 0, output.width, output.height);
    const imageScale = Math.min(output.width / source.width, output.height / source.height);
    const imageWidth = source.width * imageScale;
    const imageHeight = source.height * imageScale;
    const imageX = (output.width - imageWidth) / 2;
    const imageY = (output.height - imageHeight) / 2;
    context.drawImage(source, imageX, imageY, imageWidth, imageHeight);

    const panelWidth = Math.min(720, output.width - 64);
    const sensitivity = SENSITIVITY_LABELS[overlay];
    const panelHeight = sensitivity ? 228 : 206;
    const panelX = 32;
    const panelY = output.height - panelHeight - 32;
    context.fillStyle = 'rgba(7, 13, 19, 0.88)';
    drawRoundedRect(context, panelX, panelY, panelWidth, panelHeight, 18);
    context.fillStyle = '#74b9ff';
    context.font = '500 18px system-ui, sans-serif';
    context.fillText('HEXAGONS · RADAR PLANNING GEOMETRY', panelX + 24, panelY + 33);
    context.fillStyle = '#f4f7fb';
    context.font = '500 31px system-ui, sans-serif';
    context.fillText(dataset.metadata?.name || 'Radar site', panelX + 24, panelY + 70);
    context.font = '400 18px system-ui, sans-serif';
    const ranges = settings.rangeStopsMeters.map(value => `${value / 1000} km`).join(' / ');
    context.fillText(
        `${formatCoordinate(site.geographic, 5)} · ${Math.round(site.elevation)} m · ${view === 'radar' ? 'First-person radar' : 'Oblique planning'} view`,
        panelX + 24,
        panelY + 104,
    );
    context.fillStyle = '#b8c4d1';
    context.fillText(
        `A/B/C ${ranges} · bearing ${settings.bearingDegrees}° · width ${settings.beamWidthDegrees}° · antenna ${settings.observerHeightMeters} m`,
        panelX + 24,
        panelY + 134,
    );
    if (sensitivity) {
        context.fillText(`${sensitivity} · fraction of motion projected into radar range`, panelX + 24, panelY + 162);
        const rampX = panelX + 70;
        const ramp = context.createLinearGradient(rampX, 0, rampX + 150, 0);
        ramp.addColorStop(0, '#3156b8');
        ramp.addColorStop(1, '#ffde70');
        context.font = '400 14px system-ui, sans-serif';
        context.fillText('0%', panelX + 24, panelY + 187);
        context.fillText('100%', rampX + 161, panelY + 187);
        context.fillStyle = ramp;
        context.fillRect(rampX, panelY + 174, 150, 14);
        context.fillStyle = '#8f9caa';
        context.fillText(overlay === 'flow'
            ? `${FLOW_SOURCE.credit} · doi:10.57745/XHQ7TL`
            : 'Geometric sensitivity for nominal terrain visibility within the beam and range.',
        panelX + 24, panelY + 211);
    } else {
        const coverage = areaRange(areas);
        context.fillText(
            `Visible surface: minimum ${coverage.minimum.toFixed(1)} · nominal ${coverage.nominal.toFixed(1)} · maximum ${coverage.maximum.toFixed(1)} km²`,
            panelX + 24,
            panelY + 162,
        );
        context.fillStyle = '#8f9caa';
        context.font = '400 14px system-ui, sans-serif';
        context.fillText(
            'Terrain line of sight only—not propagation or field-safety guidance. Source provenance is embedded in the site manifest.',
            panelX + 24,
            panelY + 190,
        );
    }

    const blob = await new Promise((resolve, reject) => {
        output.toBlob(value => value ? resolve(value) : reject(new Error('PNG encoder returned no data')), 'image/png');
    });
    const link = document.createElement('a');
    const timestamp = new Date().toISOString().replace(/[:.]/g, '-');
    link.download = `radar-${view}-${timestamp}.png`;
    link.href = URL.createObjectURL(blob);
    link.click();
    setTimeout(() => URL.revokeObjectURL(link.href), 1000);
    return blob;
}

