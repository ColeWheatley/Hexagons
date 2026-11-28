import { CompassRose } from './compass_rose.js';
import { formatCoordinate } from './geo.js';
import { COVERAGE_COLORS, SLOPE_BINS } from './palette.mjs';
import { FLOW_SOURCE, SENSITIVITY_LABELS } from './sensitivity.mjs';

// Swatch for the "< 30° imagery" bin, which has no overlay color.
const IMAGERY_BIN_SWATCH = 'rgba(255, 255, 255, 0.16)';

function slopeTickMarkup() {
    return SLOPE_BINS
        .map((bin, index) => `<span>${bin.minimumDegrees}°${index === SLOPE_BINS.length - 1 ? '+' : ''}</span>`)
        .join('');
}

function slopeRampGradient() {
    const segment = 100 / SLOPE_BINS.length;
    const stops = SLOPE_BINS
        .map((bin, index) => `${bin.color || IMAGERY_BIN_SWATCH} ${index * segment}% ${(index + 1) * segment}%`)
        .join(', ');
    return `linear-gradient(90deg, ${stops})`;
}

export const DEFAULT_RADAR_SETTINGS = Object.freeze({
    rangeStopsMeters: Object.freeze([0, 10_000, 16_000]),
    bearingDegrees: 270,
    beamWidthDegrees: 90,
    observerHeightMeters: 2,
    verticalUncertaintyMeters: 0,
    observerHeightUncertaintyMeters: 0.5,
    effectiveEarthRadiusFactor: 4 / 3,
    maxRangeMeters: 20_000,
    snapEnabled: false,
    snapRadiusMeters: 600,
});

function slider({ id, label, min, max, step, value, unit = '', tone = '' }) {
    const wrapper = document.createElement('label');
    wrapper.className = `radar-slider ${tone}`.trim();
    wrapper.htmlFor = id;
    wrapper.innerHTML = `
        <span>${label}</span>
        <output for="${id}">${value}${unit}</output>
        <input id="${id}" type="range" min="${min}" max="${max}" step="${step}" value="${value}">
    `;
    return wrapper;
}

function formatArea(value) {
    return Number.isFinite(value) ? `${value.toFixed(value >= 100 ? 0 : 1)} km²` : '—';
}

export class RadarControls extends EventTarget {
    constructor(initial = DEFAULT_RADAR_SETTINGS, { hasFlowDirections = false } = {}) {
        super();
        this.root = document.createElement('div');
        this.root.className = 'radar-controls';
        // Expose the shared coverage palette to style.css so legend swatches
        // and slider accents cannot drift from the scene/shader colors.
        this.root.style.setProperty('--coverage-near', COVERAGE_COLORS.near.hex);
        this.root.style.setProperty('--coverage-far', COVERAGE_COLORS.far.hex);
        this.root.style.setProperty('--coverage-observer', COVERAGE_COLORS.observer.hex);
        this.root.innerHTML = `
            <div class="view-switch" role="group" aria-label="Camera view">
                <button type="button" class="is-active" data-view="planning" aria-pressed="true">Planning</button>
                <button type="button" data-view="radar" aria-pressed="false">Radar view</button>
            </div>
            <div class="surface-switch" role="group" aria-label="Terrain coloring">
                <span>Terrain color</span>
                <button type="button" class="is-active" data-surface="imagery" aria-pressed="true">Imagery</button>
                <button type="button" data-surface="slope" aria-pressed="false">Gradient</button>
            </div>
            <section class="slope-key" data-role="slope-key" aria-label="Terrain gradient legend" hidden>
                <div class="section-heading"><b>Surface gradient</b><span>degrees from horizontal</span></div>
                <i class="slope-ramp" aria-hidden="true" style="background: ${slopeRampGradient()}"></i>
                <div class="slope-ticks" aria-hidden="true">
                    ${slopeTickMarkup()}
                </div>
            </section>
            <section class="radar-overlay control-section">
                <label for="radar-overlay">Radar overlay</label>
                <select id="radar-overlay">
                    <option value="coverage">Coverage</option>
                    <option value="vertical">${SENSITIVITY_LABELS.vertical}</option>
                    ${hasFlowDirections ? `<option value="flow">${SENSITIVITY_LABELS.flow}</option>` : ''}
                </select>
                <div class="sensitivity-key" data-role="sensitivity-key" hidden>
                    <div class="section-heading"><b>Motion projected into radar range</b></div>
                    <i class="sensitivity-ramp" aria-hidden="true"></i>
                    <div class="slope-ticks"><span>0%</span><span>50%</span><span>100%</span></div>
                    <p class="planning-note">Nominally visible terrain inside the beam and range.</p>
                    <p data-role="flow-source" class="planning-note" hidden>
                        <a href="${FLOW_SOURCE.url}" target="_blank" rel="noopener">${FLOW_SOURCE.title}</a><br>
                        ${FLOW_SOURCE.credit} · 50 m source resolution
                    </p>
                </div>
                <p data-role="overlay-note" class="planning-note" aria-live="polite" hidden></p>
            </section>
            <section class="site-readout" aria-live="polite">
                <span class="control-kicker">RADAR SITE PREVIEW</span>
                <strong data-role="coordinate">Preparing terrain…</strong>
                <span data-role="elevation">—</span>
                <span data-role="snap-note" hidden></span>
            </section>
            <section class="control-section" data-role="range-controls">
                <div class="section-heading"><b>Range bands</b><span>slant distance</span></div>
            </section>
            <section class="control-section" data-role="beam-controls">
                <div class="section-heading"><b>Radar geometry</b><span>clockwise from north</span></div>
            </section>
            <section class="control-section">
                <div class="section-heading"><b>Site search</b><span>optional optimizer</span></div>
                <label class="toggle-row" for="snap-enabled">
                    <input id="snap-enabled" type="checkbox">
                    <span><b>Snap to better site</b><small>maximize definitely visible surface area nearby</small></span>
                </label>
                <div data-role="snap-radius"></div>
            </section>
            <section class="certainty-key" aria-label="Coverage certainty legend">
                <div class="section-heading"><b>Coverage certainty</b><span>bounded scenarios</span></div>
                <span><i class="coverage-solid"></i>Minimum · definitely visible</span>
                <span><i class="coverage-nominal"></i>Nominal</span>
                <span><i class="coverage-possible"></i>Maximum · possibly visible</span>
            </section>
            <section class="coverage-stats" aria-live="polite">
                <div><span>Minimum</span><strong data-stat="minimum">—</strong></div>
                <div><span>Nominal</span><strong data-stat="nominal">—</strong></div>
                <div><span>Maximum</span><strong data-stat="maximum">—</strong></div>
            </section>
            <div class="analysis-progress" data-role="analysis-progress" hidden>
                <div><span data-role="analysis-label">Tracing terrain…</span><b data-role="analysis-percent">0%</b></div>
                <progress max="1" value="0"></progress>
            </div>
            <div class="planner-actions">
                <button type="button" class="primary" data-action="export">Export PNG</button>
            </div>
            <p class="planning-note">Terrain line-of-sight planning geometry—not a radar propagation or field-safety model.</p>
        `;

        const rangeHost = this.root.querySelector('[data-role="range-controls"]');
        rangeHost.append(
            slider({ id: 'range-a', label: 'A · start', min: 0, max: 20, step: 0.5, value: initial.rangeStopsMeters[0] / 1000, unit: ' km' }),
            slider({ id: 'range-b', label: 'B · near limit', min: 0, max: 20, step: 0.5, value: initial.rangeStopsMeters[1] / 1000, unit: ' km', tone: 'near' }),
            slider({ id: 'range-c', label: 'C · far limit', min: 0.5, max: 20, step: 0.5, value: initial.rangeStopsMeters[2] / 1000, unit: ' km', tone: 'far' }),
        );
        const beamHost = this.root.querySelector('[data-role="beam-controls"]');
        this.compass = new CompassRose({
            id: 'bearing',
            label: 'Bearing',
            value: initial.bearingDegrees,
            beamWidthDegrees: initial.beamWidthDegrees,
        });
        beamHost.append(
            this.compass.element,
            slider({ id: 'beam-width', label: 'Horizontal width', min: 5, max: 360, step: 1, value: initial.beamWidthDegrees, unit: '°' }),
            slider({ id: 'antenna-height', label: 'Antenna height', min: 0, max: 30, step: 0.5, value: initial.observerHeightMeters, unit: ' m' }),
            slider({ id: 'terrain-uncertainty', label: 'Additional error bound', min: 0, max: 20, step: 0.5, value: initial.verticalUncertaintyMeters, unit: ' m' }),
        );
        this.root.querySelector('[data-role="snap-radius"]').append(
            slider({ id: 'snap-radius', label: 'Search radius', min: 0, max: 2000, step: 100, value: initial.snapRadiusMeters, unit: ' m' }),
        );
        this.inputs = Object.fromEntries(
            [...this.root.querySelectorAll('input')].map(input => [input.id, input]),
        );
        this.outputs = Object.fromEntries(
            [...this.root.querySelectorAll('output')].map(output => [output.htmlFor, output]),
        );
        this.overlay = this.root.querySelector('#radar-overlay');
        this.view = 'planning';
        this.surfaceMode = 'imagery';
        this.currentSite = null;
        this.currentAreas = null;
        this._installEvents();
        this._refreshOutputs();
    }

    _installEvents() {
        this.overlay.addEventListener('change', () => {
            this.dispatchEvent(new CustomEvent('overlaychange'));
        });
        for (const input of Object.values(this.inputs)) {
            input.addEventListener('input', () => {
                this._enforceRangeOrder(input.id);
                this._refreshOutputs();
                const retrace = ['antenna-height', 'terrain-uncertainty', 'snap-enabled', 'snap-radius']
                    .includes(input.id);
                this.dispatchEvent(new CustomEvent('settingschange', {
                    detail: { settings: this.settings(), retrace, source: input.id },
                }));
            });
        }
        for (const button of this.root.querySelectorAll('[data-view]')) {
            button.addEventListener('click', () => this.setView(button.dataset.view, { emit: true }));
        }
        for (const button of this.root.querySelectorAll('[data-surface]')) {
            button.addEventListener('click', () => this.setSurface(button.dataset.surface, { emit: true }));
        }
        for (const button of this.root.querySelectorAll('[data-action]')) {
            button.addEventListener('click', () => {
                this.dispatchEvent(new CustomEvent(button.dataset.action, {
                    detail: { settings: this.settings(), site: this.currentSite },
                }));
            });
        }
    }

    _enforceRangeOrder(changed) {
        const a = Number(this.inputs['range-a'].value);
        let b = Number(this.inputs['range-b'].value);
        let c = Number(this.inputs['range-c'].value);
        if (changed === 'range-a' && a > b) b = a;
        if (changed === 'range-b') {
            if (b < a) this.inputs['range-a'].value = String(b);
            if (b > c) c = b;
        }
        if (changed === 'range-c' && c < b) b = c;
        this.inputs['range-b'].value = String(b);
        this.inputs['range-c'].value = String(c);
    }

    _refreshOutputs() {
        const units = {
            'range-a': ' km', 'range-b': ' km', 'range-c': ' km',
            bearing: '°', 'beam-width': '°', 'antenna-height': ' m',
            'terrain-uncertainty': ' m', 'snap-radius': ' m',
        };
        for (const [id, output] of Object.entries(this.outputs)) {
            output.value = `${this.inputs[id].value}${units[id] || ''}`;
            output.textContent = output.value;
        }
        this.compass.render({ beamWidthDegrees: Number(this.inputs['beam-width'].value) });
        const snapEnabled = this.inputs['snap-enabled'].checked;
        this.root.querySelector('[data-role="snap-radius"]').hidden = !snapEnabled;
    }

    settings() {
        return {
            rangeStopsMeters: [
                Number(this.inputs['range-a'].value) * 1000,
                Number(this.inputs['range-b'].value) * 1000,
                Number(this.inputs['range-c'].value) * 1000,
            ],
            bearingDegrees: Number(this.inputs.bearing.value),
            beamWidthDegrees: Number(this.inputs['beam-width'].value),
            observerHeightMeters: Number(this.inputs['antenna-height'].value),
            verticalUncertaintyMeters: Number(this.inputs['terrain-uncertainty'].value),
            observerHeightUncertaintyMeters: DEFAULT_RADAR_SETTINGS.observerHeightUncertaintyMeters,
            effectiveEarthRadiusFactor: DEFAULT_RADAR_SETTINGS.effectiveEarthRadiusFactor,
            maxRangeMeters: DEFAULT_RADAR_SETTINGS.maxRangeMeters,
            snapEnabled: this.inputs['snap-enabled'].checked,
            snapRadiusMeters: Number(this.inputs['snap-radius'].value),
        };
    }

    snapSettings() {
        const settings = this.settings();
        return {
            enabled: settings.snapEnabled,
            radiusMeters: settings.snapRadiusMeters,
            candidateSpacingMeters: 240,
            maxCandidates: 25,
            bandWeights: [1, 1.2],
            slopePenaltySquareMetersPerGrade: 25_000,
        };
    }

    setView(view, { emit = false } = {}) {
        if (!['planning', 'radar'].includes(view)) return;
        this.view = view;
        for (const button of this.root.querySelectorAll('[data-view]')) {
            const active = button.dataset.view === view;
            button.classList.toggle('is-active', active);
            button.setAttribute('aria-pressed', String(active));
        }
        if (emit) this.dispatchEvent(new CustomEvent('viewchange', { detail: { view } }));
    }

    setSurface(mode, { emit = false } = {}) {
        if (!['imagery', 'slope'].includes(mode)) return;
        this.surfaceMode = mode;
        for (const button of this.root.querySelectorAll('[data-surface]')) {
            const active = button.dataset.surface === mode;
            button.classList.toggle('is-active', active);
            button.setAttribute('aria-pressed', String(active));
        }
        this.root.querySelector('[data-role="slope-key"]').hidden = mode !== 'slope';
        if (emit) this.dispatchEvent(new CustomEvent('surfacechange', { detail: { mode } }));
    }

    setOverlayNote(note = '') {
        const mode = this.overlay.value;
        const coverage = mode === 'coverage';
        this.root.querySelector('.certainty-key').hidden = !coverage;
        this.root.querySelector('.coverage-stats').hidden = !coverage;
        this.root.querySelector('[data-role="sensitivity-key"]').hidden = coverage;
        this.root.querySelector('[data-role="flow-source"]').hidden = mode !== 'flow';
        const status = this.root.querySelector('[data-role="overlay-note"]');
        status.textContent = note;
        status.hidden = !note;
    }

    setSite(site, { requestedSite = null, snap = null } = {}) {
        this.currentSite = site;
        this.root.querySelector('[data-role="coordinate"]').textContent = formatCoordinate(site?.geographic, 5);
        this.root.querySelector('[data-role="elevation"]').textContent = Number.isFinite(site?.elevation)
            ? `${Math.round(site.elevation).toLocaleString()} m ground elevation`
            : '—';
        const note = this.root.querySelector('[data-role="snap-note"]');
        if (snap?.snapped && requestedSite) {
            const moved = snap.snapDistanceMeters;
            note.textContent = `Suggested ${Math.round(moved)} m away · +${Math.max(0, snap.scoreGain / 1_000_000).toFixed(1)} weighted km²`;
            note.hidden = false;
        } else {
            note.hidden = true;
        }
    }

    setAreas(areas) {
        this.currentAreas = areas;
        const minimum = (areas?.minimumNear || 0) + (areas?.minimumFar || 0);
        const nominal = (areas?.nominalNear || 0) + (areas?.nominalFar || 0);
        const maximum = (areas?.maximumNear || 0) + (areas?.maximumFar || 0);
        this.root.querySelector('[data-stat="minimum"]').textContent = formatArea(minimum);
        this.root.querySelector('[data-stat="nominal"]').textContent = formatArea(nominal);
        this.root.querySelector('[data-stat="maximum"]').textContent = formatArea(maximum);
    }

    setAnalysisProgress(progress = null, label = 'Tracing terrain…') {
        const host = this.root.querySelector('[data-role="analysis-progress"]');
        host.hidden = progress == null;
        if (progress == null) return;
        const normalized = Math.max(0, Math.min(1, Number(progress)));
        host.querySelector('progress').value = normalized;
        host.querySelector('[data-role="analysis-label"]').textContent = label;
        host.querySelector('[data-role="analysis-percent"]').textContent = `${Math.round(normalized * 100)}%`;
    }
}
