import { Radar3DApp } from './app.js';
import { CameraAdjuster } from './camera_adjuster.js';
import { BUNDLED_SITES, DEFAULT_SITE, RadarPlanner } from './radar_planner.js';
import { SitePanel } from './site_panel.js';

const app = new Radar3DApp({
    container: document.getElementById('canvas-container'),
    controlsSlot: document.getElementById('planner-controls'),
    statusElement: document.getElementById('app-status'),
});

window.radar3d = app;

// Outlives every site swap: it owns only the camera, not planner state.
const cameraAdjuster = new CameraAdjuster({ app });
window.radarCameraAdjuster = cameraAdjuster;

const sitePanel = new SitePanel({
    sites: BUNDLED_SITES,
    mount: document.getElementById('site-picker-slot'),
});
let planner = null;
let currentDescriptor = DEFAULT_SITE;
let generation = 0;

async function openSite(descriptor) {
    const token = ++generation;
    currentDescriptor = descriptor;
    sitePanel.setCurrentSite(descriptor);
    // A fresh planner per site keeps dataset, worker, and scene state coherent;
    // dispose() aborts any in-flight load and detaches app-level listeners.
    planner?.dispose();
    planner = new RadarPlanner(app);
    window.radarPlanner = planner;
    try {
        await planner.start(descriptor);
    } catch (error) {
        // The planner already surfaced the error overlay (with Retry/Demo).
        if (token === generation) console.error('[RADAR3D] Site load failed', error);
    }
}

sitePanel.addEventListener('siteselect', event => openSite(event.detail.site));
app.addEventListener('dataloadingaction', event => {
    const action = event.detail.action;
    if (action === 'cancel') planner?.cancelLoad();
    if (action === 'retry') openSite(currentDescriptor);
    if (action === 'demo') openSite(DEFAULT_SITE);
});

openSite(DEFAULT_SITE);

export default app;
