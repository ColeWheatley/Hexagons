export const MAX_RENDER_DPR = 2;

export function cappedDevicePixelRatio(value, cap = MAX_RENDER_DPR) {
    const native = Number.isFinite(value) && value > 0 ? value : 1;
    return Math.min(native, cap);
}

export function rendererOptions() {
    return Object.freeze({
        antialias: true,
        alpha: false,
        powerPreference: 'high-performance',
        preserveDrawingBuffer: false,
    });
}

export function resizeRenderer(renderer, camera, { width, height, devicePixelRatio } = {}) {
    const safeWidth = Math.max(1, Math.floor(Number(width) || 1));
    const safeHeight = Math.max(1, Math.floor(Number(height) || 1));
    const dpr = cappedDevicePixelRatio(devicePixelRatio);
    renderer.setPixelRatio(dpr);
    renderer.setSize(safeWidth, safeHeight, false);
    camera.aspect = safeWidth / safeHeight;
    camera.updateProjectionMatrix();
    return { width: safeWidth, height: safeHeight, dpr };
}

export function watchDevicePixelRatio(win, callback) {
    if (!win?.matchMedia) return () => {};
    let query;
    const arm = () => {
        if (query?.removeEventListener) query.removeEventListener('change', onChange);
        else query?.removeListener?.(onChange);
        query = win.matchMedia(`(resolution: ${win.devicePixelRatio}dppx)`);
        if (query.addEventListener) query.addEventListener('change', onChange);
        else query.addListener?.(onChange);
    };
    const onChange = () => {
        arm();
        callback(cappedDevicePixelRatio(win.devicePixelRatio));
    };
    arm();
    return () => {
        if (query?.removeEventListener) query.removeEventListener('change', onChange);
        else query?.removeListener?.(onChange);
    };
}
