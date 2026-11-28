// Circular bearing dial. Owns a real (visually hidden) range input so
// `controls.inputs.bearing` keeps behaving like every other slider: anything
// that sets `.value` and dispatches `input` — keyboard shortcuts, presets,
// restored state — drives the dial, and the dial drives them right back.

const SIZE = 120;
const CENTER = SIZE / 2;
const FACE_RADIUS = 52;
const CARDINAL_RADIUS = 41;
const BEAM_RADIUS = 33;

const CARDINALS = Object.freeze([
    Object.freeze({ label: 'N', bearing: 0 }),
    Object.freeze({ label: 'E', bearing: 90 }),
    Object.freeze({ label: 'S', bearing: 180 }),
    Object.freeze({ label: 'W', bearing: 270 }),
]);

const KEY_STEPS = Object.freeze({
    ArrowRight: 1, ArrowUp: 1, ArrowLeft: -1, ArrowDown: -1,
    PageUp: 10, PageDown: -10,
});

function normalize(degrees) {
    return ((Math.round(Number(degrees)) % 360) + 360) % 360;
}

function point(radius, degrees) {
    const radians = degrees * Math.PI / 180;
    return {
        x: CENTER + Math.sin(radians) * radius,
        y: CENTER - Math.cos(radians) * radius,
    };
}

function tickMarkup() {
    const ticks = [];
    for (let degrees = 0; degrees < 360; degrees += 15) {
        const major = degrees % 45 === 0;
        const inner = point(FACE_RADIUS - (major ? 8 : 4), degrees);
        const outer = point(FACE_RADIUS, degrees);
        ticks.push(
            `<line class="rose-tick${major ? ' is-major' : ''}" x1="${inner.x.toFixed(2)}" y1="${inner.y.toFixed(2)}" x2="${outer.x.toFixed(2)}" y2="${outer.y.toFixed(2)}"/>`,
        );
    }
    return ticks.join('');
}

function cardinalMarkup() {
    return CARDINALS
        .map(({ label, bearing }) => {
            const at = point(CARDINAL_RADIUS, bearing);
            return `<text class="rose-cardinal" data-bearing="${bearing}" x="${at.x.toFixed(2)}" y="${at.y.toFixed(2)}" text-anchor="middle" dominant-baseline="central">${label}</text>`;
        })
        .join('');
}

// Scope-style wedge from the hub, so beam width reads at a glance. Drawn
// centered on north; the needle group's rotation aims it.
function beamSectorPath(widthDegrees) {
    const width = Math.max(0, Math.min(360, Number(widthDegrees) || 0));
    if (width <= 0) return '';
    // A single arc whose endpoints coincide is dropped by SVG, so an
    // all-round beam is drawn as two half circles instead.
    if (width >= 360) {
        const top = point(BEAM_RADIUS, 0);
        const bottom = point(BEAM_RADIUS, 180);
        return [
            `M${top.x.toFixed(2)} ${top.y.toFixed(2)}`,
            `A${BEAM_RADIUS} ${BEAM_RADIUS} 0 1 1 ${bottom.x.toFixed(2)} ${bottom.y.toFixed(2)}`,
            `A${BEAM_RADIUS} ${BEAM_RADIUS} 0 1 1 ${top.x.toFixed(2)} ${top.y.toFixed(2)}`,
            'Z',
        ].join(' ');
    }
    const start = point(BEAM_RADIUS, -width / 2);
    const end = point(BEAM_RADIUS, width / 2);
    return [
        `M${CENTER} ${CENTER}`,
        `L${start.x.toFixed(2)} ${start.y.toFixed(2)}`,
        `A${BEAM_RADIUS} ${BEAM_RADIUS} 0 ${width > 180 ? 1 : 0} 1 ${end.x.toFixed(2)} ${end.y.toFixed(2)}`,
        'Z',
    ].join(' ');
}

export class CompassRose {
    constructor({ id = 'bearing', label = 'Bearing', value = 0, beamWidthDegrees = 360 } = {}) {
        this.beamWidthDegrees = beamWidthDegrees;
        this.element = document.createElement('div');
        this.element.className = 'radar-compass';
        this.element.innerHTML = `
            <div class="radar-compass-label">
                <span>${label} <small>drag to aim</small></span>
                <output for="${id}">${normalize(value)}°</output>
            </div>
            <div class="radar-compass-dial" data-role="dial">
                <svg viewBox="0 0 ${SIZE} ${SIZE}" aria-hidden="true">
                    <circle class="rose-face" cx="${CENTER}" cy="${CENTER}" r="${FACE_RADIUS}"/>
                    <g>${tickMarkup()}</g>
                    ${cardinalMarkup()}
                    <g data-role="needle" transform="rotate(0 ${CENTER} ${CENTER})">
                        <path class="rose-beam" data-role="beam" d=""/>
                        <path class="rose-needle" d="M60 22 L64.5 57 L60 53 L55.5 57 Z"/>
                        <line class="rose-needle-tail" x1="60" y1="64" x2="60" y2="74"/>
                    </g>
                    <circle class="rose-hub" cx="${CENTER}" cy="${CENTER}" r="3"/>
                </svg>
                <input id="${id}" class="radar-compass-input" type="range" min="0" max="359" step="1"
                    value="${normalize(value)}" aria-label="${label}, degrees clockwise from north">
            </div>
        `;
        this.input = this.element.querySelector('input');
        this.dial = this.element.querySelector('[data-role="dial"]');
        this.needle = this.element.querySelector('[data-role="needle"]');
        this.beam = this.element.querySelector('[data-role="beam"]');
        this._installEvents();
        this.render();
    }

    get value() {
        return normalize(this.input.value);
    }

    _installEvents() {
        this.dial.addEventListener('pointerdown', event => {
            if (event.button != null && event.button !== 0) return;
            // Deliberately not focusing the input: radar_planner's global Q/E
            // and the camera's R/0 bail out on any focused input
            // (isTypingTarget), so grabbing focus on every drag would silently
            // disable those shortcuts. The dial stays Tab-reachable instead.
            event.preventDefault();
            const cardinal = event.target.dataset?.bearing;
            if (cardinal != null) {
                this._commit(Number(cardinal));
                return;
            }
            this.dial.setPointerCapture(event.pointerId);
            this._dragging = true;
            this._aimAt(event);
        });
        this.dial.addEventListener('pointermove', event => {
            if (this._dragging) this._aimAt(event);
        });
        for (const type of ['pointerup', 'pointercancel']) {
            this.dial.addEventListener(type, event => {
                if (!this._dragging) return;
                this._dragging = false;
                if (this.dial.hasPointerCapture(event.pointerId)) {
                    this.dial.releasePointerCapture(event.pointerId);
                }
            });
        }
        // Bearing wraps, so own the arrow keys rather than letting the range
        // input dead-end at 0/359. stopPropagation keeps a global shortcut
        // handler from applying the same keypress a second time.
        this.input.addEventListener('keydown', event => {
            const step = KEY_STEPS[event.key];
            if (step == null || event.metaKey || event.ctrlKey || event.altKey) return;
            event.preventDefault();
            event.stopPropagation();
            this._commit(this.value + step * (event.shiftKey ? 10 : 1));
        });
        // Anything else that writes the input (keyboard shortcuts, restored
        // settings) still repaints the dial.
        this.input.addEventListener('input', () => this.render());
    }

    _aimAt(event) {
        const bounds = this.dial.getBoundingClientRect();
        const deltaX = event.clientX - (bounds.left + bounds.width / 2);
        const deltaY = event.clientY - (bounds.top + bounds.height / 2);
        if (Math.hypot(deltaX, deltaY) < 4) return;
        this._commit(Math.atan2(deltaX, -deltaY) * 180 / Math.PI);
    }

    _commit(degrees) {
        const bearing = normalize(degrees);
        if (bearing === this.value) return;
        this.input.value = String(bearing);
        this.render();
        this.input.dispatchEvent(new Event('input', { bubbles: true }));
    }

    /** Repaint from the input's current value; beam width is optional. */
    render({ beamWidthDegrees } = {}) {
        if (Number.isFinite(beamWidthDegrees)) this.beamWidthDegrees = beamWidthDegrees;
        const bearing = this.value;
        this.needle.setAttribute('transform', `rotate(${bearing} ${CENTER} ${CENTER})`);
        this.beam.setAttribute('d', beamSectorPath(this.beamWidthDegrees));
        this.input.setAttribute('aria-valuetext', `${bearing} degrees`);
    }
}
