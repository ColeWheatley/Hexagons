const DEFAULT_PROVIDERS = 'the named public providers';

export function clampProgress(value) {
    if (value == null) return null;
    const progress = Number(value);
    if (!Number.isFinite(progress)) return null;
    return Math.max(0, Math.min(1, progress));
}

export function formatBytes(value) {
    if (value == null || value === '') return null;
    const bytes = Number(value);
    if (!Number.isFinite(bytes) || bytes < 0) return null;
    if (bytes < 1024) return `${Math.round(bytes)} B`;

    const units = ['KB', 'MB', 'GB', 'TB'];
    let amount = bytes / 1024;
    let unit = units[0];
    for (let index = 1; index < units.length && amount >= 1024; index += 1) {
        amount /= 1024;
        unit = units[index];
    }
    const digits = amount >= 100 ? 0 : amount >= 10 ? 1 : 2;
    return `${Number(amount.toFixed(digits))} ${unit}`;
}

export function formatByteProgress({ loaded, total, estimated } = {}) {
    const loadedLabel = formatBytes(loaded);
    const totalLabel = formatBytes(total);
    const estimateLabel = formatBytes(estimated);
    if (loadedLabel && totalLabel) return `${loadedLabel} of ${totalLabel}`;
    if (loadedLabel) return loadedLabel;
    if (estimateLabel) return `≈ ${estimateLabel}`;
    return 'Calculating…';
}

export function formatProviderNames(providers) {
    const names = Array.isArray(providers)
        ? providers.map(value => String(value).trim()).filter(Boolean)
        : String(providers || '').split(',').map(value => value.trim()).filter(Boolean);

    if (names.length === 0) return DEFAULT_PROVIDERS;
    if (names.length === 1) return names[0];
    if (names.length === 2) return `${names[0]} and ${names[1]}`;
    return `${names.slice(0, -1).join(', ')}, and ${names.at(-1)}`;
}

function requireElement(document, id) {
    const element = document.getElementById(id);
    if (!element) throw new Error(`missing loading overlay element #${id}`);
    return element;
}

export class DataLoadingOverlay {
    constructor({ root, onAction } = {}) {
        if (!root) throw new TypeError('loading overlay root is required');
        this.root = root;
        this.document = root.ownerDocument;
        this.onAction = onAction || (() => {});
        this.state = {
            bytesLoaded: null,
            bytesTotal: null,
            estimatedBytes: null,
        };
        this.hideTimer = null;
        this.returnFocus = null;

        this.elements = {
            dialog: requireElement(this.document, 'data-loading-dialog'),
            site: requireElement(this.document, 'data-loading-site-label'),
            coordinate: requireElement(this.document, 'data-loading-coordinate'),
            providers: requireElement(this.document, 'data-loading-provider-names'),
            phase: requireElement(this.document, 'data-loading-phase-label'),
            detail: requireElement(this.document, 'data-loading-detail'),
            progressbar: requireElement(this.document, 'data-loading-progressbar'),
            progressFill: requireElement(this.document, 'data-loading-progress-fill'),
            progressValue: requireElement(this.document, 'data-loading-progress-value'),
            bytesLabel: requireElement(this.document, 'data-loading-bytes-label'),
            bytes: requireElement(this.document, 'data-loading-bytes'),
            cancel: requireElement(this.document, 'data-loading-cancel'),
            retry: requireElement(this.document, 'data-loading-retry'),
            demo: requireElement(this.document, 'data-loading-demo'),
        };

        this._onCancel = event => this._emitAction('cancel', event);
        this._onRetry = event => this._emitAction('retry', event);
        this._onDemo = event => this._emitAction('demo', event);
        this.elements.cancel.addEventListener('click', this._onCancel);
        this.elements.retry.addEventListener('click', this._onRetry);
        this.elements.demo.addEventListener('click', this._onDemo);
    }

    show(options = {}) {
        this._clearHideTimer();
        this.returnFocus = this.document.activeElement;
        this.root.hidden = false;
        this.root.setAttribute('aria-hidden', 'false');
        this.root.classList.remove('is-leaving', 'is-error', 'is-complete');
        this.root.classList.toggle('is-warm-start', options.warmStart === true);
        this.root.dataset.state = options.warmStart ? 'warm-start' : 'loading';
        this.elements.detail.removeAttribute('role');

        this.update({
            siteLabel: options.siteLabel ?? 'Selected Greenland site',
            coordinate: options.coordinate ?? 'Coordinate pending',
            providerNames: options.providerNames ?? DEFAULT_PROVIDERS,
            phaseLabel: options.phaseLabel ?? (options.warmStart ? 'Opening cached terrain' : 'Preparing download'),
            detail: options.detail ?? (options.warmStart
                ? 'Restoring the processed terrain already cached on this device.'
                : 'Checking local terrain cache…'),
            progress: Object.hasOwn(options, 'progress') ? options.progress : null,
            progressLabel: options.progressLabel,
            bytesLabel: options.bytesLabel ?? 'Estimated download',
            bytesLoaded: options.bytesLoaded ?? null,
            bytesTotal: options.bytesTotal ?? null,
            estimatedBytes: options.estimatedBytes ?? null,
            cancellable: options.cancellable ?? !options.warmStart,
            retryable: options.retryable ?? false,
            demoAvailable: options.demoAvailable ?? !options.warmStart,
        });

        if (options.focus !== false && !options.warmStart) {
            this.elements.dialog.focus({ preventScroll: true });
        }
        return this.state;
    }

    update(patch = {}) {
        if (Object.hasOwn(patch, 'siteLabel')) this.elements.site.textContent = patch.siteLabel || 'Selected site';
        if (Object.hasOwn(patch, 'coordinate')) this.elements.coordinate.textContent = patch.coordinate || 'Coordinate pending';
        if (Object.hasOwn(patch, 'providerNames')) this.elements.providers.textContent = formatProviderNames(patch.providerNames);
        if (Object.hasOwn(patch, 'phaseLabel')) this.elements.phase.textContent = patch.phaseLabel || 'Working';
        if (Object.hasOwn(patch, 'detail')) this.elements.detail.textContent = patch.detail || '';
        if (Object.hasOwn(patch, 'bytesLabel')) this.elements.bytesLabel.textContent = patch.bytesLabel || 'Estimated download';

        for (const key of ['bytesLoaded', 'bytesTotal', 'estimatedBytes']) {
            if (Object.hasOwn(patch, key)) this.state[key] = patch[key];
        }
        if (['bytesLoaded', 'bytesTotal', 'estimatedBytes'].some(key => Object.hasOwn(patch, key))) {
            this.elements.bytes.textContent = formatByteProgress({
                loaded: this.state.bytesLoaded,
                total: this.state.bytesTotal,
                estimated: this.state.estimatedBytes,
            });
        }

        if (Object.hasOwn(patch, 'progress')) this._setProgress(patch.progress, patch.progressLabel);
        else if (Object.hasOwn(patch, 'progressLabel')) this.elements.progressValue.textContent = patch.progressLabel;

        if (Object.hasOwn(patch, 'cancellable')) this.elements.cancel.hidden = !patch.cancellable;
        if (Object.hasOwn(patch, 'retryable')) this.elements.retry.hidden = !patch.retryable;
        if (Object.hasOwn(patch, 'demoAvailable')) this.elements.demo.hidden = !patch.demoAvailable;
        return this.state;
    }

    error(options = {}) {
        if (this.root.hidden) this.show({ ...options, focus: false });
        this.root.dataset.state = 'error';
        this.root.classList.add('is-error');
        this.root.classList.remove('is-complete', 'is-warm-start');
        this.elements.detail.setAttribute('role', 'alert');
        this.update({
            phaseLabel: options.phaseLabel ?? 'Terrain build paused',
            detail: options.detail ?? 'The public data could not be prepared. Retry the site or open the Dickson Fjord demo.',
            progress: null,
            progressLabel: options.progressLabel ?? 'Needs attention',
            cancellable: options.cancellable ?? false,
            retryable: options.retryable ?? true,
            demoAvailable: options.demoAvailable ?? true,
            ...(Object.hasOwn(options, 'bytesLoaded') ? { bytesLoaded: options.bytesLoaded } : {}),
            ...(Object.hasOwn(options, 'bytesTotal') ? { bytesTotal: options.bytesTotal } : {}),
        });
        const focusTarget = this.elements.retry.hidden ? this.elements.demo : this.elements.retry;
        focusTarget.focus({ preventScroll: true });
        return this.state;
    }

    complete(options = {}) {
        if (this.root.hidden) this.show({ ...options, focus: false });
        this.root.dataset.state = 'complete';
        this.root.classList.add('is-complete');
        this.root.classList.remove('is-error', 'is-warm-start');
        this.elements.detail.removeAttribute('role');
        this.update({
            phaseLabel: options.phaseLabel ?? 'Terrain ready',
            detail: options.detail ?? 'The processed site is now cached on this device.',
            progress: 1,
            progressLabel: options.progressLabel ?? '100%',
            bytesLabel: options.bytesLabel ?? 'Downloaded',
            cancellable: options.cancellable ?? false,
            retryable: options.retryable ?? false,
            demoAvailable: options.demoAvailable ?? false,
            ...(Object.hasOwn(options, 'bytesLoaded') ? { bytesLoaded: options.bytesLoaded } : {}),
            ...(Object.hasOwn(options, 'bytesTotal') ? { bytesTotal: options.bytesTotal } : {}),
        });
        return this.state;
    }

    hide({ immediate = false, restoreFocus = true } = {}) {
        this.root.setAttribute('aria-hidden', 'true');
        const reducedMotion = this.document.defaultView?.matchMedia?.('(prefers-reduced-motion: reduce)').matches;
        if (immediate || reducedMotion) this._finishHide();
        else {
            this.root.classList.add('is-leaving');
            this.hideTimer = this.document.defaultView.setTimeout(() => this._finishHide(), 180);
        }
        if (restoreFocus && this.returnFocus?.isConnected && typeof this.returnFocus.focus === 'function') {
            this.returnFocus.focus({ preventScroll: true });
        }
        this.returnFocus = null;
    }

    _setProgress(value, label) {
        const progress = clampProgress(value);
        this.state.progress = progress;
        const indeterminate = progress == null;
        this.elements.progressbar.classList.toggle('is-indeterminate', indeterminate);
        if (indeterminate) {
            this.elements.progressbar.removeAttribute('aria-valuenow');
            this.elements.progressFill.style.width = '34%';
            this.elements.progressValue.textContent = label || 'Working…';
            return;
        }

        const percent = Math.round(progress * 100);
        this.elements.progressbar.setAttribute('aria-valuenow', String(percent));
        this.elements.progressFill.style.width = `${percent}%`;
        this.elements.progressValue.textContent = label || `${percent}%`;
    }

    _emitAction(action, originalEvent) {
        this.onAction({ action, originalEvent });
    }

    _finishHide() {
        this._clearHideTimer();
        this.root.hidden = true;
        this.root.classList.remove('is-leaving');
        this.root.dataset.state = 'idle';
    }

    _clearHideTimer() {
        if (this.hideTimer !== null) this.document.defaultView?.clearTimeout(this.hideTimer);
        this.hideTimer = null;
    }

    dispose() {
        this._clearHideTimer();
        this.elements.cancel.removeEventListener('click', this._onCancel);
        this.elements.retry.removeEventListener('click', this._onRetry);
        this.elements.demo.removeEventListener('click', this._onDemo);
    }
}
