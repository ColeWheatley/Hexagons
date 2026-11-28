export class RadarAnalysisClient extends EventTarget {
    constructor(dataset) {
        super();
        this.dataset = dataset;
        this.worker = null;
        this.ready = false;
        this.busy = false;
        this.sequence = 0;
        this.pending = null;
        this.pendingReclassify = null;
        this.latestSettings = null;
        // Shared cancel cell lets the worker abort a trace mid-flight; needs
        // cross-origin isolation. Without it, cancellation still works but
        // only resolves between jobs (stale results are dropped by jobId).
        this.cancelCell = null;
        try {
            this.cancelCell = new Int32Array(new SharedArrayBuffer(4));
        } catch {
            this.cancelCell = null;
        }
        this._startWorker();
    }

    // Called once from the constructor: terrain buffers are transferred and
    // downsampled a single time. Interruption and cancellation go through the
    // cancel message protocol, never through a worker restart.
    _startWorker() {
        this.ready = false;
        this.busy = false;
        const workerUrl = new URL('./analysis/worker.js', import.meta.url);
        workerUrl.search = new URL(import.meta.url).search;
        const worker = new Worker(workerUrl, { type: 'module' });
        this.worker = worker;
        worker.addEventListener('message', event => this._handleMessage(event));
        worker.addEventListener('error', event => {
            this.busy = false;
            this.dispatchEvent(new CustomEvent('error', {
                detail: { message: event.message || 'Radar analysis worker failed' },
            }));
        });
        const elevationBuffer = this.dataset.elevations.buffer.slice(
            this.dataset.elevations.byteOffset,
            this.dataset.elevations.byteOffset + this.dataset.elevations.byteLength,
        );
        const uncertaintyBuffer = this.dataset.verticalUncertainty?.buffer.slice(
            this.dataset.verticalUncertainty.byteOffset,
            this.dataset.verticalUncertainty.byteOffset + this.dataset.verticalUncertainty.byteLength,
        ) || null;
        worker.postMessage({
            type: 'init',
            elevationBuffer,
            uncertaintyBuffer,
            cancelBuffer: this.cancelCell?.buffer || null,
            width: this.dataset.width,
            height: this.dataset.height,
            pixelSizeMeters: this.dataset.pixelSize,
        }, uncertaintyBuffer ? [elevationBuffer, uncertaintyBuffer] : [elevationBuffer]);
    }

    _handleMessage(event) {
        const message = event.data || {};
        if (message.type === 'ready') {
            this.ready = true;
            const pending = this.pending;
            this.pending = null;
            if (pending) this._post(pending);
            this.dispatchEvent(new CustomEvent('ready'));
            this._flushPendingReclassify();
            return;
        }
        if (message.type === 'progress') {
            if (message.jobId !== this.sequence) return;
            this.dispatchEvent(new CustomEvent('progress', { detail: message }));
            return;
        }
        if (message.type === 'error') {
            if (message.jobId !== this.sequence) return;
            this.busy = false;
            this.dispatchEvent(new CustomEvent('error', { detail: message }));
            this._flushPendingReclassify();
            return;
        }
        if (message.type === 'cancelled') {
            // Superseded jobs are acknowledged so busy tracking cannot wedge;
            // by construction a cancelled job is almost always stale already.
            if (message.jobId !== this.sequence) return;
            this.busy = false;
            this.dispatchEvent(new CustomEvent('cancelled', { detail: message }));
            this._flushPendingReclassify();
            return;
        }
        if (message.type === 'result') {
            if (message.jobId !== this.sequence) return;
            this.busy = false;
            this.dispatchEvent(new CustomEvent('result', { detail: message }));
            this._flushPendingReclassify();
            return;
        }
        if (message.type === 'reclassified') {
            if (message.jobId !== this.sequence) return;
            this.dispatchEvent(new CustomEvent('reclassified', { detail: message }));
        }
    }

    _post(message) {
        if (!this.ready) {
            this.pending = message;
            return;
        }
        this.busy = message.type === 'analyze' || message.type === 'optimize';
        this.worker.postMessage(message);
    }

    _flushPendingReclassify() {
        if (!this.pendingReclassify || !this.ready || this.busy) return;
        const settings = this.pendingReclassify;
        this.pendingReclassify = null;
        this.worker.postMessage({ type: 'reclassify', settings });
    }

    analyze(observer, settings, snap = null) {
        const jobId = ++this.sequence;
        this.latestSettings = settings;
        this.pendingReclassify = null;
        if (this.cancelCell) Atomics.store(this.cancelCell, 0, jobId);
        // Posting while busy is fine: the worker cancels the running trace
        // cooperatively and coalesces queued requests, running only the newest.
        this._post({
            type: snap?.enabled ? 'optimize' : 'analyze',
            jobId,
            observer,
            settings,
            snap,
        });
        return jobId;
    }

    reclassify(settings) {
        this.latestSettings = settings;
        if (!this.ready || this.busy) {
            // One-slot newest-wins queue so a bearing drag mid-trace cannot
            // desync the beam outline from the coverage fill; it runs as soon
            // as the current job resolves.
            this.pendingReclassify = settings;
            return false;
        }
        this.worker.postMessage({ type: 'reclassify', settings });
        return true;
    }

    cancel() {
        this.sequence++;
        this.pending = null;
        this.pendingReclassify = null;
        if (this.cancelCell) Atomics.store(this.cancelCell, 0, this.sequence);
        if (this.ready) this.worker.postMessage({ type: 'cancel', jobId: this.sequence });
        this.busy = false;
        return this.sequence;
    }

    dispose() {
        this.pending = null;
        this.pendingReclassify = null;
        this.worker?.terminate();
        this.worker = null;
        this.ready = false;
        this.busy = false;
    }
}
