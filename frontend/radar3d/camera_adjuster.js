import { Vector3 } from 'three';
import { isTypingTarget } from './camera_controller.js';

// Scene convention (matches navigation_overlay.js's compass math): +X is east,
// +Y is up, -Z is north. The panel shows raw scene coordinates and names the
// compass direction each axis grows toward so the two never drift.
const AXES = Object.freeze([
    Object.freeze({ key: 'x', label: 'X', hint: 'east +', minus: 'west', plus: 'east' }),
    Object.freeze({ key: 'y', label: 'Y', hint: 'up +', minus: 'down', plus: 'up' }),
    Object.freeze({ key: 'z', label: 'Z', hint: 'south +', minus: 'north', plus: 'south' }),
]);
const STEP_CHOICES = Object.freeze([25, 100, 500, 2000]);
const DEFAULT_STEP_METERS = 500;
const MOTION_RENDER_KEY = 'camera-float';
// Distance the float target is parked ahead of the camera. It only anchors the
// look direction, so any value inside the controls' distance limits works.
const FLOAT_LOOK_DISTANCE = 1500;
const FLOAT_STEPS_PER_SECOND = 4;
const LOOK_RADIANS_PER_PIXEL = 0.0032;
// Short of straight up/down: OrbitControls.update() runs even while disabled and
// its makeSafe() would nudge a fully vertical view sideways.
const MAX_PITCH = Math.PI / 2 - 0.02;

// Float-mode fly keys. Arrows and W/A/S/D belong to MapControls' ground-relative
// keyboard pan, which is gated off while float mode owns the camera, so they are
// free to reuse here. Q/E and Page Up/Down are the radar bearing and antenna
// height bindings and stay live in float mode, so vertical movement uses
// Space/C rather than the usual free-camera Q/E.
const FLY_KEYS = new Map([
    ['w', 'forward'],
    ['arrowup', 'forward'],
    ['s', 'back'],
    ['arrowdown', 'back'],
    ['a', 'left'],
    ['arrowleft', 'left'],
    ['d', 'right'],
    ['arrowright', 'right'],
    [' ', 'up'],
    ['c', 'down'],
]);

function clamp(value, minimum, maximum) {
    return Math.max(minimum, Math.min(maximum, value));
}

export function lookAnglesFromDirection(direction, out = {}) {
    const length = Math.hypot(direction.x, direction.y, direction.z);
    if (!(length > 1e-8)) {
        out.yaw = 0;
        out.pitch = 0;
        return out;
    }
    out.yaw = Math.atan2(-direction.x, -direction.z);
    out.pitch = clamp(Math.asin(clamp(direction.y / length, -1, 1)), -MAX_PITCH, MAX_PITCH);
    return out;
}

export function directionFromLookAngles(yaw, pitch, out = {}) {
    const cosPitch = Math.cos(pitch);
    out.x = -Math.sin(yaw) * cosPitch;
    out.y = Math.sin(pitch);
    out.z = -Math.cos(yaw) * cosPitch;
    return out;
}

// Unit motion vector for the currently held fly keys: forward/back follow the
// full look direction, strafing stays horizontal, and lift is world-vertical.
export function flyMotionFromKeys(heldKeys, yaw, pitch, out = {}) {
    let forward = 0;
    let strafe = 0;
    let lift = 0;
    for (const key of heldKeys) {
        const action = FLY_KEYS.get(key);
        if (action === 'forward') forward += 1;
        else if (action === 'back') forward -= 1;
        else if (action === 'right') strafe += 1;
        else if (action === 'left') strafe -= 1;
        else if (action === 'up') lift += 1;
        else if (action === 'down') lift -= 1;
    }
    const cosPitch = Math.cos(pitch);
    out.x = forward * -Math.sin(yaw) * cosPitch + strafe * Math.cos(yaw);
    out.y = forward * Math.sin(pitch) + lift;
    out.z = forward * -Math.cos(yaw) * cosPitch - strafe * Math.sin(yaw);
    const length = Math.hypot(out.x, out.y, out.z);
    if (length > 1e-8) {
        out.x /= length;
        out.y /= length;
        out.z /= length;
    }
    return out;
}

function panelMarkup() {
    const axes = AXES.map(axis => `
        <div class="camera-axis">
            <label for="camera-axis-${axis.key}"><b>${axis.label}</b><small>${axis.hint}</small></label>
            <div class="camera-axis-row">
                <button type="button" data-axis="${axis.key}" data-sign="-1" aria-label="Move camera ${axis.minus}">−</button>
                <input
                    id="camera-axis-${axis.key}"
                    type="number"
                    inputmode="numeric"
                    step="${DEFAULT_STEP_METERS}"
                    value="0"
                    aria-label="Camera ${axis.label} position in metres"
                >
                <button type="button" data-axis="${axis.key}" data-sign="1" aria-label="Move camera ${axis.plus}">+</button>
            </div>
        </div>
    `).join('');
    const steps = STEP_CHOICES
        .map(step => `<option value="${step}"${step === DEFAULT_STEP_METERS ? ' selected' : ''}>${step} m</option>`)
        .join('');
    return `
        <div class="camera-panel-head">
            <span class="eyebrow">CAMERA</span>
            <button type="button" data-role="float" aria-pressed="false">Float: off</button>
        </div>
        <div class="camera-axes">${axes}</div>
        <div class="camera-panel-foot">
            <label for="camera-step">Step</label>
            <select id="camera-step">${steps}</select>
            <button type="button" data-role="reset">Reset view</button>
        </div>
    `;
}

// Manual three-axis camera placement plus a "float" mode: MapControls is handed
// back, the camera keeps the same three.js camera object, and translation moves
// the controls target rigidly with it so the disabled controller's update() —
// which still runs every frame — stays a no-op instead of snapping the camera
// back onto its orbit. See README "Planning and first-person cameras".
export class CameraAdjuster {
    constructor({ app, host, keyboardTarget = window } = {}) {
        if (!app) throw new TypeError('camera adjuster requires the app');
        this.app = app;
        this.canvas = app.renderer.domElement;
        this.keyboardTarget = keyboardTarget;
        this.stepMeters = DEFAULT_STEP_METERS;
        this.floating = false;
        this.savedPose = null;
        this.savedLimits = null;
        this.heldKeys = new Set();
        this.frameHandle = null;
        this.holdingRender = false;
        this.lastFrameTime = 0;
        this.lookPointerId = null;
        this.lookX = 0;
        this.lookY = 0;
        this.yaw = 0;
        this.pitch = 0;
        this._motion = { x: 0, y: 0, z: 0 };
        this._angles = { yaw: 0, pitch: 0 };
        this._direction = { x: 0, y: 0, z: 0 };
        this._delta = new Vector3();
        this._forward = new Vector3();

        this.root = document.createElement('section');
        this.root.className = 'camera-panel glass-panel';
        this.root.setAttribute('aria-label', 'Camera position adjuster');
        this.root.innerHTML = panelMarkup();
        this.inputs = Object.fromEntries(
            AXES.map(axis => [axis.key, this.root.querySelector(`#camera-axis-${axis.key}`)]),
        );
        this.floatButton = this.root.querySelector('[data-role="float"]');
        this.stepSelect = this.root.querySelector('#camera-step');
        (host || document.getElementById('app-shell') || document.body).appendChild(this.root);

        this._onPanelClick = event => this._handlePanelClick(event);
        this._onPanelChange = event => this._handlePanelChange(event);
        this._onKeyDown = event => this._handleKeyDown(event);
        this._onKeyUp = event => this._handleKeyUp(event);
        this._onBlur = () => this._releaseKeys();
        this._onCameraChange = () => this._handleCameraChange();
        this._onPointerDown = event => this._beginLook(event);
        this._onPointerMove = event => this._updateLook(event);
        this._onPointerUp = () => this._endLook();
        this._onFrame = now => this._step(now);

        this.root.addEventListener('click', this._onPanelClick);
        this.root.addEventListener('change', this._onPanelChange);
        this.keyboardTarget?.addEventListener?.('keydown', this._onKeyDown);
        this.keyboardTarget?.addEventListener?.('keyup', this._onKeyUp);
        this.keyboardTarget?.addEventListener?.('blur', this._onBlur);
        this.app.addEventListener('camerachange', this._onCameraChange);
        this.app.addEventListener('camerapose', this._onCameraChange);
        this.canvas.addEventListener('pointerdown', this._onPointerDown);
        this.canvas.addEventListener('pointerup', this._onPointerUp);
        this.canvas.addEventListener('pointercancel', this._onPointerUp);
        this._syncReadout();
    }

    setFloating(next) {
        if (Boolean(next) === this.floating) return this.floating;
        if (next) this._enterFloat();
        else this._exitFloat();
        return this.floating;
    }

    _enterFloat() {
        const controls = this.app.controls;
        if (!controls.enabled) {
            this.app.setStatus('Leave the radar view before enabling the float camera');
            return;
        }
        this.savedPose = this.app.cameraController.getPose();
        this.savedLimits = {
            minPolarAngle: controls.minPolarAngle,
            maxPolarAngle: controls.maxPolarAngle,
            minDistance: controls.minDistance,
            maxDistance: controls.maxDistance,
        };
        // The disabled controller still clamps in update(); relax the planning
        // limits so a free camera can hover and look anywhere.
        controls.minPolarAngle = 0;
        controls.maxPolarAngle = Math.PI;
        controls.minDistance = 1;
        controls.maxDistance = Infinity;
        this.app.setCameraControlsEnabled(false);
        this.floating = true;
        this._captureLook();
        this._applyLook();
        this._syncFloatUi();
        this.app.setStatus('Float camera · W A S D fly · Space / C rise and fall · drag to look');
    }

    _exitFloat({ restorePose = true } = {}) {
        if (!this.floating) return;
        this.floating = false;
        this._releaseKeys();
        this._endLook();
        if (this.savedLimits) {
            Object.assign(this.app.controls, this.savedLimits);
            this.savedLimits = null;
        }
        if (restorePose) {
            this.app.setCameraControlsEnabled(true);
            if (this.savedPose) this.app.setCameraPose(this.savedPose);
            this.app.setStatus('Planning camera restored');
        }
        this.savedPose = null;
        this._syncFloatUi();
        this._syncReadout();
    }

    _handlePanelClick(event) {
        const button = event.target.closest?.('button');
        if (!button) return;
        if (button.dataset.role === 'float') {
            this.setFloating(!this.floating);
            return;
        }
        if (button.dataset.role === 'reset') {
            this._exitFloat();
            if (this.app.cameraController.reset()) this._syncReadout();
            return;
        }
        if (button.dataset.axis) this._nudge(button.dataset.axis, Number(button.dataset.sign));
    }

    _handlePanelChange(event) {
        if (event.target === this.stepSelect) {
            this.stepMeters = Number(this.stepSelect.value) || DEFAULT_STEP_METERS;
            for (const axis of AXES) this.inputs[axis.key].step = String(this.stepMeters);
            return;
        }
        for (const axis of AXES) {
            if (event.target !== this.inputs[axis.key]) continue;
            // A number input reports '' for anything it cannot parse, and
            // Number('') is 0 — which would fly the camera to the origin.
            const raw = this.inputs[axis.key].value.trim();
            const value = raw === '' ? Number.NaN : Number(raw);
            if (!Number.isFinite(value)) {
                this._syncReadout();
                return;
            }
            this._translate(axis.key, value - this.app.camera.position[axis.key]);
            return;
        }
    }

    _nudge(axisKey, sign) {
        if (!Number.isFinite(sign)) return;
        this._translate(axisKey, sign * this.stepMeters);
    }

    // Camera and controls target move together so the view direction, orbit
    // distance, and polar angle are all preserved.
    _translate(axisKey, amount) {
        if (!amount) return;
        this._delta.set(0, 0, 0);
        this._delta[axisKey] = amount;
        this._applyDelta();
    }

    _applyDelta() {
        this.app.camera.position.add(this._delta);
        this.app.controls.target.add(this._delta);
        this._syncReadout();
        this.app.requestRender('camera-adjust');
    }

    _captureLook() {
        this._forward.copy(this.app.controls.target).sub(this.app.camera.position);
        lookAnglesFromDirection(this._forward, this._angles);
        this.yaw = this._angles.yaw;
        this.pitch = this._angles.pitch;
    }

    _applyLook() {
        directionFromLookAngles(this.yaw, this.pitch, this._direction);
        this._forward.set(this._direction.x, this._direction.y, this._direction.z);
        this.app.controls.target
            .copy(this.app.camera.position)
            .addScaledVector(this._forward, FLOAT_LOOK_DISTANCE);
        this.app.camera.lookAt(this.app.controls.target);
        this.app.requestRender('camera-float-look');
    }

    _beginLook(event) {
        if (!this.floating || !event.isPrimary || event.button !== 0) return;
        this.lookPointerId = event.pointerId;
        this.lookX = event.clientX;
        this.lookY = event.clientY;
        this.canvas.addEventListener('pointermove', this._onPointerMove);
        // Last: setPointerCapture throws for a pointer the browser no longer
        // tracks, and losing capture only costs look-drags past the canvas edge.
        this.canvas.setPointerCapture?.(event.pointerId);
    }

    _updateLook(event) {
        if (event.pointerId !== this.lookPointerId) return;
        this.yaw -= (event.clientX - this.lookX) * LOOK_RADIANS_PER_PIXEL;
        this.pitch = clamp(
            this.pitch - (event.clientY - this.lookY) * LOOK_RADIANS_PER_PIXEL,
            -MAX_PITCH,
            MAX_PITCH,
        );
        this.lookX = event.clientX;
        this.lookY = event.clientY;
        this._applyLook();
    }

    _endLook() {
        if (this.lookPointerId === null) return;
        this.canvas.removeEventListener('pointermove', this._onPointerMove);
        if (this.canvas.hasPointerCapture?.(this.lookPointerId)) {
            this.canvas.releasePointerCapture(this.lookPointerId);
        }
        this.lookPointerId = null;
    }

    _handleKeyDown(event) {
        if (event.defaultPrevented || isTypingTarget(event.target)) return;
        // Keys aimed at the panel's own buttons and select stay with them, so
        // Space still activates a focused button instead of lifting the camera.
        if (event.target instanceof Node && this.root.contains(event.target)) return;
        if (event.metaKey || event.ctrlKey || event.altKey) return;
        const key = event.key.toLowerCase();
        if (key === 'f') {
            event.preventDefault();
            this.setFloating(!this.floating);
            return;
        }
        if (!this.floating || !FLY_KEYS.has(key)) return;
        event.preventDefault();
        this.heldKeys.add(key);
        this._startMotion();
    }

    _handleKeyUp(event) {
        const key = event.key?.toLowerCase?.();
        if (!key || !this.heldKeys.delete(key)) return;
        if (this.heldKeys.size === 0) this._stopMotion();
    }

    _releaseKeys() {
        this.heldKeys.clear();
        this._stopMotion();
    }

    _startMotion() {
        if (this.frameHandle !== null) return;
        if (!this.holdingRender) {
            this.app.beginContinuousRender(MOTION_RENDER_KEY);
            this.holdingRender = true;
        }
        this.lastFrameTime = performance.now();
        this.frameHandle = requestAnimationFrame(this._onFrame);
    }

    _step(now) {
        this.frameHandle = null;
        if (!this.floating || this.heldKeys.size === 0) {
            this._stopMotion();
            return;
        }
        const seconds = clamp((now - this.lastFrameTime) / 1000, 0, 0.1);
        this.lastFrameTime = now;
        this.frameHandle = requestAnimationFrame(this._onFrame);
        flyMotionFromKeys(this.heldKeys, this.yaw, this.pitch, this._motion);
        const distance = this.stepMeters * FLOAT_STEPS_PER_SECOND * seconds;
        this._delta.set(this._motion.x * distance, this._motion.y * distance, this._motion.z * distance);
        if (this._delta.lengthSq() > 0) this._applyDelta();
    }

    _stopMotion() {
        if (this.frameHandle !== null) {
            cancelAnimationFrame(this.frameHandle);
            this.frameHandle = null;
        }
        if (!this.holdingRender) return;
        this.holdingRender = false;
        this.app.endContinuousRender(MOTION_RENDER_KEY);
    }

    // Another module (the radar/planning view switch) taking MapControls back
    // means it has already placed the camera; drop float mode without undoing
    // that pose.
    _handleCameraChange() {
        if (this.floating && this.app.controls.enabled) this._exitFloat({ restorePose: false });
        else this._syncReadout();
    }

    _syncFloatUi() {
        this.floatButton.textContent = this.floating ? 'Float: on' : 'Float: off';
        this.floatButton.setAttribute('aria-pressed', String(this.floating));
        this.root.classList.toggle('is-floating', this.floating);
        this.canvas.classList.toggle('is-float-look', this.floating);
    }

    _syncReadout() {
        const position = this.app.camera.position;
        for (const axis of AXES) {
            const input = this.inputs[axis.key];
            if (input !== document.activeElement) input.value = String(Math.round(position[axis.key]));
        }
    }

    dispose() {
        this._exitFloat();
        this._releaseKeys();
        this.keyboardTarget?.removeEventListener?.('keydown', this._onKeyDown);
        this.keyboardTarget?.removeEventListener?.('keyup', this._onKeyUp);
        this.keyboardTarget?.removeEventListener?.('blur', this._onBlur);
        this.app.removeEventListener('camerachange', this._onCameraChange);
        this.app.removeEventListener('camerapose', this._onCameraChange);
        this.canvas.removeEventListener('pointerdown', this._onPointerDown);
        this.canvas.removeEventListener('pointerup', this._onPointerUp);
        this.canvas.removeEventListener('pointercancel', this._onPointerUp);
        this.canvas.classList.remove('is-float-look');
        this.root.remove();
    }
}
