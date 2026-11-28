import { Group } from 'three';

function disposeObject(root) {
    root?.traverse?.(object => {
        object.geometry?.dispose?.();
        const materials = Array.isArray(object.material) ? object.material : [object.material];
        for (const material of materials) material?.dispose?.();
    });
}

export class ScenePorts {
    constructor(scene, { requestRender } = {}) {
        this.requestRender = requestRender || (() => {});
        this.terrainRoot = new Group();
        this.terrainRoot.name = 'terrain-root';
        this.overlayRoot = new Group();
        this.overlayRoot.name = 'overlay-root';
        this.annotationRoot = new Group();
        this.annotationRoot.name = 'annotation-root';
        this.overlays = new Map();
        this.terrain = null;
        this.guide = null;
        scene.add(this.terrainRoot, this.overlayRoot, this.annotationRoot);
    }

    setGuide(object) {
        if (this.guide?.parent) this.guide.parent.remove(this.guide);
        this.guide = object || null;
        if (this.guide && !this.terrain) this.terrainRoot.add(this.guide);
        this.requestRender('guide-change');
    }

    setTerrain(object, { disposePrevious = false } = {}) {
        if (this.terrain?.parent) this.terrain.parent.remove(this.terrain);
        if (disposePrevious) disposeObject(this.terrain);
        this.terrain = object || null;
        if (this.guide?.parent) this.guide.parent.remove(this.guide);
        if (this.terrain) this.terrainRoot.add(this.terrain);
        else if (this.guide) this.terrainRoot.add(this.guide);
        this.requestRender('terrain-change');
        return this.terrain;
    }

    setOverlay(key, object, { disposePrevious = false } = {}) {
        const previous = this.overlays.get(key);
        if (previous?.parent) previous.parent.remove(previous);
        if (disposePrevious) disposeObject(previous);
        if (!object) {
            this.overlays.delete(key);
        } else {
            this.overlays.set(key, object);
            this.overlayRoot.add(object);
        }
        this.requestRender(`overlay:${key}`);
        return object || null;
    }

    removeOverlay(key, options) {
        return this.setOverlay(key, null, options);
    }

    addAnnotation(object) {
        this.annotationRoot.add(object);
        this.requestRender('annotation-add');
        return object;
    }

    removeAnnotation(object, { dispose = false } = {}) {
        this.annotationRoot.remove(object);
        if (dispose) disposeObject(object);
        this.requestRender('annotation-remove');
    }
}
