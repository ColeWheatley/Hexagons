import { Raycaster, Vector2 } from 'three';

export function pointerToNdc(event, element) {
    const rect = element.getBoundingClientRect();
    const width = Math.max(1, rect.width);
    const height = Math.max(1, rect.height);
    return {
        x: ((event.clientX - rect.left) / width) * 2 - 1,
        y: -((event.clientY - rect.top) / height) * 2 + 1,
    };
}

export class PointerPickController {
    constructor({ element, camera, onPick, onHover, dragTolerancePx = 5 } = {}) {
        this.element = element;
        this.camera = camera;
        this.onPick = onPick || (() => {});
        this.onHover = onHover || (() => {});
        this.dragTolerancePx = dragTolerancePx;
        this.picker = null;
        this.pointerStart = null;
        this.sequence = 0;
        this.hoverSequence = 0;
        this.hoverEvent = null;
        this.hoverFrame = null;
        this.raycaster = new Raycaster();
        this.ndc = new Vector2();
        // Reused across every hover: pointer moves must not allocate.
        this.hoverContext = {
            ndc: this.ndc,
            ray: this.raycaster.ray,
            camera,
            originalEvent: null,
        };
        this._onPointerDown = event => this._pointerDown(event);
        this._onPointerUp = event => this._pointerUp(event);
        this._onPointerMove = event => this._pointerMove(event);
        this._onPointerLeave = () => this._endHover();
        this._onPointerCancel = () => {
            this.pointerStart = null;
            this._endHover();
        };
        element.addEventListener('pointerdown', this._onPointerDown);
        element.addEventListener('pointerup', this._onPointerUp);
        element.addEventListener('pointermove', this._onPointerMove);
        element.addEventListener('pointerleave', this._onPointerLeave);
        element.addEventListener('pointercancel', this._onPointerCancel);
    }

    setPicker(picker) {
        if (picker !== null && typeof picker !== 'function') throw new TypeError('terrain picker must be a function or null');
        this.picker = picker;
        this.element.classList.toggle('is-pickable', Boolean(picker));
        if (!picker) this._endHover();
    }

    _aimAt(event) {
        const normalized = pointerToNdc(event, this.element);
        this.ndc.set(normalized.x, normalized.y);
        this.raycaster.setFromCamera(this.ndc, this.camera);
    }

    _pointerDown(event) {
        if (!this.picker || !event.isPrimary || event.button !== 0) return;
        this.pointerStart = { id: event.pointerId, x: event.clientX, y: event.clientY };
        // The pin belongs to the cursor, not the world: drop it while the
        // button is held so an orbit does not drag a stale point around.
        this._endHover();
    }

    _pointerUp(event) {
        const start = this.pointerStart;
        this.pointerStart = null;
        if (!this.picker || !start || start.id !== event.pointerId) return;
        if (Math.hypot(event.clientX - start.x, event.clientY - start.y) > this.dragTolerancePx) return;
        this._aimAt(event);
        const context = {
            ndc: this.ndc.clone(),
            ray: this.raycaster.ray.clone(),
            camera: this.camera,
            originalEvent: event,
        };
        const sequence = ++this.sequence;
        Promise.resolve(this.picker(context)).then(result => {
            if (sequence === this.sequence && result != null) this.onPick(result, context);
        }).catch(error => {
            console.error('[RADAR3D] Terrain picker failed', error);
        });
    }

    // Hover picks are coalesced to one raycast per animation frame, which is
    // both the display rate and the rate the pin can actually be drawn at.
    _pointerMove(event) {
        if (!this.picker || !event.isPrimary || event.buttons !== 0 || this.pointerStart) return;
        this.hoverEvent = event;
        if (this.hoverFrame !== null) return;
        this.hoverFrame = requestAnimationFrame(() => this._runHover());
    }

    _runHover() {
        this.hoverFrame = null;
        const event = this.hoverEvent;
        this.hoverEvent = null;
        if (!event || !this.picker) return;
        this._aimAt(event);
        this.hoverContext.originalEvent = event;
        const context = this.hoverContext;
        const sequence = ++this.hoverSequence;
        Promise.resolve(this.picker(context)).then(result => {
            if (sequence === this.hoverSequence) this.onHover(result ?? null, context);
        }).catch(error => {
            console.error('[RADAR3D] Terrain hover pick failed', error);
        });
    }

    _endHover() {
        if (this.hoverFrame !== null) cancelAnimationFrame(this.hoverFrame);
        this.hoverFrame = null;
        this.hoverEvent = null;
        this.hoverSequence++;
        this.onHover(null, null);
    }

    dispose() {
        this.sequence++;
        if (this.hoverFrame !== null) cancelAnimationFrame(this.hoverFrame);
        this.hoverFrame = null;
        this.hoverSequence++;
        this.element.removeEventListener('pointerdown', this._onPointerDown);
        this.element.removeEventListener('pointerup', this._onPointerUp);
        this.element.removeEventListener('pointermove', this._onPointerMove);
        this.element.removeEventListener('pointerleave', this._onPointerLeave);
        this.element.removeEventListener('pointercancel', this._onPointerCancel);
    }
}
