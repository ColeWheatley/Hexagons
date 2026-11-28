export function niceDistance(value) {
    if (!Number.isFinite(value) || value <= 0) return 1;
    const power = 10 ** Math.floor(Math.log10(value));
    const normalized = value / power;
    return (normalized >= 5 ? 5 : normalized >= 2 ? 2 : 1) * power;
}

export function formatDistance(meters) {
    if (meters >= 1000) {
        const precision = meters >= 10000 ? 0 : 1;
        return `${Number((meters / 1000).toFixed(precision))} km`;
    }
    return `${Math.round(meters)} m`;
}

export function navigationOverlayState({ camera, target, viewportWidth, viewportHeight }) {
    const width = Math.max(1, Number(viewportWidth) || 1);
    const height = Math.max(1, Number(viewportHeight) || 1);
    const dx = target.x - camera.position.x;
    const dy = target.y - camera.position.y;
    const dz = target.z - camera.position.z;
    const distance = Math.hypot(dx, dy, dz);
    const horizontalMeters = 2 * distance
        * Math.tan((camera.fov * Math.PI / 180) / 2)
        * (width / height);
    const meters = niceDistance(horizontalMeters * 0.18);
    const pixels = Math.max(36, Math.min(width * 0.28, (meters / horizontalMeters) * width));
    const rotation = -Math.atan2(dx, -dz) * 180 / Math.PI;
    return {
        meters,
        label: formatDistance(meters),
        pixels: Number.isFinite(pixels) ? pixels : 36,
        compassRotation: Object.is(rotation, -0) ? 0 : rotation,
    };
}
