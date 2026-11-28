import {
    CanvasTexture,
    ClampToEdgeWrapping,
    LinearFilter,
    SRGBColorSpace,
} from 'three';
import { RadarAnalysisClient } from './analysis_client.js';
import { isTypingTarget } from './camera_controller.js';
import { formatCoordinate, inverseEpsg3413, inverseProjectorForEpsg, rasterCellToProjected } from './geo.js';
import { COVERAGE_ALPHA, COVERAGE_COLORS, SLOPE_BINS } from './palette.mjs';
import { DEFAULT_RADAR_SETTINGS, RadarControls } from './radar_controls.js';
import { exportProposalPng } from './radar_export.js';
import { RadarSceneController } from './radar_scene.js';
import { fillSensitivity, loadFlowDirections } from './sensitivity.mjs';
import { HexTerrainLayer, loadTerrainDataset, madToVerticalUncertainty } from './terrain_layer.js';

const DEFAULT_SITE = Object.freeze({
    id: 'dickson_fjord',
    label: 'Dickson Fjord',
    coordinate: '72.70001°N, 27.70002°W',
    root: './data/dickson_fjord',
    providers: ['Polar Geospatial Center ArcticDEM', 'Copernicus Sentinel-2'],
    estimatedPreviewBytes: 8_190_714,
});

const HINTEREISFERNER_SITE = Object.freeze({
    id: 'hintereisferner',
    label: 'Hintereisferner',
    coordinate: '46.79700°N, 10.76700°E',
    root: './data/hintereisferner',
    flowDirections: 'flow-direction.json',
    providers: ['Land Tirol ALS DGM', 'Copernicus GLO-30', 'Copernicus Sentinel-2'],
    estimatedPreviewBytes: 8_379_912,
    // mad_max.f32 is all zeros: no uncertainty estimate exists for this site.
    noUncertainty: true,
});

const BUNDLED_SITES = Object.freeze([DEFAULT_SITE, HINTEREISFERNER_SITE]);

function isCustomSite(site) {
    return site?.kind === 'custom' || (site?.root == null && Number.isFinite(site?.lat));
}

// Bundled and provider-built metadata both record their CRS (never hardcode
// EPSG:3413 — Hintereisferner is UTM 32N). Every supported CRS has a
// dependency-free inverse in geo.js.
function datasetGeographicConverter(metadata) {
    const code = metadata?.grid?.crs?.code
        ?? metadata?.authoritativeGrid?.crs?.code
        ?? metadata?.previewGrid?.crs?.code;
    const projector = inverseProjectorForEpsg(code ?? 3413);
    if (!projector) throw new RangeError(`unsupported dataset CRS: EPSG:${code}`);
    return projector;
}

function sourceSite(dataset, column, row) {
    const x = Math.max(0, Math.min(dataset.width - 1, Math.round(column)));
    const y = Math.max(0, Math.min(dataset.height - 1, Math.round(row)));
    const elevation = dataset.elevations[y * dataset.width + x];
    if (!Number.isFinite(elevation)) return null;
    const projected = rasterCellToProjected(dataset.preview, x, y);
    const toGeographic = dataset.toGeographic || inverseEpsg3413;
    return Object.freeze({
        column: x,
        row: y,
        elevation,
        projected,
        geographic: toGeographic(projected.x, projected.y),
    });
}

function contextTextureFromPixels(contextPixels) {
    const canvas = document.createElement('canvas');
    canvas.width = contextPixels?.width || 1;
    canvas.height = contextPixels?.height || 1;
    const context = canvas.getContext('2d');
    if (contextPixels) {
        context.putImageData(
            new ImageData(contextPixels.data, contextPixels.width, contextPixels.height),
            0,
            0,
        );
    } else {
        context.fillStyle = '#5a6068';
        context.fillRect(0, 0, 1, 1);
    }
    const texture = new CanvasTexture(canvas);
    texture.colorSpace = SRGBColorSpace;
    texture.minFilter = LinearFilter;
    texture.magFilter = LinearFilter;
    texture.wrapS = ClampToEdgeWrapping;
    texture.wrapT = ClampToEdgeWrapping;
    return texture;
}

// Shape a live buildSite() package like loadTerrainDataset()'s return value so
// every downstream consumer (terrain, analysis, export) is source-agnostic.
function datasetFromSitePackage(sitePackage) {
    const metadata = sitePackage.metadata;
    const grid = metadata.grid;
    const width = Number(grid.width);
    const height = Number(grid.height);
    const pixelSize = Number(grid.pixelSizeMeters?.x ?? grid.pixelSizeMeters);
    if (!(width > 1) || !(height > 1) || !(pixelSize > 0)) {
        throw new RangeError('provider site package has invalid grid dimensions');
    }
    const elevations = sitePackage.elevation;
    let minimum = Infinity;
    let maximum = -Infinity;
    for (let index = 0; index < elevations.length; index++) {
        const value = elevations[index];
        if (!Number.isFinite(value)) continue;
        minimum = Math.min(minimum, value);
        maximum = Math.max(maximum, value);
    }
    if (!Number.isFinite(minimum)) throw new RangeError('provider site contains no finite elevations');
    return {
        root: 'live-providers',
        metadata,
        preview: { grid },
        grid,
        width,
        height,
        pixelSize,
        elevations,
        verticalUncertainty: sitePackage.uncertainty
            ? madToVerticalUncertainty(sitePackage.uncertainty)
            : null,
        contextTexture: contextTextureFromPixels(sitePackage.contextPixels),
        minimumElevation: minimum,
        maximumElevation: maximum,
    };
}

export class RadarPlanner {
    constructor(app) {
        this.app = app;
        this.dataset = null;
        this.terrain = null;
        this.analysis = null;
        this.controls = null;
        this.radarScene = null;
        this.requestedSite = null;
        this.currentSite = null;
        this.currentAreas = null;
        this.currentResult = null;
        this.flowDirections = null;
        this.flowRequest = null;
        this.pendingCommittedSite = null;
        this.hoverTimer = null;
        this.destroyed = false;
        this.abortController = null;
        this._onTerrainHover = event => this._handleTerrainHover(event.detail.result);
        this._onTerrainPick = event => {
            if (this.radarScene?.mode !== 'planning') return;
            const site = sourceSite(this.dataset, event.detail.result.column, event.detail.result.row);
            if (!site) return;
            // The hover pin is already gone (the picker drops it on pointerdown);
            // the placed pin taking its spot is what reads as "the pin stuck".
            this.radarScene.setPlacedSite(site);
            this._selectRequestedSite(site, { immediate: true, committed: true });
        };
        this._onCameraChange = () => {
            if (this.terrain?.updateLod(this.app.camera)) this.app.requestRender('terrain-lod');
        };
        this._onBeforeRender = () => this.radarScene?.refreshPins();
        this._onKeyDown = event => this._handleRadarKeydown(event);
    }

    async start(site = DEFAULT_SITE) {
        this.siteDescriptor = site;
        this.abortController = new AbortController();
        try {
            this.dataset = isCustomSite(site)
                ? await this._loadCustomDataset(site)
                : await this._loadBundledDataset(site);
            if (this.destroyed) return this;
            this.dataset.toGeographic = datasetGeographicConverter(this.dataset.metadata);
            this.app.updateDataLoading({
                phaseLabel: 'Building terrain',
                detail: 'Generating the 3D planning surface in this browser.',
                progress: 0.9,
            });
            this.terrain = new HexTerrainLayer(this.dataset);
            this.terrain.setPalette({
                slopeBins: SLOPE_BINS.slice(1).map(bin => bin.minimumDegrees),
                // Color 0 pairs with the "plain imagery" bin and never renders.
                slopeColors: SLOPE_BINS.map(bin => bin.rgb || [0, 0, 0]),
                coverageNear: COVERAGE_COLORS.near.rgb,
                coverageFar: COVERAGE_COLORS.far.rgb,
                coverageObserver: COVERAGE_COLORS.observer.rgb,
                coverageAlpha: COVERAGE_ALPHA,
            });
            this.app.setTerrain(this.terrain.object);
            this.app.setTerrainPicker(({ ray }) => this.terrain.pickRay(ray));
            this.controls = new RadarControls(DEFAULT_RADAR_SETTINGS, {
                hasFlowDirections: Boolean(site.flowDirections),
            });
            this.app.mountControls(this.controls.root);
            this.radarScene = new RadarSceneController(this.app, this.terrain);
            this.analysis = new RadarAnalysisClient(this.dataset);
            this._installEvents();
            this.app.updateDataLoading({
                phaseLabel: 'Starting local visibility worker',
                detail: `${this.terrain.triangleCount.toLocaleString()} terrain triangles across `
                    + `${this.terrain.chunkCount} chunks are ready.`,
                progress: 0.96,
            });
            const center = sourceSite(
                this.dataset,
                Math.floor(this.dataset.width / 2),
                Math.floor(this.dataset.height / 2),
            );
            this._selectRequestedSite(center, { immediate: true });
            const uncertaintyNote = site.noUncertainty
                ? ' No uncertainty data exists for this site; certainty bands use a nominal floor.'
                : '';
            this.app.completeDataLoading({
                detail: (site.root
                    ? `The bundled ${site.label} site is ready; hover anywhere on the terrain to search.`
                    : `${site.label} is ready and cached on this device; hover the terrain to search.`)
                    + uncertaintyNote,
            });
            setTimeout(() => {
                if (!this.destroyed) this.app.hideDataLoading({ immediate: true });
            }, 350);
            this.app.setStatus('Hover to search · click terrain to set the radar site');
            return this;
        } catch (error) {
            if (this.destroyed) return this;
            if (error?.name === 'AbortError') {
                this.app.hideDataLoading({ immediate: true });
                this.app.setStatus('Site preparation cancelled');
                return this;
            }
            console.error('[RADAR3D] Planner startup failed', error);
            this.app.showDataLoadingError({
                siteLabel: site.label,
                coordinate: site.coordinate,
                providerNames: site.providers,
                detail: error?.message || String(error),
            });
            throw error;
        }
    }

    async _loadBundledDataset(site) {
        this.app.showDataLoading({
            warmStart: true,
            siteLabel: `${site.label} · bundled demo site`,
            coordinate: site.coordinate,
            providerNames: site.providers,
            phaseLabel: 'Opening bundled terrain',
            detail: 'Loading terrain data packaged with this application — nothing is downloaded.',
            bytesLabel: 'Bundled data',
            estimatedBytes: site.estimatedPreviewBytes,
            progress: 0.05,
        });
        this.app.updateDataLoading({
            phaseLabel: 'Reading elevation and imagery',
            detail: 'Decoding the 40 m preview tier and its uncertainty layer.',
            progress: 0.3,
        });
        const dataset = await loadTerrainDataset(site.root, { signal: this.abortController.signal });
        this.app.updateDataLoading({
            bytesLoaded: site.estimatedPreviewBytes,
            bytesTotal: site.estimatedPreviewBytes,
            progress: 0.7,
        });
        return dataset;
    }

    async _loadCustomDataset(site) {
        // Provider modules pull in geotiff/proj4 (bare npm imports): loaded
        // lazily so the bundled-site path keeps working without them in dev.
        const [{ buildSite }, { selectDemSource }, { siteCacheKey, listCachedSites }] = await Promise.all([
            import('./providers/site_builder.mjs'),
            import('./providers/dem_provider.mjs'),
            import('./providers/cache.mjs'),
        ]);
        const demSource = selectDemSource(site.lat);
        let warmStart = false;
        try {
            const key = siteCacheKey({ latitude: site.lat, longitude: site.lon });
            warmStart = (await listCachedSites()).some(entry => entry.key === key);
        } catch { /* cache probe failure just means a cold-start overlay */ }
        const providerNames = [demSource.providerName, 'Copernicus Sentinel-2 via Earth Search'];
        this.app.showDataLoading({
            warmStart,
            siteLabel: site.label,
            coordinate: site.coordinate,
            providerNames,
            phaseLabel: warmStart ? 'Opening cached terrain' : 'Contacting providers',
            detail: warmStart
                ? 'Restoring the processed site already cached on this device.'
                : 'Your browser downloads public elevation and imagery, then builds the terrain locally.',
            bytesLabel: warmStart ? 'Cached data' : 'Estimated download',
            progress: warmStart ? 0.4 : null,
            cancellable: true,
            demoAvailable: true,
        });
        const sitePackage = await buildSite({
            lat: site.lat,
            lon: site.lon,
            signal: this.abortController.signal,
            onProgress: update => this.app.updateDataLoading({
                phaseLabel: update.phaseLabel,
                detail: update.detail,
                // Terrain build + worker startup take the last ~10%.
                progress: update.progress == null ? null : update.progress * 0.88,
                bytesLoaded: update.bytesLoaded,
                bytesTotal: update.bytesTotal,
                estimatedBytes: update.estimatedBytes,
            }),
        });
        if (sitePackage.fromCache) {
            this.app.updateDataLoading({
                phaseLabel: 'Loading cached site',
                detail: 'The processed site was already cached on this device — no downloads needed.',
                bytesLabel: 'Cached data',
            });
        }
        return datasetFromSitePackage(sitePackage);
    }

    cancelLoad() {
        this.abortController?.abort();
    }

    _installEvents() {
        this.app.addEventListener('terrainhover', this._onTerrainHover);
        this.app.addEventListener('terrainpick', this._onTerrainPick);
        this.app.addEventListener('camerachange', this._onCameraChange);
        this.app.addEventListener('beforerender', this._onBeforeRender);
        window.addEventListener('keydown', this._onKeyDown);
        this.analysis.addEventListener('progress', event => {
            const phase = event.detail.phase === 'snap' ? 'Searching nearby sites…' : 'Tracing terrain horizon…';
            this.controls.setAnalysisProgress(event.detail.progress, phase);
        });
        this.analysis.addEventListener('result', event => this._applyAnalysisResult(event.detail));
        this.analysis.addEventListener('reclassified', event => {
            this.currentResult.coverageCodes = event.detail.coverageCodes;
            this._updateOverlay();
            this.currentAreas = event.detail.areasKm2;
            this.controls.setAreas(this.currentAreas);
            this.app.requestRender('coverage-reclassified');
        });
        this.analysis.addEventListener('error', event => {
            this.pendingCommittedSite = null;
            this.controls.setAnalysisProgress(null);
            this.app.setStatus(`Analysis failed: ${event.detail.message || event.detail.error}`);
        });
        this.controls.addEventListener('settingschange', event => {
            const settings = event.detail.settings;
            this.radarScene.updateSettings(settings);
            if (!this.requestedSite) return;
            if (event.detail.retrace) this._analyzeRequestedSite();
            else this.analysis.reclassify(settings);
        });
        this.controls.addEventListener('viewchange', event => {
            if (event.detail.view === 'radar' && !this.currentSite) {
                this.controls.setView('planning');
                return;
            }
            this.radarScene.setMode(event.detail.view);
            this.app.setStatus(event.detail.view === 'radar'
                ? 'First-person radar view · bearing and width remain live'
                : 'Hover to search · click terrain to set the radar site');
        });
        this.controls.addEventListener('surfacechange', event => {
            this.terrain.setSurfaceMode(event.detail.mode);
            this.app.setStatus(event.detail.mode === 'slope'
                ? 'Terrain gradient coloring · slope shown in degrees'
                : 'Satellite imagery coloring');
            this.app.requestRender(`surface:${event.detail.mode}`);
        });
        this.controls.addEventListener('overlaychange', () => this._changeOverlay());
        this.controls.addEventListener('export', () => this.exportPng());
    }

    // One raycast per frame already happened in pointer_picker.js; this only
    // decides what the hit means. The pin follows every hit, while the far more
    // expensive viewshed preview keeps its original gating.
    _handleTerrainHover(hit) {
        if (this.destroyed || !this.radarScene) return;
        this.radarScene.setHoverPoint(hit?.point || null);
        // Off the terrain there is nothing to preview: drop the pending pass
        // rather than analysing a site the cursor has already left.
        if (!hit) this._cancelHoverTimer();
        if (!hit
            || this.radarScene.mode !== 'planning'
            || this.pendingCommittedSite !== null
            || this.app.cameraController.interacting) return;
        const site = sourceSite(this.dataset, hit.column, hit.row);
        if (!site || (site.column === this.requestedSite?.column && site.row === this.requestedSite?.row)) return;
        this._selectRequestedSite(site);
    }

    _selectRequestedSite(site, { immediate = false, committed = false } = {}) {
        if (!site) return;
        this.requestedSite = site;
        if (committed) this.pendingCommittedSite = `${site.column}:${site.row}`;
        this.controls.setSite(site);
        this.radarScene.setSite(site, this.controls.settings());
        this.app.setStatus(committed
            ? `Setting radar site to ${formatCoordinate(site.geographic, 5)}…`
            : `Previewing ${formatCoordinate(site.geographic, 5)}…`);
        this._cancelHoverTimer();
        this.hoverTimer = setTimeout(() => this._analyzeRequestedSite(), immediate ? 0 : 190);
    }

    _cancelHoverTimer() {
        if (this.hoverTimer !== null) clearTimeout(this.hoverTimer);
        this.hoverTimer = null;
    }

    _analyzeRequestedSite() {
        this._cancelHoverTimer();
        if (!this.requestedSite || !this.analysis) return;
        const settings = this.controls.settings();
        const snap = this.controls.snapSettings();
        this.controls.setAnalysisProgress(0, snap.enabled ? 'Searching nearby sites…' : 'Tracing terrain horizon…');
        this.analysis.analyze(
            { column: this.requestedSite.column, row: this.requestedSite.row },
            settings,
            snap,
        );
    }

    _applyAnalysisResult(result) {
        const selected = sourceSite(this.dataset, result.observer.column, result.observer.row);
        const requested = result.requestedObserver
            ? sourceSite(this.dataset, result.requestedObserver.column, result.requestedObserver.row)
            : this.requestedSite;
        const requestedKey = requested ? `${requested.column}:${requested.row}` : null;
        const committed = requestedKey !== null && requestedKey === this.pendingCommittedSite;
        if (committed) this.pendingCommittedSite = null;
        this.currentSite = selected;
        this.currentAreas = result.areasKm2;
        this.currentResult = result;
        this._updateOverlay();
        const snap = result.snap ? { ...result.snap, snapped: result.snapped } : null;
        this.controls.setSite(selected, { requestedSite: requested, snap });
        this.controls.setAreas(result.areasKm2);
        this.controls.setAnalysisProgress(null);
        this.radarScene.setSite(selected, this.controls.settings(), { requestedSite: requested });
        // A committed pass may land on a different cell than the click (site
        // snapping); move the placed pin onto the site that actually won.
        if (committed) this.radarScene.setPlacedSite(selected);
        const centerDistance = Math.hypot(
            selected.column - (this.dataset.width - 1) / 2,
            selected.row - (this.dataset.height - 1) / 2,
        ) * this.dataset.pixelSize;
        const recenterThreshold = Number(
            this.dataset.metadata?.providerContract?.recenterThresholdMeters,
        ) || 4_000;
        if (committed) {
            this.app.setStatus(`Radar site set · ${formatCoordinate(selected.geographic, 5)}`);
        } else if (centerDistance > recenterThreshold) {
            this.app.setStatus('Coverage may clip near this boundary · recenter the 40 km domain');
        } else if (result.snapped) {
            this.app.setStatus(`Snap suggestion ready · ${Math.round(result.snap.snapDistanceMeters)} m from hover site`);
        } else {
            this.app.setStatus('Local certainty viewshed ready');
        }
        this.app.requestRender('analysis-result');
    }

    _updateOverlay() {
        const mode = this.controls.overlay.value;
        if (mode === 'coverage') {
            if (this.currentResult) this.terrain.setCoverage(this.currentResult.coverageCodes);
            else this.terrain.updateOverlay(mode, target => target.fill(0));
            this.controls.setOverlayNote();
            return;
        }
        const count = this.terrain.updateOverlay(mode, target => {
            return fillSensitivity(target, this.dataset, this.currentResult, mode, this.flowDirections);
        });
        const pendingFlow = mode === 'flow' && !this.flowDirections;
        this.controls.setOverlayNote(pendingFlow ? 'Loading flow directions…'
            : this.currentResult && count === 0
                ? 'No data in the current beam and range. Adjust the radar site or bearing.' : '');
    }

    async _changeOverlay() {
        this._updateOverlay();
        this.app.requestRender('radar-overlay');
        if (this.controls.overlay.value !== 'flow' || this.flowDirections || this.flowRequest) return;
        this.flowRequest = loadFlowDirections(
            this.dataset, this.siteDescriptor.flowDirections, this.abortController.signal,
        );
        try {
            this.flowDirections = await this.flowRequest;
            if (this.destroyed) return;
            this._updateOverlay();
        } catch {
            if (this.destroyed || this.controls.overlay.value !== 'flow') return;
            this.controls.overlay.value = 'coverage';
            this._updateOverlay();
            this.controls.setOverlayNote('Flow directions could not be loaded. Select along-flow sensitivity to retry.');
        } finally {
            this.flowRequest = null;
            if (!this.destroyed) this.app.requestRender('radar-overlay');
        }
    }

    async exportPng() {
        try {
            await exportProposalPng({
                app: this.app,
                site: this.currentSite,
                settings: this.controls.settings(),
                areas: this.currentAreas,
                dataset: this.dataset,
                view: this.radarScene.mode,
                overlay: this.controls.overlay.value,
            });
            this.app.setStatus('Proposal PNG exported');
        } catch (error) {
            this.app.setStatus(error?.message || String(error));
        }
    }

    // Mirrors camera_controller.js's key-handling conventions (event.key,
    // typing-target guard, modifier guard) so the two schemes read as one
    // consistent app rather than forked logic. Bearing/height changes are
    // applied by mutating the slider input and re-dispatching its native
    // 'input' event, so they flow through the exact same settingschange
    // path a mouse drag would — no separate reclassify trigger to keep in sync.
    _handleRadarKeydown(event) {
        if (!this.controls || event.defaultPrevented || isTypingTarget(event.target)) return;
        if (event.metaKey || event.ctrlKey || event.altKey) return;
        const key = event.key.toLowerCase();
        const bearingInput = this.controls.inputs.bearing;
        const heightInput = this.controls.inputs['antenna-height'];
        if (key === 'q' || key === 'e') {
            const step = event.shiftKey ? 15 : 2;
            const delta = key === 'q' ? -step : step;
            const wrapped = ((Number(bearingInput.value) + delta) % 360 + 360) % 360;
            event.preventDefault();
            bearingInput.value = String(wrapped);
            bearingInput.dispatchEvent(new Event('input', { bubbles: true }));
            return;
        }
        if (key === '[' || key === ']') {
            const delta = key === '[' ? -0.5 : 0.5;
            const clamped = Math.max(0, Math.min(30, Math.round((Number(heightInput.value) + delta) * 2) / 2));
            event.preventDefault();
            heightInput.value = String(clamped);
            heightInput.dispatchEvent(new Event('input', { bubbles: true }));
        }
    }

    dispose() {
        this.destroyed = true;
        this._cancelHoverTimer();
        this.abortController?.abort();
        this.app.removeEventListener('terrainhover', this._onTerrainHover);
        this.app.removeEventListener('terrainpick', this._onTerrainPick);
        this.app.removeEventListener('camerachange', this._onCameraChange);
        this.app.removeEventListener('beforerender', this._onBeforeRender);
        window.removeEventListener('keydown', this._onKeyDown);
        this.analysis?.dispose();
        this.radarScene?.dispose();
        if (this.terrain) {
            this.app.setTerrainPicker(null);
            this.app.setTerrain(null);
            this.terrain.dispose();
        }
        this.controls?.root.remove();
    }
}

export { BUNDLED_SITES, DEFAULT_SITE };
