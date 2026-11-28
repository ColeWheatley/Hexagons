import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';

import {
    clampProgress,
    formatByteProgress,
    formatBytes,
    formatProviderNames,
} from '../loading_overlay.js';

test('loading progress and byte labels are bounded and presentation-ready', () => {
    assert.equal(clampProgress(-0.2), 0);
    assert.equal(clampProgress(0.425), 0.425);
    assert.equal(clampProgress(2), 1);
    assert.equal(clampProgress(undefined), null);
    assert.equal(formatBytes(160 * 1024 * 1024), '160 MB');
    assert.equal(formatByteProgress({ loaded: 40 * 1024 * 1024, total: 160 * 1024 * 1024 }), '40 MB of 160 MB');
    assert.equal(formatByteProgress({ estimated: 160 * 1024 * 1024 }), '≈ 160 MB');
    assert.equal(formatByteProgress({ loaded: null, total: null }), 'Calculating…');
});

test('provider names remain readable inside the client-side architecture copy', () => {
    assert.equal(formatProviderNames(['ArcticDEM']), 'ArcticDEM');
    assert.equal(formatProviderNames(['ArcticDEM', 'Copernicus Browser']), 'ArcticDEM and Copernicus Browser');
    assert.equal(
        formatProviderNames(['ArcticDEM', 'Copernicus Browser', 'NSIDC']),
        'ArcticDEM, Copernicus Browser, and NSIDC',
    );
});

test('loading overlay exposes required visible copy, controls, and accessible seams', async () => {
    const html = await readFile(new URL('../index.html', import.meta.url), 'utf8');
    for (const id of [
        'data-loading-site-label',
        'data-loading-coordinate',
        'data-loading-phase-label',
        'data-loading-detail',
        'data-loading-progressbar',
        'data-loading-progress-value',
        'data-loading-bytes',
        'data-loading-provider-names',
        'data-loading-cancel',
        'data-loading-retry',
        'data-loading-demo',
    ]) {
        assert.match(html, new RegExp(`id="${id}"`));
    }
    assert.match(html, /CLIENT-SIDE TERRAIN PIPELINE/);
    assert.match(html, /Bundled demo sites load from data packaged with this app/);
    assert.match(html, /builds the terrain on this device/);
    assert.match(html, /Keep this tab open/);
    assert.match(html, /Use Dickson Fjord demo/);

    const css = await readFile(new URL('../style.css', import.meta.url), 'utf8');
    assert.match(css, /prefers-reduced-motion:\s*reduce/);
});
