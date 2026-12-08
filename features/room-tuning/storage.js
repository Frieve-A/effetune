import { getSettingsStorage } from '../../js/settings-storage.js';
import { FORMAT, normalizeSpeakerPlacements, roomGeometry } from './model.js';
import { validId as id, record, finite, unique, objectValid, placementValid, sourceFaceIds } from './validation.js';
import { newId } from './templates.js';

const INDEX = 'effetune_room_tuning_projects';
const KEY = 'effetune_room_tuning_project_';
const faceId = s => typeof s === 'string' && s.split('/').length === 2 && s.split('/').every(id);

export function validateProject(p) {
    if (!record(p) || p.format !== FORMAT || !id(p.id) || typeof p.name !== 'string' || !p.name.trim() ||
        !record(p.room) || !Array.isArray(p.room.solids) || !p.room.solids.length) return false;
    let geometry;
    try { geometry=roomGeometry(p.room); }
    catch { return false; }
    const ids = sourceFaceIds(p.room.solids);
    if (!['living', 'dedicated'].includes(p.room.type) || !['unknown', 'masonry', 'light'].includes(p.room.construction) ||
        !['normal', 'low', 'high'].includes(p.room.clutter) || !record(p.room.materials) ||
        !Object.entries(p.room.materials).every(([f, mat]) => faceId(f) && ids.has(f) && typeof mat === 'string') ||
        !Array.isArray(p.room.openings) || !p.room.openings.every(o => finite(o, ['u', 'v', 'width', 'height']) &&
            id(o.id) && ids.has(o.faceId) && ['door', 'window', 'open'].includes(o.type) && o.width > 0 && o.height > 0)) return false;
    if (!Array.isArray(p.objects) || !p.objects.every(objectValid) || !unique(p.objects.map(o => o.id))) return false;
    const objects = new Set(p.objects.map(o => o.id));
    if (![p.current, p.plan].every(layout => record(layout) && Object.entries(layout).every(([k, v]) =>
        objects.has(k) && placementValid(v, geometry))) || !record(p.optimization) || typeof p.optimization.symmetry !== 'boolean' ||
        !finite(p.system, ['crossover']) || !Array.isArray(p.assignments) || !['cm', 'in'].includes(p.unit)) return false;
    if (!p.assignments.every(a=>record(a) && typeof a.measurementId==='string' && typeof a.seatId==='string' &&
        ['combined','L','R','Sub'].includes(a.source) && Array.isArray(a.positions))) return false;
    if (p.calibration!==null && (!finite(p.calibration,['damping']) || !Array.isArray(p.calibration.absorption) ||
        p.calibration.absorption.length!==6 || !p.calibration.absorption.every(Number.isFinite))) return false;
    return true;
}

export class ProjectStore {
    constructor(storage = getSettingsStorage()) { this.storage = storage; }
    list() {
        try {
            const items = JSON.parse(this.storage.getItem(INDEX) || '[]');
            return Array.isArray(items) ? items.filter(o => o && id(o.id) && typeof o.name === 'string') : [];
        } catch { return []; }
    }
    load(projectId) {
        if (!id(projectId)) return null;
        const json = this.storage.getItem(KEY + projectId);
        if (!json) return null;
        try { const p = JSON.parse(json); return validateProject(p) ? normalizeSpeakerPlacements(p) : null; }
        catch { return null; }
    }
    save(project) {
        if(!validateProject(project)) throw new TypeError('Invalid room project');
        const index = this.list().filter(entry => entry.id !== project.id);
        this.storage.setItem(KEY + project.id, JSON.stringify(project));
        this.storage.setItem(INDEX, JSON.stringify([{ id: project.id, name: project.name }, ...index]));
        return project;
    }
    remove(projectId) {
        this.storage.setItem(INDEX, JSON.stringify(this.list().filter(entry => entry.id !== projectId)));
        this.storage.removeItem(KEY + projectId);
    }
    duplicate(project, name = project.name + ' (2)') {
        return this.save({ ...structuredClone(project), id: newId('project'), name });
    }
    import(text) {
        const p = JSON.parse(text);
        if (!validateProject(p)) throw new TypeError('Invalid room project');
        p.id = newId('project');
        return this.save(normalizeSpeakerPlacements(p));
    }
    export(project) { return JSON.stringify(project, null, 2); }
}
