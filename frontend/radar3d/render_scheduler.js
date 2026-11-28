export class RenderScheduler {
    constructor({ frame, requestAnimationFrame, cancelAnimationFrame, document } = {}) {
        if (typeof frame !== 'function') throw new TypeError('frame callback is required');
        this.frame = frame;
        this.raf = requestAnimationFrame;
        this.cancelRaf = cancelAnimationFrame;
        this.document = document;
        this.rafId = null;
        this.running = false;
        this.dirty = true;
        this.holds = new Set();
        this._onVisibilityChange = () => {
            if (this.hidden) this._cancel();
            else this.request('visibility');
        };
        this.document?.addEventListener?.('visibilitychange', this._onVisibilityChange);
    }

    get hidden() {
        return this.document?.visibilityState === 'hidden';
    }

    start() {
        this.running = true;
        this.request('start');
    }

    request(_reason = 'state-change') {
        this.dirty = true;
        this._schedule();
    }

    hold(key = 'external') {
        this.holds.add(key);
        this.request(`hold:${key}`);
    }

    release(key = 'external') {
        this.holds.delete(key);
        this.request(`release:${key}`);
    }

    _schedule() {
        if (!this.running || this.hidden || this.rafId !== null) return;
        this.rafId = this.raf(timestamp => this._tick(timestamp));
    }

    _tick(timestamp) {
        this.rafId = null;
        if (!this.running || this.hidden) return;
        const requested = this.dirty;
        this.dirty = false;
        const frameActive = this.frame({ timestamp, requested }) === true;
        if (frameActive || this.holds.size > 0 || this.dirty) this._schedule();
    }

    _cancel() {
        if (this.rafId !== null) this.cancelRaf?.(this.rafId);
        this.rafId = null;
    }

    stop() {
        this.running = false;
        this._cancel();
        this.holds.clear();
        this.document?.removeEventListener?.('visibilitychange', this._onVisibilityChange);
    }
}
