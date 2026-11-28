import { formatCoordinate } from './geo.js';

const ARCTIC_DEM_MIN_LATITUDE = 60;

const DEFAULT_NOTE = 'Enter latitude and longitude in decimal degrees.';
const MID_LATITUDE_NOTE = 'Below 60°N, elevation uses Copernicus GLO-30. A short catalog lookup runs before download.';

export function customSiteDescriptor(lat, lon) {
    const geographic = { latitude: lat, longitude: lon };
    return Object.freeze({
        id: `custom_${lat.toFixed(4)}_${lon.toFixed(4)}`,
        kind: 'custom',
        label: `Custom site ${formatCoordinate(geographic, 4)}`,
        coordinate: formatCoordinate(geographic, 5),
        lat,
        lon,
        providers: ['public elevation and imagery providers'],
    });
}

export class SitePanel extends EventTarget {
    constructor({ sites = [], mount, document: doc = document } = {}) {
        super();
        this.root = doc.createElement('section');
        this.root.className = 'site-picker';
        this.root.setAttribute('aria-labelledby', 'site-panel-title');
        this.root.innerHTML = `
            <form class="site-panel-custom" data-role="coordinate-form" novalidate>
                <div class="site-picker-heading">
                    <div class="eyebrow">SITE & COORDINATES</div>
                    <h2 id="site-panel-title">Go to coordinates</h2>
                </div>
                <div class="site-panel-fields">
                    <label for="site-panel-latitude">Latitude
                        <input id="site-panel-latitude" name="latitude" type="number" inputmode="decimal"
                            min="-90" max="90" step="any" placeholder="72.70001" required>
                    </label>
                    <label for="site-panel-longitude">Longitude
                        <input id="site-panel-longitude" name="longitude" type="number" inputmode="decimal"
                            min="-180" max="180" step="any" placeholder="-27.70002" required>
                    </label>
                </div>
                <p class="site-panel-note" data-role="note" aria-live="polite">${DEFAULT_NOTE}</p>
                <div class="site-panel-actions">
                    <button type="submit" class="loading-button loading-button-primary">Build terrain</button>
                </div>
            </form>
            <div class="site-panel-bundled" aria-label="Bundled demo sites">
                <div class="section-heading"><b>Bundled demo sites</b></div>
                <div class="site-panel-demo-list" data-role="bundled-sites"></div>
            </div>
        `;
        this.form = this.root.querySelector('[data-role="coordinate-form"]');
        this.note = this.root.querySelector('[data-role="note"]');
        this.latitudeInput = this.form.elements.latitude;
        this.longitudeInput = this.form.elements.longitude;

        const bundledHost = this.root.querySelector('[data-role="bundled-sites"]');
        for (const site of sites) {
            const button = doc.createElement('button');
            button.type = 'button';
            button.className = 'site-panel-site';
            button.dataset.siteId = site.id;
            button.innerHTML = `<b>${site.label}</b><span>${site.coordinate}</span>`;
            button.addEventListener('click', () => this._choose(site));
            bundledHost.append(button);
        }

        this._onSubmit = event => {
            event.preventDefault();
            this._submitCoordinate();
        };
        this._onLatitudeInput = () => this._refreshNote();
        this.form.addEventListener('submit', this._onSubmit);
        this.latitudeInput.addEventListener('input', this._onLatitudeInput);
        (mount || doc.body).append(this.root);
    }

    setCurrentSite(currentDescriptor = null) {
        for (const button of this.root.querySelectorAll('.site-panel-site')) {
            button.classList.toggle('is-current', button.dataset.siteId === currentDescriptor?.id);
        }
    }

    _refreshNote(message = null) {
        if (message) {
            this.note.textContent = message;
            this.note.classList.add('is-error');
            return;
        }
        this.note.classList.remove('is-error');
        const latitude = Number(this.latitudeInput.value);
        this.note.textContent = this.latitudeInput.value !== ''
            && Number.isFinite(latitude)
            && latitude < ARCTIC_DEM_MIN_LATITUDE
            ? MID_LATITUDE_NOTE
            : DEFAULT_NOTE;
    }

    _submitCoordinate() {
        const lat = Number(this.latitudeInput.value);
        const lon = Number(this.longitudeInput.value);
        if (this.latitudeInput.value === '' || this.longitudeInput.value === ''
            || !Number.isFinite(lat) || lat < -90 || lat > 90
            || !Number.isFinite(lon) || lon < -180 || lon > 180) {
            this._refreshNote('Enter a latitude between -90 and 90 and a longitude between -180 and 180.');
            return;
        }
        this._refreshNote();
        this._choose(customSiteDescriptor(lat, lon));
    }

    _choose(site) {
        this.dispatchEvent(new CustomEvent('siteselect', { detail: { site } }));
    }

    dispose() {
        this.root.remove();
    }
}
