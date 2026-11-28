import { MapControls } from 'three/addons/controls/MapControls.js';
import { Vector3 } from 'three';

export function isTypingTarget(target) {
    const name = target?.tagName?.toLowerCase?.();
    return name === 'input' || name === 'textarea' || name === 'select' || target?.isContentEditable === true;
}

export class MapCameraController {
    constructor({ camera, element, keyboardTarget = window, requestRender, setContinuous } = {}) {
        this.camera = camera;
        this.element = element;
        this.requestRender = requestRender || (() => {});
        this.setContinuous = setContinuous || (() => {});
        this.controls = new MapControls(camera, element);
        this.controls.enableDamping = false;
        this.controls.dampingFactor = 0.08;
        this.controls.screenSpacePanning = false;
        this.controls.minDistance = 50;
        this.controls.maxDistance = 100000;
        this.controls.maxPolarAngle = Math.PI / 2.08;
        this.interacting = false;
        this.defaultPose = null;

        this._onStart = () => {
            this.interacting = true;
            this.controls.enableDamping = true;
            this.setContinuous(true);
        };
        this._onEnd = () => {
            this.interacting = false;
            this.controls.enableDamping = false;
            this.setContinuous(false);
            this.requestRender('camera-end');
        };
        this._onChange = () => this.requestRender('camera-change');
        this._onKeyDown = event => this._handleKeyDown(event);

        this.controls.addEventListener('start', this._onStart);
        this.controls.addEventListener('end', this._onEnd);
        this.controls.addEventListener('change', this._onChange);
        keyboardTarget?.addEventListener?.('keydown', this._onKeyDown);
        this.keyboardTarget = keyboardTarget;
    }

    captureDefaultPose() {
        this.defaultPose = this.getPose();
    }

    getPose() {
        return {
            position: this.camera.position.clone(),
            target: this.controls.target.clone(),
            up: this.camera.up.clone(),
        };
    }

    setPose({ position, target, up } = {}, { captureDefault = false } = {}) {
        if (position) this.camera.position.copy(position);
        if (target) this.controls.target.copy(target);
        if (up) this.camera.up.copy(up);
        this.camera.lookAt(this.controls.target);
        this.controls.update();
        if (captureDefault) this.captureDefaultPose();
        this.requestRender('camera-pose');
    }

    reset() {
        if (!this.defaultPose) return false;
        this.setPose(this.defaultPose);
        return true;
    }

    update() {
        return this.controls.update();
    }

    setEnabled(enabled) {
        this.controls.enabled = Boolean(enabled);
        if (!enabled) {
            this.interacting = false;
            this.setContinuous(false);
        }
    }

    _handleKeyDown(event) {
        // Whoever disabled the controller owns the camera (radar view, float
        // camera); its keys must not be shadowed by map pan/dolly/reset.
        if (!this.controls.enabled) return;
        if (event.defaultPrevented || isTypingTarget(event.target) || event.metaKey || event.ctrlKey || event.altKey) return;
        const key = event.key.toLowerCase();
        if (key === 'r' || key === '0') {
            if (this.reset()) event.preventDefault();
            return;
        }

        const distance = this.camera.position.distanceTo(this.controls.target);
        if (key === '+' || key === '=') {
            event.preventDefault();
            this._dolly(0.82);
            return;
        }
        if (key === '-' || key === '_') {
            event.preventDefault();
            this._dolly(1.22);
            return;
        }

        const direction = new Vector3(
            this.controls.target.x - this.camera.position.x,
            0,
            this.controls.target.z - this.camera.position.z,
        );
        if (direction.lengthSq() < 1e-8) direction.set(0, 0, -1);
        direction.normalize();
        const right = new Vector3(-direction.z, 0, direction.x);
        const step = Math.max(25, distance * 0.08);
        let delta = null;
        if (key === 'arrowup' || key === 'w') delta = direction;
        else if (key === 'arrowdown' || key === 's') delta = direction.multiplyScalar(-1);
        else if (key === 'arrowright' || key === 'd') delta = right;
        else if (key === 'arrowleft' || key === 'a') delta = right.multiplyScalar(-1);
        if (!delta) return;
        event.preventDefault();
        delta.multiplyScalar(step);
        this.camera.position.add(delta);
        this.controls.target.add(delta);
        this.requestRender('keyboard-pan');
    }

    _dolly(scale) {
        const offset = this.camera.position.clone().sub(this.controls.target);
        const distance = offset.length();
        if (!Number.isFinite(distance) || distance < 1e-8) return;
        const next = Math.max(this.controls.minDistance, Math.min(this.controls.maxDistance, distance * scale));
        this.camera.position.copy(this.controls.target).add(offset.multiplyScalar(next / distance));
        this.requestRender('keyboard-dolly');
    }

    dispose() {
        this.keyboardTarget?.removeEventListener?.('keydown', this._onKeyDown);
        this.controls.removeEventListener('start', this._onStart);
        this.controls.removeEventListener('end', this._onEnd);
        this.controls.removeEventListener('change', this._onChange);
        this.controls.dispose();
    }
}
