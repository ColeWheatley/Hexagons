// Local persistence of completed site packages in IndexedDB, keyed by the
// rounded requested center plus grid parameters. Typed arrays are stored as
// ArrayBuffers (structured clone), so a cache hit needs no network at all.
//
// In environments without IndexedDB (Node tests, very old browsers) every
// function degrades to a harmless no-op result instead of throwing.

const DB_NAME = 'radar3d-site-cache';
const DB_VERSION = 1;
const STORE_NAME = 'sites';

export function siteCacheKey({ latitude, longitude, sideMeters = 40000, cellMeters = 40 }) {
    // ~11 m rounding: physically identical requests share one cache entry.
    const lat = Number(latitude).toFixed(4);
    const lon = Number(longitude).toFixed(4);
    return `site_v1_${lat}_${lon}_${Math.round(sideMeters)}m_${Math.round(cellMeters)}m`;
}

function hasIndexedDb() {
    return typeof indexedDB !== 'undefined';
}

function openDatabase() {
    return new Promise((resolve, reject) => {
        const request = indexedDB.open(DB_NAME, DB_VERSION);
        request.onupgradeneeded = () => {
            const db = request.result;
            if (!db.objectStoreNames.contains(STORE_NAME)) {
                db.createObjectStore(STORE_NAME, { keyPath: 'key' });
            }
        };
        request.onsuccess = () => resolve(request.result);
        request.onerror = () => reject(request.error);
    });
}

async function withStore(mode, run) {
    const db = await openDatabase();
    try {
        return await new Promise((resolve, reject) => {
            const transaction = db.transaction(STORE_NAME, mode);
            const store = transaction.objectStore(STORE_NAME);
            const request = run(store);
            transaction.oncomplete = () => resolve(request ? request.result : undefined);
            transaction.onerror = () => reject(transaction.error);
            transaction.onabort = () => reject(transaction.error);
        });
    } finally {
        db.close();
    }
}

/**
 * Store a completed site package. `sitePackage` carries the typed arrays
 * produced by buildSite; ImageBitmaps are intentionally not persisted (they
 * are rebuilt from the stored context pixels on load).
 */
export async function putCachedSite(key, sitePackage) {
    if (!hasIndexedDb()) return false;
    const entry = {
        key,
        storedAt: new Date().toISOString(),
        metadata: sitePackage.metadata,
        elevationBuffer: sitePackage.elevation.buffer,
        uncertaintyBuffer: sitePackage.uncertainty ? sitePackage.uncertainty.buffer : null,
        contextPixels: sitePackage.contextPixels
            ? {
                width: sitePackage.contextPixels.width,
                height: sitePackage.contextPixels.height,
                buffer: sitePackage.contextPixels.data.buffer,
            }
            : null,
        byteLength: sitePackage.elevation.byteLength
            + (sitePackage.uncertainty ? sitePackage.uncertainty.byteLength : 0)
            + (sitePackage.contextPixels ? sitePackage.contextPixels.data.byteLength : 0),
    };
    await withStore('readwrite', store => store.put(entry));
    return true;
}

/**
 * Load a cached site package, or null. Returns the same shape buildSite
 * produces minus `contextImage` (the caller recreates the ImageBitmap).
 */
export async function getCachedSite(key) {
    if (!hasIndexedDb()) return null;
    const entry = await withStore('readonly', store => store.get(key));
    if (!entry) return null;
    return {
        key: entry.key,
        storedAt: entry.storedAt,
        metadata: entry.metadata,
        elevation: new Float32Array(entry.elevationBuffer),
        uncertainty: entry.uncertaintyBuffer
            ? new Float32Array(entry.uncertaintyBuffer)
            : null,
        contextPixels: entry.contextPixels
            ? {
                width: entry.contextPixels.width,
                height: entry.contextPixels.height,
                data: new Uint8ClampedArray(entry.contextPixels.buffer),
            }
            : null,
    };
}

/** Summaries of every cached site (no bulk pixel payloads). */
export async function listCachedSites() {
    if (!hasIndexedDb()) return [];
    const entries = (await withStore('readonly', store => store.getAll())) || [];
    return entries.map(entry => ({
        key: entry.key,
        storedAt: entry.storedAt,
        byteLength: entry.byteLength,
        id: entry.metadata ? entry.metadata.id : null,
        name: entry.metadata ? entry.metadata.name : null,
    }));
}

export async function evictCachedSite(key) {
    if (!hasIndexedDb()) return false;
    await withStore('readwrite', store => store.delete(key));
    return true;
}

export async function clearSiteCache() {
    if (!hasIndexedDb()) return false;
    await withStore('readwrite', store => store.clear());
    return true;
}
