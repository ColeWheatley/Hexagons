import {
    BufferAttribute,
    BufferGeometry,
    ConeGeometry,
    CylinderGeometry,
    Group,
    Line,
    LineBasicMaterial,
    Mesh,
    MeshBasicMaterial,
    RingGeometry,
    Vector3,
} from 'three';
import { CursorPin } from './cursor_pin.js';
import { COVERAGE_COLORS } from './palette.mjs';

const NEAR_COLOR = COVERAGE_COLORS.near.int;
const FAR_COLOR = COVERAGE_COLORS.far.int;
const SITE_COLOR = COVERAGE_COLORS.observer.int;

// 144 segments (145 points) closes a full circle; partial arcs use fewer
// via setDrawRange. Buffers are allocated once and mutated in place.
const ARC_FULL_SEGMENTS = 144;
const ARC_PARTIAL_SEGMENTS = 96;

function lineMaterial(color, opacity = 0.9) {
    return new LineBasicMaterial({ color, transparent: opacity < 1, opacity, depthTest: true });
}

function dynamicLineGeometry(maxPoints) {
    const geometry = new BufferGeometry();
    geometry.setAttribute('position', new BufferAttribute(new Float32Array(maxPoints * 3), 3));
    geometry.setDrawRange(0, 0);
    return geometry;
}

function dynamicLine(maxPoints, material) {
    const line = new Line(dynamicLineGeometry(maxPoints), material);
    // Positions mutate every pointer move; skip bounding-sphere culling.
    line.frustumCulled = false;
    return line;
}

function disposeGroup(group) {
    group.traverse(object => {
        object.geometry?.dispose?.();
        object.material?.dispose?.();
    });
    group.clear();
}

export class RadarSceneController {
    constructor(app, terrain) {
        this.app = app;
        this.terrain = terrain;
        this.mode = 'planning';
        this.site = null;
        this.requestedSite = null;
        this.settings = null;
        this.planningPose = null;
        this.planningFov = 48;
        this.pulseTimer = null;
        this.markerGroup = new Group();
        this.markerGroup.name = 'radar-site-markers';
        this.beamGroup = new Group();
        this.beamGroup.name = 'radar-geometry';
        // White reads as "requested, not committed" here, matching the
        // requested ring and link; the coverage teal/orange are already spread
        // across the terrain the pin has to stay legible against.
        this.hoverPin = new CursorPin({ name: 'cursor-pin-hover', color: 0xffffff });
        this.placedPin = new CursorPin({ name: 'cursor-pin-placed', color: SITE_COLOR, floating: false });
        this._buildMarkerObjects();
        this._buildBeamObjects();
        app.setOverlay('radar-marker', this.markerGroup);
        app.setOverlay('radar-beam', this.beamGroup);
        app.setOverlay('cursor-pin', this.hoverPin.group);
        app.setOverlay('placed-pin', this.placedPin.group);
        this.setPlanningOverview({ capture: true });
    }

    _buildMarkerObjects() {
        // Unit-height mast; scale.y carries the antenna height so the
        // geometry never has to be rebuilt.
        this.mast = new Mesh(
            new CylinderGeometry(5, 8, 1, 8),
            new MeshBasicMaterial({ color: SITE_COLOR }),
        );
        this.head = new Mesh(
            new ConeGeometry(18, 36, 4),
            new MeshBasicMaterial({ color: 0xffffff }),
        );
        this.head.rotation.x = Math.PI;
        this.siteRing = new Mesh(
            new RingGeometry(24, 34, 32),
            new MeshBasicMaterial({ color: SITE_COLOR, transparent: true, opacity: 0.95, side: 2 }),
        );
        this.siteRing.rotation.x = -Math.PI / 2;
        this.requestedRing = new Mesh(
            new RingGeometry(20, 29, 24),
            new MeshBasicMaterial({ color: 0xffffff, transparent: true, opacity: 0.72, side: 2 }),
        );
        this.requestedRing.rotation.x = -Math.PI / 2;
        this.requestedLink = dynamicLine(2, lineMaterial(0xffffff, 0.7));
        this.markerGroup.add(this.mast, this.head, this.siteRing, this.requestedRing, this.requestedLink);
        this.markerGroup.visible = false;
    }

    _buildBeamObjects() {
        const maxPoints = ARC_FULL_SEGMENTS + 1;
        this.beamArcs = [
            { line: dynamicLine(maxPoints, lineMaterial(0xffffff, 0.38)) },
            { line: dynamicLine(maxPoints, lineMaterial(NEAR_COLOR, 0.88)) },
            { line: dynamicLine(maxPoints, lineMaterial(FAR_COLOR, 0.95)) },
        ];
        // Two straight beam-edge lines share one material with the far ring.
        const edgeMaterial = lineMaterial(FAR_COLOR, 0.62);
        this.beamEdges = [dynamicLine(2, edgeMaterial), dynamicLine(2, edgeMaterial)];
        this.beamGroup.add(...this.beamArcs.map(arc => arc.line), ...this.beamEdges);
        this.beamGroup.visible = false;
    }

    setPlanningOverview({ capture = false } = {}) {
        const relief = (this.terrain.dataset.maximumElevation - this.terrain.dataset.minimumElevation)
            * this.terrain.verticalScale;
        const target = new Vector3(0, relief * 0.24, 0);
        const position = new Vector3(0, Math.max(31_000, relief + 27_000), 4_400);
        this.app.camera.fov = this.planningFov;
        this.app.camera.near = 10;
        this.app.camera.far = 110_000;
        this.app.camera.updateProjectionMatrix();
        this.app.controls.minPolarAngle = 0.035;
        this.app.controls.maxPolarAngle = Math.PI / 2 - 0.08;
        this.app.controls.minDistance = 800;
        this.app.controls.maxDistance = 90_000;
        this.app.setCameraControlsEnabled(true);
        this.app.setCameraPose({ position, target });
        if (capture) {
            this.app.cameraController.captureDefaultPose();
            this.planningPose = this.app.cameraController.getPose();
        }
        this.app.requestRender('planning-overview');
    }

    setSite(site, settings, { requestedSite = null } = {}) {
        this.site = site;
        this.requestedSite = requestedSite;
        this.settings = settings;
        this._updateMarkers();
        this._updateBeam();
        if (this.mode === 'radar') {
            this._applyRadarCamera();
            this.pulseRadarView();
        }
        this.app.requestRender('radar-site');
    }

    updateSettings(settings) {
        this.settings = settings;
        this._updateBeam();
        if (this.mode === 'radar') this._applyRadarCamera();
        this.app.requestRender('radar-settings');
    }

    setMode(mode) {
        if (!['planning', 'radar'].includes(mode) || this.mode === mode) return;
        if (mode === 'radar' && !this.site) return;
        if (mode === 'radar') {
            this.planningPose = this.app.cameraController.getPose();
            this.planningFov = this.app.camera.fov;
            this.mode = mode;
            this._applyRadarCamera();
            this.pulseRadarView();
        } else {
            this.mode = mode;
            this.app.camera.fov = this.planningFov;
            this.app.camera.near = 10;
            this.app.camera.far = 110_000;
            this.app.camera.updateProjectionMatrix();
            this.app.setCameraControlsEnabled(true);
            if (this.planningPose) this.app.setCameraPose(this.planningPose);
            else this.setPlanningOverview();
        }
        this.setHoverPoint(null);
        this.placedPin.group.visible = this.placedPin.hasPoint && mode === 'planning';
        this.app.requestRender(`camera:${mode}`);
    }

    setHoverPoint(point) {
        const target = this.mode === 'planning' ? point : null;
        if (!this.hoverPin.setPoint(target)) return;
        this.hoverPin.updateForCamera(this.app.camera);
        this.app.requestRender('cursor-hover');
    }

    setPlacedSite(site) {
        const point = site
            ? this.terrain.rasterToScene(site.column, site.row, site.elevation)
            : null;
        if (!this.placedPin.setPoint(point)) return;
        this.placedPin.updateForCamera(this.app.camera);
        this.app.requestRender('cursor-placed');
    }

    // Pins hold a constant on-screen size, so every frame rescales them
    // against the live camera. Runs from 'beforerender', inside the frame.
    refreshPins() {
        this.hoverPin.updateForCamera(this.app.camera);
        this.placedPin.updateForCamera(this.app.camera);
    }

    pulseRadarView() {
        const shell = this.app.container.closest('#app-shell');
        if (!shell) return;
        if (this.pulseTimer !== null) clearTimeout(this.pulseTimer);
        shell.classList.remove('radar-view-pulse');
        // Restart the short confirmation animation for repeated site changes.
        void shell.offsetWidth;
        shell.classList.add('radar-view-pulse');
        this.pulseTimer = setTimeout(() => {
            shell.classList.remove('radar-view-pulse');
            this.pulseTimer = null;
        }, 560);
    }

    _applyRadarCamera() {
        if (!this.site || !this.settings) return;
        const sceneGround = this.terrain.rasterToScene(
            this.site.column,
            this.site.row,
            this.site.elevation,
        );
        const antennaDisplayHeight = Math.max(
            1.2,
            this.settings.observerHeightMeters * this.terrain.verticalScale,
        );
        const position = sceneGround.clone().add(new Vector3(0, antennaDisplayHeight, 0));
        const bearing = this.settings.bearingDegrees * Math.PI / 180;
        const direction = new Vector3(Math.sin(bearing), -0.015, -Math.cos(bearing));
        const target = position.clone().add(direction.multiplyScalar(2_000));
        const horizontalFov = Math.min(125, Math.max(12, this.settings.beamWidthDegrees));
        const aspect = Math.max(0.4, this.app.camera.aspect);
        this.app.camera.fov = Math.min(
            105,
            2 * Math.atan(Math.tan(horizontalFov * Math.PI / 360) / aspect) * 180 / Math.PI,
        );
        this.app.camera.near = 0.35;
        this.app.camera.far = 60_000;
        this.app.camera.updateProjectionMatrix();
        this.app.setCameraControlsEnabled(false);
        this.app.setCameraPose({ position, target, up: new Vector3(0, 1, 0) });
    }

    _updateMarkers() {
        this.markerGroup.visible = Boolean(this.site);
        if (!this.site) return;
        const ground = this.terrain.rasterToScene(this.site.column, this.site.row, this.site.elevation);
        const visualHeight = Math.max(32, (this.settings?.observerHeightMeters || 2) * this.terrain.verticalScale * 5);
        this.mast.scale.y = visualHeight;
        this.mast.position.set(ground.x, ground.y + visualHeight / 2, ground.z);
        this.head.position.set(ground.x, ground.y + visualHeight + 18, ground.z);
        this.siteRing.position.set(ground.x, ground.y + 4, ground.z);

        const showRequested = Boolean(
            this.requestedSite
            && (this.requestedSite.column !== this.site.column || this.requestedSite.row !== this.site.row),
        );
        this.requestedRing.visible = showRequested;
        this.requestedLink.visible = showRequested;
        if (showRequested) {
            const requested = this.terrain.rasterToScene(
                this.requestedSite.column,
                this.requestedSite.row,
                this.requestedSite.elevation,
            );
            this.requestedRing.position.set(requested.x, requested.y + 4, requested.z);
            const link = this.requestedLink.geometry.attributes.position;
            link.setXYZ(0, requested.x, requested.y + 8, requested.z);
            link.setXYZ(1, ground.x, ground.y + 8, ground.z);
            link.needsUpdate = true;
            this.requestedLink.geometry.setDrawRange(0, 2);
        }
    }

    _terrainY(x, z, lift = 8) {
        const elevation = this.terrain.sampleElevationAtScene(x, z);
        const y = Number.isFinite(elevation)
            ? (elevation - this.terrain.dataset.minimumElevation) * this.terrain.verticalScale
            : 0;
        return y + lift;
    }

    _writeArc(line, center, rangeMeters, startDegrees, endDegrees, steps) {
        const positions = line.geometry.attributes.position;
        for (let index = 0; index <= steps; index++) {
            const angle = (startDegrees + (endDegrees - startDegrees) * index / steps) * Math.PI / 180;
            const x = center.x + Math.sin(angle) * rangeMeters;
            const z = center.z - Math.cos(angle) * rangeMeters;
            positions.setXYZ(index, x, this._terrainY(x, z), z);
        }
        positions.needsUpdate = true;
        line.geometry.setDrawRange(0, steps + 1);
    }

    _updateBeam() {
        this.beamGroup.visible = Boolean(this.site && this.settings);
        if (!this.beamGroup.visible) return;
        const center = this.terrain.rasterToScene(this.site.column, this.site.row, this.site.elevation);
        const [rangeA, rangeB, rangeC] = this.settings.rangeStopsMeters;
        const half = this.settings.beamWidthDegrees / 2;
        const fullCircle = this.settings.beamWidthDegrees >= 359.5;
        const start = fullCircle ? 0 : this.settings.bearingDegrees - half;
        const end = fullCircle ? 360 : this.settings.bearingDegrees + half;
        const steps = fullCircle ? ARC_FULL_SEGMENTS : ARC_PARTIAL_SEGMENTS;
        const ranges = [rangeA, rangeB, rangeC];
        for (let index = 0; index < this.beamArcs.length; index++) {
            const { line } = this.beamArcs[index];
            const range = ranges[index];
            line.visible = range > 0;
            if (line.visible) this._writeArc(line, center, range, start, end, steps);
        }
        for (let index = 0; index < this.beamEdges.length; index++) {
            const edge = this.beamEdges[index];
            edge.visible = !fullCircle;
            if (!edge.visible) continue;
            const bearing = (index === 0 ? start : end) * Math.PI / 180;
            const farX = center.x + Math.sin(bearing) * rangeC;
            const farZ = center.z - Math.cos(bearing) * rangeC;
            const positions = edge.geometry.attributes.position;
            positions.setXYZ(0, center.x, center.y + 10, center.z);
            positions.setXYZ(1, farX, this._terrainY(farX, farZ), farZ);
            positions.needsUpdate = true;
            edge.geometry.setDrawRange(0, 2);
        }
    }

    dispose() {
        if (this.pulseTimer !== null) clearTimeout(this.pulseTimer);
        disposeGroup(this.markerGroup);
        disposeGroup(this.beamGroup);
        this.hoverPin.dispose();
        this.placedPin.dispose();
        this.app.removeOverlay('radar-marker');
        this.app.removeOverlay('radar-beam');
        this.app.removeOverlay('cursor-pin');
        this.app.removeOverlay('placed-pin');
    }
}
