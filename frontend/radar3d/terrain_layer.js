import {
    BufferAttribute,
    BufferGeometry,
    ClampToEdgeWrapping,
    Color,
    DataTexture,
    DoubleSide,
    Group,
    LinearFilter,
    Mesh,
    NearestFilter,
    RedFormat,
    ShaderMaterial,
    SRGBColorSpace,
    TextureLoader,
    UnsignedByteType,
    Vector3,
} from 'three';
import { clamp, inverseEpsg3413, rasterCellToProjected } from './geo.js';

const DEFAULT_DATA_ROOT = './data/dickson_fjord';
const SLOPE_BIN_COUNT = 5;
const SLOPE_COLOR_COUNT = 6;

const DEFAULT_PALETTE = Object.freeze({
    slopeBins: Object.freeze([30, 35, 40, 45, 55]),
    slopeColors: Object.freeze([
        Object.freeze([0.455, 0.725, 1.000]),
        Object.freeze([0.204, 0.827, 0.600]),
        Object.freeze([0.980, 0.800, 0.082]),
        Object.freeze([0.984, 0.573, 0.235]),
        Object.freeze([0.973, 0.443, 0.443]),
        Object.freeze([0.753, 0.435, 0.949]),
    ]),
    coverageNear: Object.freeze([0.145, 0.875, 0.755]),
    coverageFar: Object.freeze([1.0, 0.690, 0.285]),
    coverageObserver: Object.freeze([1.0, 0.310, 0.560]),
    coverageAlpha: 0.78,
});

export function computeSlopeDegrees(elevations, width, height, pixelSizeMeters) {
    if (!(elevations instanceof Float32Array || elevations instanceof Float64Array)) {
        throw new TypeError('elevations must be a floating-point array');
    }
    if (elevations.length !== width * height) {
        throw new RangeError('elevation dimensions do not match the raster');
    }
    if (!(pixelSizeMeters > 0) || !Number.isFinite(pixelSizeMeters)) {
        throw new RangeError('pixel size must be finite and positive');
    }
    const slopes = new Uint8Array(elevations.length);
    const sample = (column, row, fallback) => {
        const value = elevations[row * width + column];
        return Number.isFinite(value) ? value : fallback;
    };
    for (let row = 0; row < height; row++) {
        for (let column = 0; column < width; column++) {
            const index = row * width + column;
            const center = elevations[index];
            if (!Number.isFinite(center)) continue;
            const leftColumn = Math.max(0, column - 1);
            const rightColumn = Math.min(width - 1, column + 1);
            const topRow = Math.max(0, row - 1);
            const bottomRow = Math.min(height - 1, row + 1);
            const dxSpan = Math.max(1, rightColumn - leftColumn) * pixelSizeMeters;
            const dySpan = Math.max(1, bottomRow - topRow) * pixelSizeMeters;
            const dzdx = (sample(rightColumn, row, center) - sample(leftColumn, row, center)) / dxSpan;
            const dzdy = (sample(column, bottomRow, center) - sample(column, topRow, center)) / dySpan;
            const degrees = Math.atan(Math.hypot(dzdx, dzdy)) * 180 / Math.PI;
            slopes[index] = Math.round(clamp(degrees, 0, 90) / 90 * 255);
        }
    }
    return slopes;
}

// 1.4826 × MAD approximates one local robust standard deviation. Missing QA
// cells retain a conservative four-metre local bound. Shared by the bundled
// loader and the live provider path in radar_planner.js.
export function madToVerticalUncertainty(mad) {
    const uncertainty = new Float32Array(mad.length);
    for (let index = 0; index < mad.length; index++) {
        uncertainty[index] = Number.isFinite(mad[index])
            ? Math.min(30, Math.max(0.25, mad[index] * 1.4826))
            : 4;
    }
    return uncertainty;
}

function resolvePreview(metadata) {
    if (metadata.assets?.preview && metadata.previewGrid) {
        const affine = metadata.previewGrid.affine || metadata.authoritativeGrid?.affine;
        return {
            grid: {
                ...metadata.previewGrid,
                gdalGeoTransform: affine
                    ? [affine.c, affine.a, affine.b || 0, affine.f, affine.d || 0, affine.e]
                    : undefined,
            },
            elevation: metadata.assets.preview.elevation,
            contextImage: metadata.assets.preview.context,
            uncertainty: metadata.assets.preview.mad,
        };
    }
    return metadata.preview
        || metadata.tiers?.preview
        || metadata.analysisTiers?.preview
        || metadata;
}

function resolveFile(root, entry, fallback) {
    const file = typeof entry === 'string' ? entry : entry?.file;
    return `${root}/${file || fallback}`;
}

function dimensions(metadata) {
    const preview = resolvePreview(metadata);
    const grid = preview.grid || metadata.grid;
    const width = Number(grid?.width);
    const height = Number(grid?.height);
    const pixelSize = Number(
        grid?.pixelSizeMeters?.x
        ?? grid?.pixelSizeMeters
        ?? grid?.pixel_size_m
        ?? metadata.grid?.pixelSizeMeters?.x,
    );
    if (!(width > 1) || !(height > 1) || !(pixelSize > 0)) {
        throw new RangeError('invalid preview grid dimensions');
    }
    return { preview, grid, width, height, pixelSize };
}

export async function loadTerrainDataset(root = DEFAULT_DATA_ROOT, { signal } = {}) {
    const response = await fetch(`${root}/metadata.json`, { signal });
    if (!response.ok) throw new Error(`terrain metadata failed: HTTP ${response.status}`);
    const metadata = await response.json();
    const { preview, grid, width, height, pixelSize } = dimensions(metadata);
    const elevationEntry = preview.elevation || metadata.elevation;
    const imageryEntry = preview.contextImage || preview.imagery || metadata.contextImage;
    const uncertaintyEntry = preview.uncertainty || preview.mad || metadata.uncertainty;
    const [elevationResponse, uncertaintyResponse] = await Promise.all([
        fetch(resolveFile(root, elevationEntry, 'elevation.f32'), { signal }),
        uncertaintyEntry
            ? fetch(resolveFile(root, uncertaintyEntry, 'mad_max.f32'), { signal })
            : Promise.resolve(null),
    ]);
    if (!elevationResponse.ok) throw new Error(`terrain elevation failed: HTTP ${elevationResponse.status}`);
    if (uncertaintyResponse && !uncertaintyResponse.ok) {
        throw new Error(`terrain uncertainty failed: HTTP ${uncertaintyResponse.status}`);
    }
    const elevationBuffer = await elevationResponse.arrayBuffer();
    if (elevationBuffer.byteLength !== width * height * 4) {
        throw new RangeError(`terrain elevation length ${elevationBuffer.byteLength} does not match ${width}×${height}`);
    }
    const elevations = new Float32Array(elevationBuffer);
    let verticalUncertainty = null;
    if (uncertaintyResponse) {
        const uncertaintyBuffer = await uncertaintyResponse.arrayBuffer();
        if (uncertaintyBuffer.byteLength !== width * height * 4) {
            throw new RangeError('terrain uncertainty dimensions do not match preview grid');
        }
        verticalUncertainty = madToVerticalUncertainty(new Float32Array(uncertaintyBuffer));
    }
    const contextTexture = await new TextureLoader().loadAsync(
        resolveFile(root, imageryEntry, 'context.webp'),
    );
    contextTexture.colorSpace = SRGBColorSpace;
    contextTexture.minFilter = LinearFilter;
    contextTexture.magFilter = LinearFilter;
    contextTexture.wrapS = ClampToEdgeWrapping;
    contextTexture.wrapT = ClampToEdgeWrapping;
    const finite = [];
    let minimum = Infinity;
    let maximum = -Infinity;
    for (let index = 0; index < elevations.length; index++) {
        const value = elevations[index];
        if (!Number.isFinite(value)) continue;
        minimum = Math.min(minimum, value);
        maximum = Math.max(maximum, value);
        if (finite.length < 32) finite.push(value);
    }
    if (!Number.isFinite(minimum)) throw new RangeError('terrain contains no finite elevations');
    return {
        root,
        metadata,
        preview,
        grid,
        width,
        height,
        pixelSize,
        elevations,
        verticalUncertainty,
        contextTexture,
        minimumElevation: minimum,
        maximumElevation: maximum,
    };
}

function createDataMaskTexture(data, width, height) {
    const texture = new DataTexture(data, width, height, RedFormat, UnsignedByteType);
    texture.minFilter = NearestFilter;
    texture.magFilter = NearestFilter;
    texture.wrapS = ClampToEdgeWrapping;
    texture.wrapT = ClampToEdgeWrapping;
    texture.flipY = false;
    texture.needsUpdate = true;
    return texture;
}

function applyColor(target, value) {
    if (value == null) return;
    if (Array.isArray(value)) {
        target.setRGB(Number(value[0]) || 0, Number(value[1]) || 0, Number(value[2]) || 0);
    } else if (typeof value === 'object' && 'r' in value) {
        target.setRGB(Number(value.r) || 0, Number(value.g) || 0, Number(value.b) || 0);
    } else {
        // hex number (0xrrggbb) or CSS color string.
        target.set(value);
    }
}

function terrainMaterial({ contextTexture, coverageTexture, slopeTexture, extent }) {
    return new ShaderMaterial({
        side: DoubleSide,
        uniforms: {
            uContext: { value: contextTexture },
            uCoverage: { value: coverageTexture },
            uSlope: { value: slopeTexture },
            uExtentMin: { value: { x: -extent.width / 2, y: -extent.height / 2 } },
            uExtentSize: { value: { x: extent.width, y: extent.height } },
            uCoverageOpacity: { value: DEFAULT_PALETTE.coverageAlpha },
            uSensitivity: { value: false },
            uSurfaceMode: { value: 0 },
            uSlopeBins: { value: Float32Array.from(DEFAULT_PALETTE.slopeBins) },
            uSlopeColors: {
                value: DEFAULT_PALETTE.slopeColors.map(rgb => new Color(rgb[0], rgb[1], rgb[2])),
            },
            uCoverageNear: { value: new Color(...DEFAULT_PALETTE.coverageNear) },
            uCoverageFar: { value: new Color(...DEFAULT_PALETTE.coverageFar) },
            uCoverageObserver: { value: new Color(...DEFAULT_PALETTE.coverageObserver) },
        },
        vertexShader: `
            precision highp float;
            uniform vec2 uExtentMin;
            uniform vec2 uExtentSize;
            varying vec2 vMapUv;
            varying vec3 vNormal;
            void main() {
                vMapUv = (position.xz - uExtentMin) / uExtentSize;
                vNormal = normal;
                gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
            }
        `,
        fragmentShader: `
            precision highp float;
            uniform sampler2D uContext;
            uniform sampler2D uCoverage;
            uniform sampler2D uSlope;
            uniform float uCoverageOpacity;
            uniform bool uSensitivity;
            uniform float uSurfaceMode;
            uniform float uSlopeBins[${SLOPE_BIN_COUNT}];
            uniform vec3 uSlopeColors[${SLOPE_COLOR_COUNT}];
            uniform vec3 uCoverageNear;
            uniform vec3 uCoverageFar;
            uniform vec3 uCoverageObserver;
            varying vec2 vMapUv;
            varying vec3 vNormal;

            vec3 overlayColor(float code) {
                if (code < 3.5) return uCoverageNear;
                if (code < 6.5) return uCoverageFar;
                return uCoverageObserver;
            }

            // Hard slope bins matching palette.mjs / terrain_gradient.mjs:
            // no cross-bin mixing. Color index i covers bins[i-1]..bins[i];
            // slopes below bins[0] keep the plain imagery (handled in main).
            vec3 slopeColor(float degrees) {
                vec3 color = uSlopeColors[${SLOPE_COLOR_COUNT - 1}];
                for (int i = ${SLOPE_BIN_COUNT} - 1; i >= 0; i--) {
                    if (degrees < uSlopeBins[i]) color = uSlopeColors[i];
                }
                return color;
            }

            void main() {
                if (vMapUv.x < 0.0 || vMapUv.x > 1.0 || vMapUv.y < 0.0 || vMapUv.y > 1.0) discard;
                vec3 base = texture2D(uContext, vec2(vMapUv.x, 1.0 - vMapUv.y)).rgb;
                float light = 0.62 + 0.38 * max(0.0, dot(normalize(vNormal), normalize(vec3(-0.35, 0.86, -0.4))));
                if (uSurfaceMode > 0.5) {
                    float slopeDegrees = texture2D(uSlope, vMapUv).r * 90.0;
                    // Below the first bin edge the surface keeps plain imagery.
                    if (slopeDegrees >= uSlopeBins[0]) base = slopeColor(slopeDegrees);
                }
                base *= light;
                float code = floor(texture2D(uCoverage, vMapUv).r * 255.0 + 0.5);
                if (uSensitivity && code > 0.5) {
                    vec3 low = vec3(0.192, 0.337, 0.722);
                    vec3 high = vec3(1.0, 0.871, 0.439);
                    base = mix(low, high, (code - 1.0) / 254.0);
                } else if (code > 0.5) {
                    float certaintyIndex = mod(code - 1.0, 3.0);
                    float alpha = certaintyIndex < 0.5
                        ? uCoverageOpacity
                        : (certaintyIndex < 1.5 ? uCoverageOpacity * 0.67 : uCoverageOpacity * 0.38);
                    float hatch = step(0.54, fract((gl_FragCoord.x + gl_FragCoord.y) * 0.12));
                    if (certaintyIndex > 1.5) alpha *= mix(0.36, 1.0, hatch);
                    base = mix(base, overlayColor(code), alpha);
                }
                gl_FragColor = vec4(base, 1.0);
            }
        `,
    });
}

function sampledAxis(vertexCount, step) {
    const axis = [];
    for (let index = 0; index < vertexCount - 1; index += step) axis.push(index);
    axis.push(vertexCount - 1);
    return axis;
}

function buildGridIndices(vertsX, vertsZ, step) {
    const xs = sampledAxis(vertsX, step);
    const zs = sampledAxis(vertsZ, step);
    const ArrayType = vertsX * vertsZ > 65535 ? Uint32Array : Uint16Array;
    const indices = new ArrayType((xs.length - 1) * (zs.length - 1) * 6);
    let cursor = 0;
    for (let zi = 0; zi < zs.length - 1; zi++) {
        for (let xi = 0; xi < xs.length - 1; xi++) {
            const a = zs[zi] * vertsX + xs[xi];
            const b = zs[zi] * vertsX + xs[xi + 1];
            const c = zs[zi + 1] * vertsX + xs[xi];
            const d = zs[zi + 1] * vertsX + xs[xi + 1];
            indices[cursor++] = a;
            indices[cursor++] = c;
            indices[cursor++] = b;
            indices[cursor++] = b;
            indices[cursor++] = c;
            indices[cursor++] = d;
        }
    }
    return new BufferAttribute(indices, 1);
}

// Class name retained for API compatibility: the layer now renders an indexed
// triangle-grid heightmap at full DEM resolution instead of hex prisms.
export class HexTerrainLayer {
    constructor(dataset, {
        hexRadiusMeters = 90,
        verticalScale = 1.7,
        skirtDepthMeters = 110,
        chunkCells = 125,
        lodDistanceMeters = null,
        lodStep = 4,
    } = {}) {
        this.dataset = dataset;
        // Retained for API compatibility; unused by the triangle-grid terrain.
        this.hexRadiusMeters = Number(hexRadiusMeters);
        this.skirtDepthMeters = Number(skirtDepthMeters);
        this.verticalScale = Number(verticalScale);
        this.extent = {
            width: dataset.width * dataset.pixelSize,
            height: dataset.height * dataset.pixelSize,
        };
        this.lodDistanceMeters = Number(lodDistanceMeters)
            || Math.max(this.extent.width, this.extent.height) * 0.75;
        // Coverage texture is allocated ONCE at the source grid size and only
        // ever updated in place — see setCoverage.
        this.coverageTexture = createDataMaskTexture(
            new Uint8Array(dataset.width * dataset.height),
            dataset.width,
            dataset.height,
        );
        this.slopeTexture = createDataMaskTexture(
            computeSlopeDegrees(dataset.elevations, dataset.width, dataset.height, dataset.pixelSize),
            dataset.width,
            dataset.height,
        );
        this.material = terrainMaterial({
            contextTexture: dataset.contextTexture,
            coverageTexture: this.coverageTexture,
            slopeTexture: this.slopeTexture,
            extent: this.extent,
        });
        this.object = new Group();
        this.object.name = 'greenland-hex-terrain';
        this.chunks = [];
        this.instanceCount = 0;
        this.buildChunks(Math.max(8, Math.floor(chunkCells)), Math.max(2, Math.floor(lodStep)));
        this.chunkCount = this.chunks.length;
        this.triangleCount = this.instanceCount;
    }

    buildChunks(chunkCells, lodStep) {
        const { width, height, pixelSize, elevations, minimumElevation } = this.dataset;
        const halfWidth = this.extent.width / 2;
        const halfHeight = this.extent.height / 2;
        const verticalScale = this.verticalScale;
        const heightAt = (column, row) => {
            const value = elevations[row * width + column];
            // TODO: void DEM cells are clamped to the floor instead of masked out.
            return Number.isFinite(value) ? value : minimumElevation;
        };
        const chunksX = Math.ceil((width - 1) / chunkCells);
        const chunksZ = Math.ceil((height - 1) / chunkCells);
        for (let chunkZ = 0; chunkZ < chunksZ; chunkZ++) {
            const row0 = chunkZ * chunkCells;
            const row1 = Math.min(height - 1, row0 + chunkCells);
            for (let chunkX = 0; chunkX < chunksX; chunkX++) {
                const column0 = chunkX * chunkCells;
                const column1 = Math.min(width - 1, column0 + chunkCells);
                const vertsX = column1 - column0 + 1;
                const vertsZ = row1 - row0 + 1;
                const positions = new Float32Array(vertsX * vertsZ * 3);
                const normals = new Float32Array(vertsX * vertsZ * 3);
                let cursor = 0;
                for (let row = row0; row <= row1; row++) {
                    for (let column = column0; column <= column1; column++) {
                        positions[cursor] = (column + 0.5) * pixelSize - halfWidth;
                        positions[cursor + 1] = (heightAt(column, row) - minimumElevation) * verticalScale;
                        positions[cursor + 2] = (row + 0.5) * pixelSize - halfHeight;
                        const leftColumn = Math.max(0, column - 1);
                        const rightColumn = Math.min(width - 1, column + 1);
                        const topRow = Math.max(0, row - 1);
                        const bottomRow = Math.min(height - 1, row + 1);
                        const dydx = (heightAt(rightColumn, row) - heightAt(leftColumn, row)) * verticalScale
                            / ((rightColumn - leftColumn || 1) * pixelSize);
                        const dydz = (heightAt(column, bottomRow) - heightAt(column, topRow)) * verticalScale
                            / ((bottomRow - topRow || 1) * pixelSize);
                        const inverseLength = 1 / Math.hypot(dydx, 1, dydz);
                        normals[cursor] = -dydx * inverseLength;
                        normals[cursor + 1] = inverseLength;
                        normals[cursor + 2] = -dydz * inverseLength;
                        cursor += 3;
                    }
                }
                const geometry = new BufferGeometry();
                geometry.setAttribute('position', new BufferAttribute(positions, 3));
                geometry.setAttribute('normal', new BufferAttribute(normals, 3));
                const fullIndex = buildGridIndices(vertsX, vertsZ, 1);
                const coarseIndex = buildGridIndices(vertsX, vertsZ, lodStep);
                geometry.setIndex(fullIndex);
                geometry.computeBoundingSphere();
                const mesh = new Mesh(geometry, this.material);
                mesh.name = `terrain-chunk-${chunkX}-${chunkZ}`;
                mesh.frustumCulled = true;
                mesh.matrixAutoUpdate = false;
                this.object.add(mesh);
                this.chunks.push({
                    mesh,
                    geometry,
                    fullIndex,
                    coarseIndex,
                    center: geometry.boundingSphere.center.clone(),
                    level: 0,
                });
                this.instanceCount += fullIndex.count / 3;
            }
        }
    }

    // Optional distance-based LOD: call once per camera move with the camera
    // (or its world position). Chunks beyond lodDistanceMeters drop to an
    // index-skip mesh. Returns true when any chunk changed, so callers can
    // request a render. Never calling this leaves every chunk at full detail.
    // TODO: adjacent chunks at different LOD levels can show T-junction cracks.
    updateLod(cameraOrPosition) {
        const position = cameraOrPosition?.isVector3
            ? cameraOrPosition
            : cameraOrPosition?.position;
        if (!position) return false;
        let changed = false;
        for (const chunk of this.chunks) {
            const level = position.distanceTo(chunk.center) > this.lodDistanceMeters ? 1 : 0;
            if (level === chunk.level) continue;
            chunk.level = level;
            chunk.geometry.setIndex(level ? chunk.coarseIndex : chunk.fullIndex);
            changed = true;
        }
        return changed;
    }

    setPalette({
        slopeBins,
        slopeColors,
        coverageNear,
        coverageFar,
        coverageObserver,
        coverageAlpha,
    } = {}) {
        const uniforms = this.material.uniforms;
        if (Array.isArray(slopeBins) && slopeBins.length) {
            // TODO: bins are trusted to be ascending; shorter lists repeat the last edge.
            const bins = uniforms.uSlopeBins.value;
            for (let index = 0; index < SLOPE_BIN_COUNT; index++) {
                bins[index] = Number(slopeBins[Math.min(index, slopeBins.length - 1)]);
            }
        }
        if (Array.isArray(slopeColors) && slopeColors.length) {
            const colors = uniforms.uSlopeColors.value;
            for (let index = 0; index < SLOPE_COLOR_COUNT; index++) {
                applyColor(colors[index], slopeColors[Math.min(index, slopeColors.length - 1)]);
            }
        }
        applyColor(uniforms.uCoverageNear.value, coverageNear);
        applyColor(uniforms.uCoverageFar.value, coverageFar);
        applyColor(uniforms.uCoverageObserver.value, coverageObserver);
        if (coverageAlpha != null && Number.isFinite(Number(coverageAlpha))) {
            uniforms.uCoverageOpacity.value = clamp(Number(coverageAlpha), 0, 1);
        }
    }

    rasterToScene(column, row, elevation = null) {
        const col = Number(column);
        const line = Number(row);
        const sourceElevation = Number.isFinite(elevation)
            ? elevation
            : this.sampleElevation(col, line);
        return new Vector3(
            (col + 0.5) * this.dataset.pixelSize - this.extent.width / 2,
            (sourceElevation - this.dataset.minimumElevation) * this.verticalScale,
            (line + 0.5) * this.dataset.pixelSize - this.extent.height / 2,
        );
    }

    sceneToRaster(x, z) {
        return {
            column: x / this.dataset.pixelSize + this.dataset.width / 2 - 0.5,
            row: z / this.dataset.pixelSize + this.dataset.height / 2 - 0.5,
        };
    }

    sampleElevation(column, row) {
        const maxColumn = this.dataset.width - 1;
        const maxRow = this.dataset.height - 1;
        if (column < 0 || row < 0 || column > maxColumn || row > maxRow) return NaN;
        const x0 = Math.floor(column);
        const y0 = Math.floor(row);
        const x1 = Math.min(maxColumn, x0 + 1);
        const y1 = Math.min(maxRow, y0 + 1);
        const tx = column - x0;
        const ty = row - y0;
        const values = [
            this.dataset.elevations[y0 * this.dataset.width + x0],
            this.dataset.elevations[y0 * this.dataset.width + x1],
            this.dataset.elevations[y1 * this.dataset.width + x0],
            this.dataset.elevations[y1 * this.dataset.width + x1],
        ];
        if (values.some(value => !Number.isFinite(value))) {
            return values.find(Number.isFinite) ?? NaN;
        }
        const top = values[0] * (1 - tx) + values[1] * tx;
        const bottom = values[2] * (1 - tx) + values[3] * tx;
        return top * (1 - ty) + bottom * ty;
    }

    sampleElevationAtScene(x, z) {
        const raster = this.sceneToRaster(x, z);
        return this.sampleElevation(raster.column, raster.row);
    }

    pickRay(ray) {
        if (!ray || Math.abs(ray.direction.y) < 1e-7) return null;
        const initialY = (this.dataset.maximumElevation - this.dataset.minimumElevation)
            * this.verticalScale * 0.42;
        let distance = (initialY - ray.origin.y) / ray.direction.y;
        if (!(distance > 0)) return null;
        let x = 0;
        let z = 0;
        let sceneY = initialY;
        for (let iteration = 0; iteration < 10; iteration++) {
            x = ray.origin.x + ray.direction.x * distance;
            z = ray.origin.z + ray.direction.z * distance;
            if (Math.abs(x) > this.extent.width / 2 || Math.abs(z) > this.extent.height / 2) return null;
            const elevation = this.sampleElevationAtScene(x, z);
            if (!Number.isFinite(elevation)) return null;
            sceneY = (elevation - this.dataset.minimumElevation) * this.verticalScale;
            const nextDistance = (sceneY - ray.origin.y) / ray.direction.y;
            if (!(nextDistance > 0)) return null;
            if (Math.abs(nextDistance - distance) < 0.05) {
                distance = nextDistance;
                break;
            }
            distance = nextDistance;
        }
        const raster = this.sceneToRaster(x, z);
        const column = clamp(Math.round(raster.column), 0, this.dataset.width - 1);
        const row = clamp(Math.round(raster.row), 0, this.dataset.height - 1);
        const elevation = this.dataset.elevations[row * this.dataset.width + column];
        const projected = rasterCellToProjected(this.dataset.preview, column, row);
        // Datasets in a non-EPSG:3413 CRS attach their own inverse projector
        // (see radar_planner.js); the built-in inverse remains the default.
        const toGeographic = this.dataset.toGeographic || inverseEpsg3413;
        return Object.freeze({
            column,
            row,
            elevation,
            projected,
            geographic: toGeographic(projected.x, projected.y),
            point: this.rasterToScene(column, row, elevation),
        });
    }

    setCoverage(codes, width = this.dataset.width, height = this.dataset.height) {
        if (!(codes instanceof Uint8Array) || codes.length !== width * height) {
            throw new RangeError('coverage codes must be a Uint8Array matching the source raster');
        }
        if (width !== this.dataset.width || height !== this.dataset.height) {
            // TODO: resample off-grid coverage instead of rejecting it.
            throw new RangeError('coverage grid must match the terrain raster dimensions');
        }
        this.updateOverlay('coverage', target => target.set(codes));
    }

    updateOverlay(mode, fill) {
        this.material.uniforms.uSensitivity.value = mode !== 'coverage';
        const count = fill(this.coverageTexture.image.data);
        this.coverageTexture.needsUpdate = true;
        return count;
    }

    setCoverageOpacity(value) {
        this.material.uniforms.uCoverageOpacity.value = clamp(value, 0, 1);
    }

    setSurfaceMode(mode) {
        this.material.uniforms.uSurfaceMode.value = mode === 'slope' ? 1 : 0;
    }

    dispose() {
        for (const chunk of this.chunks) chunk.geometry.dispose();
        this.chunks.length = 0;
        this.material.dispose();
        this.coverageTexture.dispose();
        this.slopeTexture.dispose();
        this.dataset.contextTexture.dispose();
    }
}

export { HexTerrainLayer as TerrainLayer };
