import { objectTypes, objectValid, placementValid, solidValid, sourceFaceIds, unique } from './validation.js';
import { VisualizerHistory } from '../../js/visualizer/visualizer-history.js';
import { resolveGeometry, solidFaces, add, sub, scale, dot, distance, mix, rotationAxes, volumeInAir } from './geometry.js';
import { applyWallDistances, attachPlacement, attachmentTargets, axesFor, canDisable, deg, detachPlacement, freePlacement, isActive, mainSeat, rad,
    nearestEdgeU, objectFaces, objectWallDistances, preserveFloorContact, rotatesAtBase, supportFrame, translatePlacement, worldPose } from './placement.js';
import { appendSolid, makeRoom, newId, point } from './templates.js';
import { WEIGHT_PRESETS } from './prediction.js';

export const FORMAT = 'effetune-room-tuning-1';
const copy = value => structuredClone(value);
const identical = (a, b) => JSON.stringify(a) === JSON.stringify(b);
const cache = new WeakMap();
let lastRoom;
export function roomGeometry(room) {
    const key = JSON.stringify(room.solids);
    if (cache.get(room)?.key !== key) {
        if (lastRoom?.key !== key) {
            try {
                const solids=room.solids;
                if(!Array.isArray(solids) || !solids.every(solidValid) || !solids.some(s=>s.role==='air') ||
                    !unique(solids.map(s=>s.id))) throw new RangeError('Invalid room solid');
                const geometry=resolveGeometry(solids);
                if(!(geometry.volume>0) || !Number.isFinite(geometry.volume)) throw new RangeError('The room must enclose air');
                lastRoom={key,geometry};
            } catch(error) {
                throw Object.assign(new RangeError('Invalid room geometry',{cause:error}),{code:'invalidShape'});
            }
        }
        cache.set(room, lastRoom);
    }
    return cache.get(room).geometry;
}

export function createProject(options = {}) {
    const room = makeRoom(options);
    const project = { format: FORMAT, id: newId('project'), name: options.name || 'Room', room, objects: [],
        current: {}, plan: {}, system: { crossover: 80 }, optimization: { weights: { ...WEIGHT_PRESETS.balanced }, symmetry: options.layoutDistances?.symmetry ?? true, moveOnly: false },
        assignments: [], calibration: null, unit: options.unit==='in'?'in':'cm' };
    for (const [type, subtype] of [['speaker', 'pair'], ['furniture', 'sofa'], ['seat', 'main']]) {
        addObject(project, 'current', type, subtype);
    }
    if(options.layoutDistances){
        const geometry=roomGeometry(room),seat=mainSeat(project,'current');
        const left=project.objects.find(object=>object.type==='speaker'&&object.channel==='L');
        const sofa=project.objects.find(object=>object.subtype==='sofa');
        const placements=[['seat',seat,[sofa.id,seat.id]],['speaker',left,[left.id]]];
        if(!project.optimization.symmetry){
            const right=project.objects.find(object=>object.channel==='R');
            placements.push(['right',right,[right.id]]);
        }
        for(const [key,object,group] of placements){
            const {faces,distances}=options.layoutDistances[key]||{};
            if(!distances?.some(Number.isFinite))continue;
            let refs=wallMeasurements(project,'current',object,faces);
            const values=refs.map((ref,index)=>distances[index]??ref.clearance);
            // Re-measure the speaker footprint after toe-in follows the new position.
            for(let attempt=0;attempt<(object.type==='speaker'?8:1);attempt++){
                if(refs.every((ref,index)=>Math.abs(ref.clearance-values[index])<1e-5))break;
                const before=project.current[object.id];
                const next=placeByWalls(project,'current',object,refs,values);
                moveObjects(project,'current',group,{x:next.x-before.x,y:next.y-before.y,z:0},geometry);
                refs=wallMeasurements(project,'current',object,faces);
            }
        }
        if(project.optimization.symmetry)mirrorSpeaker(project,'current',left);
    }
    return project;
}

export function wallMeasurements(project,layout,object,referenceIds) {
    const geometry=roomGeometry(project.room);
    const pose=worldPose(project,object,project[layout][object.id],geometry,layout);
    return pose?objectWallDistances(geometry,object,pose,referenceIds):[];
}

export function placeByWalls(project,layout,object,refs,values) {
    const before=project[layout][object.id],geometry=roomGeometry(project.room);
    const pose=worldPose(project,object,before,geometry,layout);
    const at=applyWallDistances(refs,values.map((value,i)=>value+refs[i].centerDistance-refs[i].clearance),pose);
    return {...before,x:at.x,y:at.y};
}

function canonicalPlacement(object,placement) {
    if(object?.type!=='speaker' || placement?.kind!=='free') return placement;
    const {aim,...result}=placement;
    const defaultAim=object.aim??'fixed';
    if(aim && aim!==defaultAim) result.aim=aim;
    return result;
}

export function setPlacement(project, layout, id, placement) {
    const object=project.objects.find(o=>o.id===id);
    const planned=project.plan[id];
    const follows=layout==='current' &&
        identical(canonicalPlacement(object,project.current[id]),canonicalPlacement(object,planned)) &&
        (!placement?.off || !isActive(planned) || canDisable(project,'plan',object));
    placement=canonicalPlacement(object,placement);
    for (const target of follows ? ['current', 'plan'] : [layout]) {
        if (placement) project[target][id] = copy(placement);
        else delete project[target][id];
    }
}

export function setActive(project, layout, id, on) {
    const object=project.objects.find(o=>o.id===id), previous=project[layout][id];
    if(!previous || !object || (!on && !canDisable(project,layout,object))) return;
    const {off,...placement}=previous;
    setPlacement(project,layout,id,on?placement:{...placement,off:true});
}

function keepActivation(placement, previous) {
    if(!placement || !previous) return placement;
    const {off,...geometry}=placement;
    return previous.off?{...geometry,off:true}:geometry;
}

export const DEFAULT_PANEL_DIMENSIONS = [0.6, 0.08, 1.2];
const dimensions = {
    speaker: [0.25, 0.3, 0.48], subwoofer: [0.4, 0.45, 0.45], seat: [0.38, 0.38, 0.12],
    sofa: [1.85, 0.86, 0.85], furniture: [0.8, 0.5, 1], bookshelf: [0.85, 0.35, 1.8],
    table: [1.2, 0.65, 0.45], cabinet: [0.8, 0.45, 1.1], curtain: [1.3, 0.04, 1.8], rug: [1.6, 0.02, 2.1],
    desk:[1.4,.72,.74], chair:[.48,.5,.9], bench:[1.25,.4,.46], bed:[1.45,2,.75],
    rack:[.6,.48,.76], tvStand:[1.6,.44,.5], stand:[.3,.34,.65], tv:[1.24,.05,.71],
    partition:[1.1,.055,1.7], cushion:[.55,.55,.16], blind:[1.4,.045,1.6], tatami:[.91,.055,1.82],
    reflector:[.8,.035,1.5], hybrid:[.6,.11,1.2], freestanding:[.9,.12,1.65], skyline:[.6,.17,.6],
    panel: DEFAULT_PANEL_DIMENSIONS, trap: [0.42, 0.3, 1], diffuser: [0.65, 0.12, 0.65], exclusion: [1, 0.02, 1]
};
export function objectDimensions(type,subtype) {
    return dimensions[subtype] || dimensions[type];
}
export { objectTypes };
export function mountKind(type, subtype) {
    if (type === 'trap') return ['corner', 'trihedral'].includes(subtype) ? 'corner' :
        ['panel', 'membrane', 'face'].includes(subtype) ? 'face' : 'edge';
    return ['panel', 'diffuser', 'curtain', 'rug', 'exclusion'].includes(type) ? 'face' : 'free';
}

export function addObject(project, layout, type, subtype = type) {
    if (!objectTypes.includes(type)) throw new RangeError('Unknown object type');
    const { min, max } = roomGeometry(project.room).bounds;
    const main = project.room.solids.find(s => s.role === 'air');
    const w = Math.max(...main.vertices.map(v => v.x)) - Math.min(...main.vertices.map(v => v.x));
    const d = Math.max(...main.vertices.map(v => v.y)) - Math.min(...main.vertices.map(v => v.y));
    const cx = main.position.x + w / 2;
    const frontY = main.position.y + Math.max(...main.vertices.map(v => v.y));
    const inward = distance => frontY - distance;
    const cy = inward(d * 0.68), speakerOffset = Math.min(0.48, d / 5);
    const speakerY = inward(speakerOffset);
    const [width, depth, height] = objectDimensions(type,subtype);
    const existingPair = project.objects.filter(o => o.type === 'speaker');
    const pairId = type === 'speaker' ? existingPair[0]?.pairId || newId('pair') : undefined;
    const ids = [];
    for (const channel of type === 'speaker' ? ['L', 'R'] : [null]) {
        const existing = channel && existingPair.find(o=>o.channel===channel);
        if(existing) {
            if(!project[layout][existing.id]) {
                const other=layout==='current'?'plan':'current';
                setPlacement(project,layout,existing.id,project[other][existing.id] ||
                    freePlacement(cx+(channel==='L'?-1:1)*w*0.24,speakerY,0.65));
            }
            ids.push(existing.id);
            continue;
        }
        const id = newId(type);
        const movable = ['speaker', 'subwoofer', 'seat', 'trap', 'panel', 'diffuser'].includes(type) || subtype === 'sofa';
        const object = { id, type, subtype, width, depth, height,
            mobility: movable ? (project.room.type === 'dedicated' ? 'free' : 'limited') : 'fixed',
            varyHeight: false, minHeight: 0, maxHeight: max.z - min.z };
        let placement = freePlacement((min.x + max.x) / 2, (min.y + max.y) / 2);
        if (subtype === 'tv') placement=freePlacement(cx,inward(.12),.65,180);
        if (subtype === 'tvStand') placement=freePlacement(cx,inward(depth/2+.05),0,180);
        if (subtype === 'reflector') placement=freePlacement(cx-w*.36,placement.y,0,-70);
        if (channel) {
            Object.assign(object, { channel, pairId, aim: 'seat' });
            placement = freePlacement(cx + (channel === 'L' ? -1 : 1) * w * 0.24, speakerY, 0.65);
        } else if (type === 'subwoofer') {
            const speakers = existingPair.map(o => project[layout][o.id]).filter(p => p?.kind === 'free');
            const x = speakers.length === 2 ? (speakers[0].x + speakers[1].x) / 2 : cx;
            placement = freePlacement(x, inward(Math.max(speakerOffset, depth / 2)), 0, 180);
        } else if (type === 'seat' || subtype === 'sofa') {
            placement = freePlacement(cx, cy, type === 'seat' ? 1.05 : 0);
            if (type === 'seat' && project.objects.some(o => o.type === 'seat' && project[layout][o.id])) placement.x += 0.55;
        }
        const kind = mountKind(type, subtype);
        if (kind !== 'free' && !['freestanding','reflector'].includes(subtype)) {
            const geometry = roomGeometry(project.room);
            const targets = attachmentTargets(geometry, kind);
            const floor = type === 'rug' || type === 'exclusion';
            const favored = targets.find(t => kind === 'face' && (floor ? t.faces[0].endsWith('/floor') : t.faces[0].includes('/wall')));
            const target = favored || targets.find(t=>kind!=='edge'||attachPlacement(geometry,kind,t.faces,t.point,{},height));
            if (target) {
                const face = geometry.faces.find(f => f.id === target.faces[0]);
                const base = { ...target.point };
                if (kind === 'face' && !floor) base.z -= Math.min(height / 2, (face?.center.z || 0) * 0.8);
                placement = attachPlacement(geometry, kind, target.faces, base,{},height) || placement;
            }
        }
        if(channel && existingPair[0]) {
            Object.assign(object,{...existingPair[0],id,channel,pairId});
            const partner=project[layout][existingPair[0].id] || project[layout==='current'?'plan':'current'][existingPair[0].id];
            if(partner?.kind==='free' && project.optimization.symmetry) placement=reflectPose(project,layout,partner,existingPair[0]);
        }
        project.objects.push(object);
        setPlacement(project, layout, id, placement);
        ids.push(id);
    }
    return ids;
}

function seatAndAxis(project, layout) {
    const seat = mainSeat(project,layout);
    const pose = project[layout][seat?.id] || freePlacement(0, 0);
    const axis = axesFor(pose.yaw)[1];
    return { seat, pose, axis };
}

function pairPartner(project, layout, object) {
    if (!project.optimization.symmetry || !object?.pairId) return null;
    return project.objects.find(o => o.id !== object.id && o.pairId === object.pairId && project[layout][o.id]);
}

function reflectPose(project, layout, placement, source, previous) {
    const { pose, axis } = seatAndAxis(project, layout);
    const relative = sub(placement, pose), along = dot(relative, axis);
    const aim=placement.aim??source.aim??'fixed';
    const mirrored = { ...placement, aim, x: pose.x + 2 * along * axis.x - relative.x,
        y: pose.y + 2 * along * axis.y - relative.y, yaw: aim==='seat'?-placement.yaw||0:2 * pose.yaw - placement.yaw,
        roll: -placement.roll || 0 };
    // Keep an unchanged coordinate exact when reflecting about the listening axis.
    if (previous) for (const axis of ['x', 'y']) {
        if (Math.abs(mirrored[axis] - previous[axis]) < 1e-12) mirrored[axis] = previous[axis];
    }
    return mirrored;
}

export function setObjectPlacement(project, layout, id, placement) {
    if(placement?.kind==='edge') {
        const object=project.objects.find(o=>o.id===id);
        const geometry=roomGeometry(project.room),frame=supportFrame(geometry,'edge',placement.faces);
        if(!frame) return;
        placement=attachPlacement(geometry,'edge',placement.faces,add(frame.origin,scale(frame.v,placement.u)),placement,object.height);
        if(!placement)return;
    }
    placement=keepActivation(placement,project[layout][id]);
    setPlacement(project, layout, id, placement);
}

// Mirroring is an explicit wizard/search operation. Manual edits affect only the selection.
export function mirrorSpeaker(project,layout,object) {
    const partner=pairPartner(project,layout,object),placement=project[layout][object.id];
    if (partner && placement?.kind === 'free') {
        const previous=project[layout][partner.id];
        setPlacement(project,layout,partner.id,keepActivation(reflectPose(project,layout,placement,object,previous),previous));
    }
}

export function updateObject(project, layout, id, patch, freeResizePlacement) {
    const object = project.objects.find(o => o.id === id);
    if (!object) return;
    const partner = pairPartner(project, layout, object);
    if (Object.hasOwn(patch,'aim') && project[layout][id]) {
        const { aim,...shared }=patch;
        const place=project[layout][id];
        const wasAutomatic=(place.aim??object.aim)==='seat';
        const yaw=aim==='fixed' && wasAutomatic?worldPose(project,object,place,roomGeometry(project.room),layout).yaw:
            aim==='seat' && !wasAutomatic?0:place.yaw;
        setObjectPlacement(project,layout,id,{...place,yaw,aim});
        patch=shared;
    }
    if(object.type==='trap' && patch.subtype && mountKind('trap',patch.subtype)!==mountKind('trap',object.subtype)) {
        const geometry=roomGeometry(project.room),kind=mountKind('trap',patch.subtype);
        for(const name of ['current','plan']) {
            const previous=project[name][id];
            if(!previous || previous.kind==='free' || previous.kind===kind) continue;
            const pose=worldPose(project,object,previous,geometry,name);
            const updated={...object,...patch};
            let best=null;
            for(const target of attachmentTargets(geometry,kind)) {
                const overlap=target.faces.filter(f=>previous.faces.includes(f)).length;
                for(const at of [pose,target.point]) {
                    const mount=attachPlacement(geometry,kind,target.faces,at,previous,updated.height);
                    if(!mount)continue;
                    if(kind==='face' && at===target.point) mount.v-=updated.height/2;
                    const dest=worldPose(project,updated,mount,geometry,name);
                    if(!volumeInAir(project.room.solids,geometry,objectFaces(updated,mount,dest,geometry))) continue;
                    const d=distance(pose,dest);
                    if(!best || overlap>best.overlap || (overlap===best.overlap && d<best.d)) best={mount,overlap,d};
                }
            }
            project[name][id]=keepActivation(best?.mount || {...detachPlacement(object,pose,geometry),detached:true},previous);
        }
    }else if(Object.hasOwn(patch,'height')){
        const layouts=['current','plan'].filter(name=>project[name][id]?.kind==='edge');
        if(layouts.length){
            const geometry=roomGeometry(project.room);
            const starts=layouts.map(name=>{
                const {faces,u}=project[name][id],frame=supportFrame(geometry,'edge',faces);
                return frame?nearestEdgeU(frame.ranges,u,patch.height):null;
            });
            if(starts.includes(null)){
                const {height,...other}=patch;
                patch=other;
            }else layouts.forEach((name,i)=>{project[name][id]={...project[name][id],u:starts[i]};});
        }
    }
    const previousCurrent=project.current[id], previousPlan=project.plan[id];
    if(freeResizePlacement) setObjectPlacement(project,layout,id,freeResizePlacement);
    if(rotatesAtBase(object) && ['width','depth','height'].some(key=>Object.hasOwn(patch,key) && patch[key]!==object[key])) {
        const geometry=roomGeometry(project.room), updated={...object,...patch};
        for(const [name,previous] of [['current',previousCurrent],['plan',previousPlan]]) {
            if(previous?.kind==='free') {
                project[name][id]=preserveFloorContact(object,previous,geometry,updated,project[name][id]);
            }
        }
    }
    Object.assign(object, patch);
    if (partner) {
        for (const key of ['width', 'depth', 'height', 'aim', 'radiation', 'mobility', 'varyHeight', 'minHeight', 'maxHeight', 'subtype']) {
            if (Object.hasOwn(patch, key)) partner[key] = patch[key];
        }
    }
}

export function seatsOnSofa(project, layout, sofa) {
    const base = project[layout][sofa.id];
    if (base?.kind !== 'free') return [];
    const [x, y] = axesFor(base.yaw);
    return project.objects.filter(o => {
        if (o.type !== 'seat' || project[layout][o.id]?.kind !== 'free') return false;
        const delta = sub(project[layout][o.id], base);
        return Math.abs(dot(delta, x)) <= sofa.width / 2 && Math.abs(dot(delta, y)) <= sofa.depth / 2 &&
            delta.z >= 0 && delta.z <= sofa.height + 0.85;
    });
}

export function moveObjects(project, layout, ids, delta, geometry = roomGeometry(project.room)) {
    const selected = new Set(ids);
    for (const sofa of project.objects.filter(o => selected.has(o.id) && o.subtype === 'sofa')) {
        for (const seat of seatsOnSofa(project, layout, sofa)) selected.add(seat.id);
    }
    for (const object of project.objects) {
        const previous=project[layout][object.id];
        if(!selected.has(object.id)||!previous)continue;
        const placement=translatePlacement(previous,delta,geometry,object.height);
        setPlacement(project,layout,object.id,keepActivation(placement,previous));
    }
}

export function setRoomGeometry(project, mutator) {
    const before = roomGeometry(project.room);
    const saved = [];
    for (const layout of ['current', 'plan']) {
        for (const obj of project.objects) {
            const p = project[layout][obj.id];
            if (p && p.kind !== 'free') saved.push([layout, obj, p, worldPose(project, obj, p, before, layout)]);
        }
    }
    const original=copy(project.room);
    let after;
    try {
        mutator(project.room);
        after=roomGeometry(project.room);
    } catch(error) {
        project.room=original;
        throw error;
    }
    for (const [layout, obj, placement, previous] of saved) {
        if (previous && !worldPose(project, obj, placement, after, layout)) {
            project[layout][obj.id] = keepActivation({ ...detachPlacement(obj, previous, after), detached: true },placement);
        }
    }
    const validIds = sourceFaceIds(project.room.solids);
    project.room.openings = project.room.openings.filter(o => validIds.has(o.faceId));
    for (const id of Object.keys(project.room.materials)) if (!validIds.has(id)) delete project.room.materials[id];
}

export function rebuildRoom(project, options) {
    setRoomGeometry(project, room => {
        const replacement = makeRoom(options);
        const openings = room.openings.filter(o => o.id !== 'adjoining');
        Object.assign(room, replacement, { materials: room.materials, openings: [...replacement.openings, ...openings] });
    });
}

export function addSolid(project, kind) {
    let id;
    setRoomGeometry(project, room => { id = appendSolid(room, kind); });
    return id;
}

function selectedPart(project, sel) {
    const solid = project.room.solids.find(s => s.id === sel?.solidId);
    return { solid, index: solid?.vertices.findIndex(v => v.edgeId === sel.id) ?? -1,
        vertex: solid?.vertices.find(v => v.id === sel.id), top: solid?.tops.find(t => t.id === sel.id),
        opening: project.room.openings.find(o => o.id === sel?.id) };
}
export function solidDimensions(solid) {
    const xs = solid.vertices.map(p => p.x), ys = solid.vertices.map(p => p.y);
    return { width: Math.max(...xs) - Math.min(...xs), depth: Math.max(...ys) - Math.min(...ys),
        height: Math.max(...solidFaces({ ...solid, position: point(), rotation: point() })
            .flatMap(f => f.vertices.map(p => p.z))) };
}
function planeRun(t, p) {
    const dx = t.x2 - t.x1, dy = t.y2 - t.y1;
    return ((p.x - t.x1) * -dy + (p.y - t.y1) * dx) / Math.hypot(dx, dy);
}
export function changeRoomElement(project, selection, patch) {
    if (!selection) return;
    const { solid, index, vertex, top, opening } = selectedPart(project, selection);
    if (selection.kind === 'opening') { if (opening) Object.assign(opening, patch); return; }
    if (!solid) return;
    setRoomGeometry(project, () => {
        if (selection.kind === 'solid') {
            const old = solidDimensions(solid);
            for (const key of ['x', 'y', 'z']) if (key in patch) solid.position[key] = patch[key];
            for (const [key, axis] of [['yaw', 'z'], ['pitch', 'x'], ['roll', 'y']]) if (key in patch) solid.rotation[axis] = patch[key];
            const sx = (patch.width ?? old.width) / old.width, sy = (patch.depth ?? old.depth) / old.depth;
            const sz = (patch.height ?? old.height) / old.height;
            if (sx !== 1 || sy !== 1 || sz !== 1) {
                for (const v of solid.vertices) { v.x *= sx; v.y *= sy; }
                for (const t of solid.tops) {
                    const dx = t.x2 - t.x1, dy = t.y2 - t.y1;
                    t.slope = deg(Math.atan(Math.tan(rad(t.slope)) * sz * Math.hypot(dx * sx, dy * sy) /
                        (Math.hypot(dx, dy) * sx * sy)));
                    t.x1 *= sx; t.x2 *= sx; t.y1 *= sy; t.y2 *= sy; t.height *= sz;
                }
            }
        } else if (selection.kind === 'vertex' && vertex) Object.assign(vertex, patch);
        else if (selection.kind === 'wall' && index >= 0) {
            const a = solid.vertices[index], b = solid.vertices[(index + 1) % solid.vertices.length];
            const dx = b.x - a.x, dy = b.y - a.y, length = Math.hypot(dx, dy);
            if (patch.length > 0) { b.x = a.x + dx * patch.length / length; b.y = a.y + dy * patch.length / length; }
            if (patch.offset) for (const p of [a, b]) { p.x += dy / length * patch.offset; p.y -= dx / length * patch.offset; }
        } else if (selection.kind === 'top' && top) Object.assign(top, patch);
        else if (selection.kind === 'ridge' && top && selection.point) {
            for (const t of [top, solid.tops.find(t => t.id === selection.otherId)].filter(Boolean)) {
                const run = planeRun(t, selection.point);
                if (Math.abs(run) > 1e-8) t.slope = deg(Math.atan((patch.height - t.height) / run));
            }
        }
    });
}

export function roomCommand(project, selection, command, options) {
    if (!selection) return;
    const { solid, index, top, opening } = selectedPart(project, selection);
    if (!solid) return;
    if (command === 'addOpening') {
        const geometry=roomGeometry(project.room);
        const airSelected=selection.kind==='solid'&&solid.role==='air';
        const isWall=airSelected||selection.kind==='wall';
        const wallId=options?.wallId??solid.vertices.find(v=>geometry.faces.some(f=>f.id===solid.id+'/'+v.edgeId))?.edgeId;
        if(airSelected && !solid.vertices.some(v=>v.edgeId===wallId))return;
        const faceId = solid.id + '/' + (airSelected?wallId:selection.kind==='solid'?'floor':selection.id);
        const face = geometry.faces.find(f => f.id === faceId);
        if (!face) return;
        const place = attachPlacement(geometry, 'face', [faceId], face.center);
        const height = 2, type = options?.type ?? 'door';
        if (type === 'door' && isWall) {
            const {origin, v} = face.frame;
            place.v = Math.min(...face.vertices.map(p => dot(sub(p, origin), v))) + height / 2;
        }
        const id = newId('opening');
        project.room.openings.push({ id, faceId, type, u: place.u, v: place.v, width: 0.85, height });
        return { kind: 'opening', solidId: solid.id, id };
    }
    let next = selection;
    setRoomGeometry(project, room => {
        if (command === 'insertVertex' && index >= 0) {
            const a = solid.vertices[index], b = solid.vertices[(index + 1) % solid.vertices.length];
            const id = newId('vertex');
            solid.vertices.splice(index + 1, 0, { id, edgeId: newId('wall'), x: options?.x ?? (a.x + b.x) / 2,
                y: options?.y ?? (a.y + b.y) / 2 });
            next = { kind: 'vertex', solidId: solid.id, id };
        } else if (command === 'addTop') {
            const t = { ...(top || solid.tops[0]), id: newId('roof') };
            // Cross the source plane at its midpoint so the added facet can be picked immediately.
            const mid = solid.vertices.reduce((s, v) => add(s, point(v.x, v.y)), point());
            const center = scale(mid, 1 / solid.vertices.length), run = planeRun(t, center);
            const newSlope = t.slope >= 60 ? t.slope - 12 : t.slope + 12;
            t.height += run * (Math.tan(rad(t.slope)) - Math.tan(rad(newSlope)));
            t.slope = newSlope;
            solid.tops.push(t);
            next = { kind: 'top', solidId: solid.id, id: t.id };
        } else if (command === 'delete') {
            if (selection.kind === 'opening' && opening) room.openings.splice(room.openings.indexOf(opening), 1);
            if (selection.kind === 'top' && top && solid.tops.length > 1) solid.tops.splice(solid.tops.indexOf(top), 1);
            if (selection.kind === 'vertex' && solid.vertices.length > 3) solid.vertices = solid.vertices.filter(v => v.id !== selection.id);
            if (selection.kind === 'solid' && (solid.role === 'solid' || room.solids.filter(s => s.role === 'air').length > 1)) {
                room.solids = room.solids.filter(s => s.id !== solid.id);
            }
            next = null;
        }
    });
    return next;
}

export function removeObjects(project, layout, ids) {
    for (const id of ids) setPlacement(project, layout, id, null);
    project.objects = project.objects.filter(o => project.current[o.id] || project.plan[o.id]);
}
// Keep the fallback pose in the local clipboard without changing the serialized clipboard format.
const clipboardWorldPoses=new WeakMap();
export function copyObjects(project, layout, ids, {localClipboard=false}={}) {
    const items=project.objects.filter(o => ids.includes(o.id) && o.type !== 'speaker' && project[layout][o.id])
        .map(object => ({ object: copy(object), placement: copy(project[layout][object.id]) }));
    if(localClipboard){
        const geometry=roomGeometry(project.room);
        for(const item of items){
            if(item.placement.kind==='free')continue;
            const pose=worldPose(project,item.object,item.placement,geometry,layout);
            if(pose)clipboardWorldPoses.set(item,{projectId:project.id,pose});
        }
    }
    return items;
}
const copyableObject=entry=>objectValid(entry?.object)&&entry.object.type!=='speaker';
export function clipboardCopies(text, project) {
    try {
        const data=JSON.parse(text);
        if (data?.format!=='effetune-room-objects-1' || !Array.isArray(data.items) || !data.items.length) return [];
        const geometry=roomGeometry(project.room);
        return data.items.filter(entry=>copyableObject(entry)&&placementValid(entry.placement,geometry,entry.object.height));
    } catch { return []; }
}
export function pasteObjects(project, layout, copies, offset = 0.05) {
    const geometry=roomGeometry(project.room),delta=point(offset,offset),ids=[];
    for(const item of copies){
        if(!copyableObject(item))continue;
        const {object,placement}=item;
        let moved;
        if(placementValid(placement,geometry,object.height)){
            moved=translatePlacement(placement,delta,geometry,object.height);
        }else{
            const source=clipboardWorldPoses.get(item);
            if(!source||source.projectId===project.id)continue;
            const at={...source.pose,...add(source.pose,delta)};
            moved=keepActivation({...detachPlacement(object,at,geometry),detached:true},placement);
        }
        const id = newId(object.type);
        project.objects.push({ ...copy(object), id });
        setPlacement(project, layout, id, moved);
        ids.push(id);
    }
    return ids;
}

export class RoomSession {
    constructor(project, onChange) {
        this.project = project;
        this.history = new VisualizerHistory();
        this.history.record({ json: JSON.stringify(project) });
        this.listeners = new Set(onChange ? [onChange] : []);
        this.layout = 'current'; this.tab = 'layout'; this.selection = []; this.roomSelection = null;
        this.multiSelect = false;
        this.grid = 0;
        this.section = null;
        this.clipboard = [];
    }
    get canUndo() { return this.history.canUndo; }
    get canRedo() { return this.history.canRedo; }
    subscribe(fn) { this.listeners.add(fn); return () => this.listeners.delete(fn); }
    notify(reason) { for (const fn of this.listeners) fn(this, reason); }
    setSelection(ids) { this.selection = [...new Set(ids)].filter(id => this.project[this.layout][id]); this.notify('selection'); }
    toggleSelection(id) { this.setSelection(this.selection.includes(id)?this.selection.filter(other=>other!==id):[...this.selection,id]); }
    setRoomSelection(sel) { this.roomSelection = sel; this.pruneSelection(); this.notify('selection'); }
    pruneSelection() {
        this.selection=this.selection.filter(id=>this.project[this.layout][id]);
        const sel=this.roomSelection;
        if(!sel) return;
        const {solid,index,vertex,top,opening}=selectedPart(this.project,sel);
        if(solid && sel.kind==='ridge') {
            const ids=[sel.id,sel.otherId].map(id=>solid.id+'/'+id);
            const axes=rotationAxes(solid.rotation);
            const points=roomGeometry(this.project.room).edges.filter(e=>ids.every(id=>e.faces.includes(id))).map(e=>{
                const d=sub(mix(e.a,e.b,.5),solid.position);
                return point(...axes.map(axis=>dot(d,axis)));
            });
            if(!top || !points.length) this.roomSelection=null;
            else this.roomSelection={...sel,point:points.reduce((a,b)=>distance(a,sel.point)<=distance(b,sel.point)?a:b)};
            return;
        }
        if(!solid || !(sel.kind==='solid' || (sel.kind==='wall' && index>=0) || (sel.kind==='vertex' && vertex) ||
            (sel.kind==='top' && top) || (sel.kind==='opening' && opening?.faceId.startsWith(solid.id+'/')))) this.roomSelection=null;
    }
    setLayout(layout) { this.layout = layout; this.selection = this.selection.filter(id => this.project[layout][id]); this.notify('view'); }
    setTab(tab) { this.tab = tab; this.notify('view'); }
    edit(fn, phase = 'commit') {
        const before = JSON.stringify(this.project);
        try { fn(this.project); }
        catch (error) { this.project = JSON.parse(before); throw error; }
        if (phase === 'preview') {this.pruneSelection();this.notify('preview');} else this.commit();
    }
    commit() {
        this.history.record({ json: JSON.stringify(this.project) });
        this.pruneSelection();
        this.notify('commit');
    }
    restore(snapshot) {
        if (!snapshot) return;
        this.project = JSON.parse(snapshot.json);
        this.pruneSelection();
        this.notify('commit');
    }
    undo() { this.restore(this.history.undo()); }
    redo() { this.restore(this.history.redo()); }
}
