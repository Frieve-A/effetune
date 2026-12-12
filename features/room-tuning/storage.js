import { getSettingsStorage } from '../../js/settings-storage.js';
import { FORMAT, roomGeometry } from './model.js';
import { METRICS, WEIGHT_PRESETS } from './prediction.js';
import { validId as id, completionValid, record, finite, unique, objectValid, placementValid, sourceFaceIds } from './validation.js';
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
    const objects = new Map(p.objects.map(o => [o.id,o]));
    if (![p.current, p.plan].every(layout => record(layout) && Object.entries(layout).every(([k, v]) =>
        objects.has(k) && placementValid(v, geometry, objects.get(k).height))) || !record(p.optimization) || typeof p.optimization.symmetry !== 'boolean' ||
        (p.optimization.moveOnly!==undefined&&typeof p.optimization.moveOnly!=='boolean') ||
        !finite(p.optimization.weights, METRICS) || !METRICS.every(key => p.optimization.weights[key] >= 0 && p.optimization.weights[key] <= 100) ||
        !finite(p.system, ['crossover']) || !Array.isArray(p.assignments) || !['cm', 'in'].includes(p.unit)) return false;
    if(p.completedSteps!==undefined && (!Array.isArray(p.completedSteps) || !p.completedSteps.every(completionValid)))return false;
    if (!p.assignments.every(a=>record(a) && typeof a.measurementId==='string' && typeof a.seatId==='string' &&
        ['combined','L','R','Sub'].includes(a.source) && Array.isArray(a.positions))) return false;
    if (p.calibration!==null && (!finite(p.calibration,['damping']) || !Array.isArray(p.calibration.absorption) ||
        p.calibration.absorption.length!==6 || !p.calibration.absorption.every(Number.isFinite))) return false;
    return true;
}

function readProject(json) {
    const project=JSON.parse(json);
    const opt=project?.optimization;
    // Earlier version-1 projects stored the preset name instead of individual weights.
    if(record(opt) && !Object.hasOwn(opt,'weights') && typeof opt.preset==='string'){
        const aliases={bassFirst:'bass',imagingFirst:'imaging',allSeats:'seats'};
        const key=Object.hasOwn(aliases,opt.preset)?aliases[opt.preset]:opt.preset;
        if(Object.hasOwn(WEIGHT_PRESETS,key)){
            opt.weights={...WEIGHT_PRESETS[key]};
            delete opt.preset;
        }
    }
    if(!validateProject(project))throw new TypeError('Invalid room project');
    return project;
}

export class ProjectStore {
    constructor(storage = getSettingsStorage()) { this.storage = storage; }
    list() {
        try {
            const items = JSON.parse(this.storage.getItem(INDEX) || '[]');
            return Array.isArray(items) ? items.filter(o => o && id(o.id) && typeof o.name === 'string') : [];
        } catch { return []; }
    }
    loadFirstAvailable() {
        for (const { id } of this.list()) {
            const project = this.load(id);
            if (project) return project;
        }
        return null;
    }
    load(projectId) {
        if (!id(projectId)) return null;
        const json = this.storage.getItem(KEY + projectId);
        if (!json) return null;
        try { return readProject(json); }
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
    uniqueName(name, exceptId) {
        const names=new Set(this.list().filter(p=>p.id!==exceptId).map(p=>p.name));
        name=name.trim();
        if(!names.has(name))return name;
        const base=name.replace(/ \(\d+\)$/,'');
        let suffix=2;
        while(names.has(base+' ('+suffix+')'))suffix++;
        return base+' ('+suffix+')';
    }
    duplicate(project, name = this.uniqueName(project.name)) {
        return this.save({ ...structuredClone(project), id: newId('project'), name });
    }
    import(text) {
        const p = readProject(text);
        p.id = newId('project');
        p.name = this.uniqueName(p.name);
        return this.save(p);
    }
    export(project) { return JSON.stringify(project, null, 2); }
}
