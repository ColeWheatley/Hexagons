import {
    Color,
    DirectionalLight,
    GridHelper,
    HemisphereLight,
    PerspectiveCamera,
    Scene,
    SRGBColorSpace,
    Vector3,
    WebGLRenderer,
} from 'three';
import { MapCameraController } from './camera_controller.js';
import { navigationOverlayState } from './navigation_overlay.js';
import { DataLoadingOverlay } from './loading_overlay.js';
import { cappedDevicePixelRatio, rendererOptions, resizeRenderer, watchDevicePixelRatio } from './render_policy.js';
import { RenderScheduler } from './render_scheduler.js';
import { ScenePorts } from './scene_ports.js';
import { PointerPickController } from './pointer_picker.js';

const DEFAULT_CAMERA_POSITION = new Vector3(9000, 7500, 9000);
const DEFAULT_CAMERA_TARGET = new Vector3(0, 0, 0);

export class Radar3DApp extends EventTarget {
    constructor({ container, controlsSlot, statusElement } = {}) {
        super();
        if (!container) throw new TypeError('canvas container is required');
        this.container = container;
        this.controlsSlot = controlsSlot || null;
        this.statusElement = statusElement || null;
        this.scene = new Scene();
        this.scene.background = new Color(0x090d12);
        this.camera = new PerspectiveCamera(60, 1, 1, 100000);
        this.camera.position.copy(DEFAULT_CAMERA_POSITION);

        this.renderer = new WebGLRenderer(rendererOptions());
        this.renderer.outputColorSpace = SRGBColorSpace;
        this.renderer.setClearColor(this.scene.background, 1);
        this.renderer.domElement.tabIndex = 0;
        this.container.appendChild(this.renderer.domElement);

        this._installLights();
        this.renderScheduler = new RenderScheduler({
            frame: frame => this._renderFrame(frame),
            requestAnimationFrame: window.requestAnimationFrame.bind(window),
            cancelAnimationFrame: window.cancelAnimationFrame.bind(window),
            document,
        });
        this.cameraController = new MapCameraController({
            camera: this.camera,
            element: this.renderer.domElement,
            requestRender: reason => this.requestRender(reason),
            setContinuous: active => {
                if (active) this.renderScheduler.hold('map-controls');
                else this.renderScheduler.release('map-controls');
            },
        });
        this.cameraController.setPose({
            position: DEFAULT_CAMERA_POSITION,
            target: DEFAULT_CAMERA_TARGET,
        }, { captureDefault: true });
        this.controls = this.cameraController.controls;

        this.scenePorts = new ScenePorts(this.scene, {
            requestRender: reason => this.requestRender(reason),
        });
        this._installGuide();
        this.pickController = new PointerPickController({
            element: this.renderer.domElement,
            camera: this.camera,
            onPick: (detail, context) => {
                this.dispatchEvent(new CustomEvent('terrainpick', { detail: { result: detail, context } }));
            },
            // result is null when the cursor leaves the terrain or the canvas.
            onHover: (result, context) => {
                this.dispatchEvent(new CustomEvent('terrainhover', { detail: { result, context } }));
            },
        });
        const loadingRoot = document.getElementById('data-loading-overlay');
        this.dataLoadingOverlay = loadingRoot ? new DataLoadingOverlay({
            root: loadingRoot,
            onAction: detail => {
                this.dispatchEvent(new CustomEvent('dataloadingaction', { detail }));
            },
        }) : null;

        this.scaleBar = document.getElementById('distance-scale-bar');
        this.scaleLabel = document.getElementById('distance-scale-label');
        this.compassNeedle = document.getElementById('compass-needle');
        this._onResize = () => this.resize();
        window.addEventListener('resize', this._onResize);
        this.stopDprWatcher = watchDevicePixelRatio(window, this._onResize);
        this.resize();
        this.renderScheduler.start();
        this.setStatus('Shell ready for Greenland terrain');
    }

    _installLights() {
        const sky = new HemisphereLight(0xc8ddff, 0x18212b, 1.8);
        sky.name = 'ambient-sky';
        const sun = new DirectionalLight(0xffffff, 2.2);
        sun.name = 'terrain-key-light';
        sun.position.set(-5000, 9000, -3500);
        this.scene.add(sky, sun);
    }

    _installGuide() {
        const guide = new GridHelper(40000, 40, 0x42617d, 0x253340);
        guide.name = 'empty-terrain-guide';
        guide.material.transparent = true;
        guide.material.opacity = 0.48;
        this.scenePorts.setGuide(guide);
    }

    _renderFrame({ requested }) {
        const controlsChanged = this.cameraController.update();
        // Fires only while the camera is actually moving; listeners use it for
        // camera-dependent work such as terrain LOD (see radar_planner.js).
        if (controlsChanged) this.dispatchEvent(new CustomEvent('camerachange'));
        const shouldRender = requested || controlsChanged || this.cameraController.interacting;
        if (shouldRender) {
            this._dispatchBeforeRender();
            this._updateNavigationHud();
            this.renderer.render(this.scene, this.camera);
        }
        return this.cameraController.interacting;
    }

    // Last chance to size camera-dependent overlays (see cursor_pin.js).
    // 'camerachange' is not enough: MapControls applies and consumes a wheel
    // zoom itself, so the next update() reports no change at all.
    _dispatchBeforeRender() {
        this.dispatchEvent(new CustomEvent('beforerender'));
    }

    _updateNavigationHud() {
        const state = navigationOverlayState({
            camera: this.camera,
            target: this.controls.target,
            viewportWidth: this.container.clientWidth,
            viewportHeight: this.container.clientHeight,
        });
        if (this.scaleBar) this.scaleBar.style.width = `${state.pixels}px`;
        if (this.scaleLabel) this.scaleLabel.textContent = state.label;
        if (this.compassNeedle) this.compassNeedle.style.transform = `rotate(${state.compassRotation}deg)`;
    }

    resize() {
        this.viewport = resizeRenderer(this.renderer, this.camera, {
            width: this.container.clientWidth || window.innerWidth,
            height: this.container.clientHeight || window.innerHeight,
            devicePixelRatio: cappedDevicePixelRatio(window.devicePixelRatio),
        });
        this.requestRender('resize');
        return this.viewport;
    }

    requestRender(reason = 'external') {
        this.renderScheduler.request(reason);
    }

    beginContinuousRender(key = 'external') {
        this.renderScheduler.hold(key);
    }

    endContinuousRender(key = 'external') {
        this.renderScheduler.release(key);
    }

    renderNow() {
        this.cameraController.update();
        this._dispatchBeforeRender();
        this._updateNavigationHud();
        this.renderer.render(this.scene, this.camera);
        return this.renderer.domElement;
    }

    setTerrain(object, options) {
        return this.scenePorts.setTerrain(object, options);
    }

    setTerrainPicker(picker) {
        this.pickController.setPicker(picker);
    }

    setOverlay(key, object, options) {
        return this.scenePorts.setOverlay(key, object, options);
    }

    removeOverlay(key, options) {
        return this.scenePorts.removeOverlay(key, options);
    }

    addAnnotation(object) {
        return this.scenePorts.addAnnotation(object);
    }

    removeAnnotation(object, options) {
        return this.scenePorts.removeAnnotation(object, options);
    }

    setCameraPose(pose, options) {
        this.cameraController.setPose(pose, options);
        // 'camerachange' only fires for gesture-driven motion the controller
        // detects in update(); readouts that mirror the camera need this too.
        this.dispatchEvent(new CustomEvent('camerapose'));
    }

    setCameraControlsEnabled(enabled) {
        this.cameraController.setEnabled(enabled);
        this.requestRender('controls-enabled');
    }

    mountControls(node) {
        if (!this.controlsSlot) return false;
        this.controlsSlot.replaceChildren(node);
        return true;
    }

    setStatus(message) {
        if (this.statusElement) this.statusElement.textContent = message;
    }

    showDataLoading(options) {
        return this.dataLoadingOverlay?.show(options);
    }

    updateDataLoading(patch) {
        return this.dataLoadingOverlay?.update(patch);
    }

    showDataLoadingError(options) {
        return this.dataLoadingOverlay?.error(options);
    }

    completeDataLoading(options) {
        return this.dataLoadingOverlay?.complete(options);
    }

    hideDataLoading(options) {
        return this.dataLoadingOverlay?.hide(options);
    }

    snapshotContext() {
        return Object.freeze({
            renderer: this.renderer,
            scene: this.scene,
            camera: this.camera,
            target: this.controls.target,
            canvas: this.renderer.domElement,
            renderNow: () => this.renderNow(),
        });
    }

    dispose() {
        this.renderScheduler.stop();
        this.stopDprWatcher?.();
        window.removeEventListener('resize', this._onResize);
        this.pickController.dispose();
        this.dataLoadingOverlay?.dispose();
        this.cameraController.dispose();
        this.renderer.dispose();
        this.renderer.domElement.remove();
    }
}
