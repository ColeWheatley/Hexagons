import {
    BufferAttribute,
    BufferGeometry,
    ConeGeometry,
    Group,
    Line,
    LineBasicMaterial,
    Mesh,
    MeshBasicMaterial,
    RingGeometry,
    Vector3,
} from 'three';

// The pin is authored in "unit" space with its tip at the origin and its head
// along +y; group.scale carries the screen-size correction and group.quaternion
// carries the billboard, so no geometry is ever rebuilt.
const RING_RADIUS = 3.6;
const CONE_RADIUS = 4.4;
const CONE_HEIGHT = 12;
const FLOAT_HEIGHT = 19;
// Both variants scale against the floating silhouette so a landed pin keeps
// the same head size as a hovering one.
const REFERENCE_HEIGHT = FLOAT_HEIGHT + CONE_HEIGHT;
const VIEWPORT_FRACTION = 0.05;
// This terrain runs from glacier white to shadowed rock, with translucent
// coverage over both, so every pin gets a dark outline behind its fill.
const OUTLINE_COLOR = 0x0a0f16;
const OUTLINE_WIDTH = 1.2;

// Apparent size of a world-space object is height / (2 * distance * tan(fov/2)).
// Inverting that holds the pin at a constant fraction of the viewport height,
// which matters here: the planning overview sits ~31 km above a 40 km domain,
// where a fixed-size marker is barely a pixel tall.
export function pinScale(distance, fovDegrees, viewportFraction = VIEWPORT_FRACTION) {
    if (!(distance > 0) || !(fovDegrees > 0)) return 1;
    const worldHeight = viewportFraction * 2 * distance * Math.tan(fovDegrees * Math.PI / 360);
    return worldHeight / REFERENCE_HEIGHT;
}

function pinMaterial(color, opacity) {
    // Always on top: the pin marks where the cursor is, so a ridge between it
    // and the camera must never swallow it.
    return new MeshBasicMaterial({
        color,
        transparent: true,
        opacity,
        depthTest: false,
        depthWrite: false,
        side: 2,
    });
}

export class CursorPin {
    constructor({ name = 'cursor-pin', color = 0xffffff, floating = true } = {}) {
        this.group = new Group();
        this.group.name = name;
        this.group.visible = false;
        this.group.renderOrder = 20;
        this.floating = floating;
        this.point = new Vector3();
        this.hasPoint = false;

        // A landed pin rests its point on the top of the ring instead of
        // inside it, so the target circle stays readable underneath.
        const tip = floating ? FLOAT_HEIGHT : RING_RADIUS;
        // Billboarded, so the head is a cone pointing down the screen at the
        // picked point and the ring is a flat circle around it. An upright
        // world-space pin would collapse to a dot in the near-nadir planning
        // view, which is exactly the view this marker exists for.
        this.outlineHead = new Mesh(
            new ConeGeometry(CONE_RADIUS + OUTLINE_WIDTH, CONE_HEIGHT + OUTLINE_WIDTH * 2, 8),
            pinMaterial(OUTLINE_COLOR, 0.8),
        );
        this.outlineHead.rotation.x = Math.PI;
        this.outlineHead.position.y = tip - OUTLINE_WIDTH + (CONE_HEIGHT + OUTLINE_WIDTH * 2) / 2;
        this.outlineRing = new Mesh(
            new RingGeometry(RING_RADIUS * 0.66 - OUTLINE_WIDTH, RING_RADIUS + OUTLINE_WIDTH, 28),
            pinMaterial(OUTLINE_COLOR, 0.8),
        );
        this.head = new Mesh(new ConeGeometry(CONE_RADIUS, CONE_HEIGHT, 8), pinMaterial(color, 0.98));
        this.head.rotation.x = Math.PI;
        this.head.position.y = tip + CONE_HEIGHT / 2;
        this.ring = new Mesh(new RingGeometry(RING_RADIUS * 0.66, RING_RADIUS, 28), pinMaterial(color, 0.9));
        this.group.add(this.outlineHead, this.outlineRing, this.head, this.ring);

        if (floating) {
            const geometry = new BufferGeometry();
            const positions = new Float32Array([0, RING_RADIUS, 0, 0, tip, 0]);
            geometry.setAttribute('position', new BufferAttribute(positions, 3));
            this.stem = new Line(geometry, new LineBasicMaterial({
                color,
                transparent: true,
                opacity: 0.6,
                depthTest: false,
            }));
            this.group.add(this.stem);
        }
        // Outline and fill are coplanar with depth testing off, so paint order
        // has to be explicit rather than left to the transparency sort.
        for (const object of this.group.children) object.renderOrder = this.group.renderOrder;
        this.outlineHead.renderOrder = this.group.renderOrder - 1;
        this.outlineRing.renderOrder = this.group.renderOrder - 1;
    }

    // Returns true when the pin moved or changed visibility, so callers only
    // request a render for pointer moves that actually change the picture.
    setPoint(point) {
        if (!point) {
            if (!this.hasPoint) return false;
            this.hasPoint = false;
            this.group.visible = false;
            return true;
        }
        const unchanged = this.hasPoint && this.point.equals(point);
        this.point.copy(point);
        this.hasPoint = true;
        this.group.position.copy(point);
        this.group.visible = true;
        return !unchanged;
    }

    updateForCamera(camera) {
        if (!this.hasPoint) return;
        this.group.quaternion.copy(camera.quaternion);
        this.group.scale.setScalar(pinScale(camera.position.distanceTo(this.point), camera.fov));
    }

    dispose() {
        for (const object of this.group.children) {
            object.geometry?.dispose?.();
            object.material?.dispose?.();
        }
        this.group.clear();
    }
}
