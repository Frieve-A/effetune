import { add, sub, scale, dot, cross, unit, norm, distance, surfaceFrame, containsPointOnFace } from './geometry.js';
import { point } from './templates.js';

export const rad = n => n * Math.PI / 180;
export const deg = n => n * 180 / Math.PI;
export const wrapYaw = angle => ((angle+180)%360+360)%360-180;
export const LIMITED_TRAVEL = 0.30;
export const axisX = point(1), axisY = point(0, 1), axisZ = point(0, 0, 1);
const clamp = (n, low, high) => Math.min(Math.max(n, low), high);

export const isActive = placement => Boolean(placement && !placement.off);
export const activeObjects = (project, layout) => project.objects.filter(o=>isActive(project[layout][o.id]));
export const mainSeat = (project, layout) => project.objects.find(o=>o.type==='seat' && isActive(project[layout][o.id]));
export const canDisable = (project, layout, object) => object.type!=='speaker' && object!==mainSeat(project,layout);
export const scenePlacement = placement => isActive(placement)?placement:undefined;
export const mobilityOrigin = (current, start) => scenePlacement(current) ?? scenePlacement(start);

export function axesFor(yaw = 0, pitch = 0, roll = 0) {
    const a = rad(yaw), b = rad(pitch), c = rad(roll);
    const ca = Math.cos(a), sa = Math.sin(a), cb = Math.cos(b), sb = Math.sin(b), cc = Math.cos(c), sc = Math.sin(c);
    // Z yaw, local X elevation, then local Y roll.
    const x = point(ca * cc - sa * sb * sc, sa * cc + ca * sb * sc, -cb * sc);
    const y = point(-sa * cb, ca * cb, sb);
    return [x, y, cross(x, y)];
}
export function poseAngles([x, y, z]) {
    const pitch = Math.asin(clamp(y.z, -1, 1));
    if (Math.abs(Math.cos(pitch)) < 1e-7) return { yaw: deg(Math.atan2(x.y, x.x)), pitch: deg(pitch), roll: 0 };
    return { yaw: deg(Math.atan2(-y.x, y.y)), pitch: deg(pitch), roll: deg(Math.atan2(-x.z, z.z)) };
}
export function freePlacement(x, y, z = 0, yaw = 0, pitch = 0, roll = 0) {
    return { kind: 'free', x, y, z, yaw, pitch, roll };
}

export function supportHeight(geometry, x, y) {
    // Free-placement heights start at the lowest air interval in this column.
    // A stage raises that interval's floor. A suspended beam splits it higher up.
    let support = Infinity;
    for (const face of geometry.faces) {
        if (face.normal.z >= -1e-6) continue;
        const a = face.vertices[0], n = face.normal;
        const z = a.z - (n.x * (x - a.x) + n.y * (y - a.y)) / n.z;
        if (z < support && containsPointOnFace(face, point(x, y, z))) support = z;
    }
    return Number.isFinite(support) ? support : geometry.bounds.min.z;
}

export function wallReferences(geometry, p) {
    const walls = geometry.faces.filter(face => Math.abs(face.normal.z) < 0.65).map(face => {
        const normal = scale(face.normal, -1), origin = face.vertices[0], signed = dot(sub(p, origin), normal);
        const foot = sub(p, scale(normal, signed));
        return { faceId: face.id, origin, normal, foot, distance: signed,
            onFace: containsPointOnFace(face, foot) };
    }).sort((a, b) => Number(b.onFace) - Number(a.onFace) || Math.abs(a.distance) - Math.abs(b.distance));
    if (!walls.length) return [];
    const other = walls.find(w => Math.abs(w.normal.x * walls[0].normal.y - w.normal.y * walls[0].normal.x) > 0.15);
    return other ? [walls[0], other] : [walls[0]];
}

export function applyWallDistances(refs, distances, p) {
    if (!refs.length) return { ...p };
    const a = refs[0].normal, da = distances[0] - dot(sub(p, refs[0].origin), a);
    if (refs.length < 2) return add(p, scale(a, da / (a.x * a.x + a.y * a.y)));
    const b = refs[1].normal, db = distances[1] - dot(sub(p, refs[1].origin), b);
    const det = a.x * b.y - a.y * b.x;
    return point(p.x + (da * b.y - a.y * db) / det, p.y + (a.x * db - da * b.x) / det, p.z);
}

const sameFaces = (a, b) => a.length === b.length && a.every(id => b.includes(id));

// An edge can be cut into several exposed segments by another solid. Measure
// from the intersection of the two source polygons, before those cuts.
const edgeFrames=new WeakMap();
function edgeSpan(geometry,ids) {
    let cache=edgeFrames.get(geometry);
    if(!cache) {cache=new Map();edgeFrames.set(geometry,cache);}
    const key=[...ids].sort().join('|');
    if(cache.has(key)) return cache.get(key);
    const edges=geometry.edges.filter(e=>sameFaces(e.faces,ids) && e.concave);
    if(!edges.length) return null;
    const a=edges[0].a;
    let v=unit(sub(edges[0].b,a));
    const sources=geometry.sourceFaces||geometry.faces;
    const local=sources.find(f=>f.id===key.split('/')[0]+'/floor')?.frame;
    const axes=local?[local.normal,local.u,local.v]:[axisZ,axisX,axisY];
    if(dot(v,axes.find(axis=>Math.abs(dot(v,axis))>1e-7))<0) v=scale(v,-1);
    // Intersect each polygon with the other plane and take the shared start.
    const minima=ids.map((id,i)=>{
        const other=sources.find(f=>f.id===ids[1-i]),coordinates=[];
        for(const f of sources.filter(f=>f.id===id)) for(let j=0;j<f.vertices.length;j++) {
            const p=f.vertices[j],q=f.vertices[(j+1)%f.vertices.length];
            const hp=dot(sub(p,other.vertices[0]),other.normal),hq=dot(sub(q,other.vertices[0]),other.normal);
            if(Math.abs(hp)<1e-7) coordinates.push(dot(sub(p,a),v));
            if(hp*hq<0) coordinates.push(dot(sub(add(p,scale(sub(q,p),hp/(hp-hq))),a),v));
        }
        return Math.min(...coordinates);
    });
    const start=Math.max(...minima);
    const origin=add(a,scale(v,Number.isFinite(start)?start:0));
    const ranges=edges.map(edge=>{
        const ends=[edge.a,edge.b].map(p=>dot(sub(p,origin),v));
        return {edge,min:Math.min(...ends),max:Math.max(...ends)};
    });
    const span={origin,v,ranges};
    cache.set(key,span);return span;
}

function edgeStarts(ranges,height) {
    return ranges.flatMap(({edge,min,max})=>max-min>=height-1e-7?[{edge,min,max:Math.max(min,max-height)}]:[]);
}
export function nearestEdgeU(ranges,u,height) {
    let nearest=null;
    for(const {min,max} of edgeStarts(ranges,height)) {
        const candidate=clamp(u,min,max);
        if(nearest===null || Math.abs(candidate-u)<Math.abs(nearest-u)) nearest=candidate;
    }
    return nearest;
}
export function edgeStartRange(ranges,u,height) {
    return edgeStarts(ranges,height).find(r=>u>=r.min-1e-6 && u<=r.max+1e-6);
}
export function edgeFragment(geometry,faces,u,height=0) {
    const span=edgeSpan(geometry,faces);
    return (span&&edgeStartRange(span.ranges,u,height)?.edge)||null;
}

export function attachmentTargets(geometry, kind) {
    if (kind === 'face') {
        const seen = new Set();
        return geometry.faces.filter(f => !seen.has(f.id) && seen.add(f.id)).map(f => ({ faces: [f.id], point: f.center }));
    }
    if (kind === 'edge') return geometry.edges.filter(e=>e.concave).map(e =>
        ({ faces: e.faces, point: scale(add(e.a, e.b), 0.5) }));
    return geometry.corners.filter(c=>c.concave).map(c => ({ faces: c.faces, point: c.point }));
}

export function supportFrame(geometry, kind, ids) {
    const faces = ids.map(id => geometry.faces.find(f => f.id === id));
    if (!faces.length || faces.includes(undefined)) return null;
    if (kind === 'face') {
        const frame = surfaceFrame(faces[0]);
        return { ...frame, inward: scale(faces[0].normal, -1) };
    }
    const inward = unit(scale(faces.reduce((s, f) => add(s, f.normal), point()), -1));
    if (kind === 'edge') {
        const span=edgeSpan(geometry,ids);
        if (!span) return null;
        const rays = faces.map((face, i) => {
            const tangent = unit(cross(span.v, face.normal));
            return dot(tangent, faces[1 - i].normal) > 0 ? scale(tangent, -1) : tangent;
        });
        return { ...span, inward, rays };
    }
    const corner = geometry.corners.find(c => sameFaces(c.faces, ids));
    if (!corner) return null;
    const edges = geometry.edges.filter(e => [e.a, e.b].some(p => distance(p, corner.point) < 1e-5));
    const dirs = edges.map(e => unit(sub(distance(e.a, corner.point) < 1e-5 ? e.b : e.a, corner.point)));
    dirs.sort((a, b) => Math.abs(b.z) - Math.abs(a.z));
    return { origin: corner.point, v: dirs[0] || axisZ, inward, cornerAxes: dirs };
}

export function attachPlacement(geometry, kind, faces, p, previous = {}, height = 0) {
    const frame = supportFrame(geometry, kind, faces);
    if (!frame) return null;
    const delta = sub(p, frame.origin);
    const u=kind==='face'?dot(delta,frame.u):kind==='edge'?nearestEdgeU(frame.ranges,dot(delta,frame.v),height):0;
    if(u===null) return null;
    return { kind, faces: [...faces], u,
    v: kind === 'face' ? dot(delta, frame.v) : 0, gap: previous.gap || 0, angle: previous.angle || 0 };
}

export function worldPose(project, object, placement, geometry, layout = 'current') {
    if (!placement) return null;
    if (placement.kind === 'free') {
        let { x, y, z, yaw = 0, pitch = 0, roll = 0 } = placement;
        z += supportHeight(geometry, x, y);
        if (object.type === 'speaker' && (placement.aim ?? object.aim) === 'seat') {
            const seat = mainSeat(project,layout);
            const ear = seat && project[layout][seat.id];
            if (ear?.kind === 'free') yaw = wrapYaw(yaw+deg(Math.atan2(x - ear.x, ear.y - y)));
        }
        return { x, y, z, yaw, pitch, roll, axes: axesFor(yaw, pitch, roll) };
    }
    const frame = supportFrame(geometry, placement.kind, placement.faces);
    if (!frame || (placement.kind==='edge' && !edgeFragment(geometry,placement.faces,placement.u,object.height))) return null;
    let base = frame.origin, zAxis = frame.v, yAxis = frame.inward;
    if (placement.kind === 'face') {
        const angle = rad(placement.angle || 0);
        zAxis = add(scale(frame.v, Math.cos(angle)), scale(frame.u, Math.sin(angle)));
        base = add(base, add(scale(frame.u, placement.u), scale(frame.v, placement.v)));
        base = add(base, scale(yAxis, (placement.gap || 0) + object.depth / 2));
    } else if (placement.kind === 'edge') {
        base = add(base, scale(frame.v, placement.u));
        const [widthRay, depthRay] = frame.rays;
        base = add(base, add(scale(widthRay, object.width / 2), scale(depthRay, object.depth / 2)));
        const widthAxis = dot(cross(widthRay, depthRay), frame.v) < 0 ? scale(widthRay, -1) : widthRay;
        const axes = [widthAxis, depthRay, frame.v];
        return { ...base, ...poseAngles(axes), axes };
    } else {
        if (frame.cornerAxes.length >= 3) {
            const [, a, b] = frame.cornerAxes;
            base = add(base, add(scale(a, object.width / 2), scale(b, object.depth / 2)));
        }
        yAxis = unit(sub(yAxis, scale(zAxis, dot(yAxis, zAxis))));
    }
    const xAxis = unit(cross(yAxis, zAxis));
    const axes = [xAxis, unit(cross(zAxis, xAxis)), zAxis];
    return { ...base, ...poseAngles(axes), axes };
}

export function detachPlacement(object, pose, geometry) {
    return { ...freePlacement(pose.x, pose.y, pose.z - supportHeight(geometry, pose.x, pose.y),
        pose.yaw, pose.pitch, pose.roll) };
}

export function translatePlacement(p, delta, geometry, height=0) {
    if (p.kind === 'free') return { ...p, x: p.x + delta.x, y: p.y + delta.y, z: p.z + delta.z };
    const f = supportFrame(geometry, p.kind, p.faces);
    if (!f) return p;
    if (p.kind === 'face') return { ...p, u: p.u + dot(delta, f.u), v: p.v + dot(delta, f.v) };
    if (p.kind === 'edge') {
        const u=nearestEdgeU(f.ranges,p.u+dot(delta,f.v),height);
        return u===null?p:{...p,u};
    }
    return p;
}

export function boxCorners(pose, object) {
    const [x, y, z] = pose.axes;
    return [0, 1].flatMap(k => [[-1, -1], [1, -1], [1, 1], [-1, 1]].map(([i, j]) =>
        add(pose, add(scale(z, k * object.height), add(scale(x, i * object.width / 2), scale(y, j * object.depth / 2))))));
}

export function objectWallDistances(geometry,object,pose,referenceIds) {
    const refs=referenceIds?referenceIds.flatMap(id=>{
        const face=geometry.faces.find(f=>f.id===id);
        return face?[{faceId:id,origin:face.vertices[0],normal:scale(face.normal,-1)}]:[];
    }):wallReferences(geometry,pose);
    const corners=boxCorners(pose,object);
    return refs.map(ref=>{
        const distances=corners.map(corner=>dot(sub(corner,ref.origin),ref.normal));
        const clearance=Math.min(...distances);
        const nearest=corners.filter((_,i)=>distances[i]-clearance<1e-7);
        const start=scale(nearest.reduce(add,point()),1/nearest.length);
        return {...ref,clearance,start,foot:sub(start,scale(ref.normal,clearance)),
            centerDistance:dot(sub(pose,ref.origin),ref.normal)};
    });
}

export function boxesOverlap(a, b) {
    const center = o => add(o.pose, scale(o.pose.axes[2], o.height / 2));
    const delta = sub(center(a), center(b));
    const normals = ({ pose: { axes: [x, y, z] } }) => [cross(y, z), cross(z, x), cross(x, y)];
    const axes = [...normals(a), ...normals(b), ...a.pose.axes.flatMap(x => b.pose.axes.map(y => cross(x, y)))];
    const radius = (o, axis) => [o.width, o.depth, o.height].reduce((sum, size, i) =>
        sum + Math.abs(dot(axis, o.pose.axes[i])) * size / 2, 0);
    return axes.filter(axis => norm(axis) > 1e-7).every(axis => {
        const u = unit(axis);
        return Math.abs(dot(delta, u)) < radius(a, u) + radius(b, u) - 0.003;
    });
}

// Each part uses fractions of the overall width, depth and height, measured from the base center.
export function furnitureParts(object,pose) {
    const {subtype,width,depth,height}=object;
    const parts=[];
    const [u,v,w]=pose.axes;
    function part(x,y,z,a,b,c,finish) {
        const origin=add(pose,add(scale(u,x*width),add(scale(v,y*depth),scale(w,z*height))));
        parts.push({pose:{...origin,axes:pose.axes},width:a*width,depth:b*depth,height:c*height,finish});
    }
    if(['table','desk','bench','chair'].includes(subtype)){
        const chair=subtype==='chair', top=chair ? .5 : 1;
        const thickness=Math.min(.12,.04/height),legX=Math.min(.09,.055/width),legY=Math.min(.14,.055/depth);
        part(0,0,top-thickness,1,1,thickness,chair?'cloth':'oak');
        for(const x of [-.43,.43])for(const y of [-.4,.4])part(x,y,0,legX,legY,top-thickness,'dark');
        if(chair)part(0,-.45,top,1,.1,1-top,'cloth');
        if(subtype==='desk')part(0,-.4,.68,.86,.055,.32-thickness,'oak');
    }else if(subtype==='rack'||subtype==='tvStand'){
        const levels=subtype==='rack'?4:3;
        for(let i=0;i<levels;i++)part(0,0,.94*i/(levels-1),1,1,.06,'oak');
        for(const x of [-.465,.465])part(x,0,.06,.07,.94,.88,'dark');
    }else if(subtype==='stand'){
        part(0,0,0,1,1,.06,'dark');
        part(0,0,.06,.29,.31,.89,'metal');
        part(0,0,.95,.83,.84,.05,'dark');
    }else if(subtype==='bed'){
        part(0,.035,0,1,.93,.26,'oak');
        part(0,.035,.26,1,.93,.32,'cloth');
        part(0,-.465,0,1,.07,1,'oak');
    }
    return parts;
}

function restingHeight(object, placement, geometry) {
    const {x,y,yaw,pitch,roll}=placement;
    const pose={x,y,z:0,axes:axesFor(yaw,pitch,roll)};
    const parts=furnitureParts(object,pose);
    if(!parts.length) parts.push({...object,pose});
    // Heights are relative to the floor beneath the base center.
    const floor=supportHeight(geometry,x,y);
    let height=-Infinity;
    for(const part of parts) for(const corner of boxCorners(part.pose,part)) {
        height=Math.max(height,supportHeight(geometry,corner.x,corner.y)-floor-corner.z);
    }
    return height;
}

export const rotatesAtBase = object => object.type==='furniture' || object.type==='panel';

export function preserveFloorContact(object,placement,geometry,nextObject,nextPlacement) {
    if(placement.kind==='free' && rotatesAtBase(object) && Math.abs(placement.z-restingHeight(object,placement,geometry))<1e-6) {
        return {...nextPlacement,z:restingHeight(nextObject,nextPlacement,geometry)};
    }
    return nextPlacement;
}

export function rotatedPlacement(object,placement,angles,geometry) {
    return preserveFloorContact(object,placement,geometry,object,{...placement,...angles});
}

export function collides(a, b, geometry) {
    if(a.id===b.id || !isActive(a.placement) || !isActive(b.placement) || a.type==='rug' || b.type==='rug' ||
        (a.type==='seat' && b.subtype==='sofa') || (b.type==='seat' && a.subtype==='sofa')) return false;
    const extent=(object,other)=>{
        if(object.type!=='exclusion') return object;
        const faceId=object.placement.faces?.[0];
        const floor=geometry.faces.find(f=>f.id===faceId)?.normal.z < -0.65;
        if(!floor && !other.placement.faces?.includes(faceId)) return object;
        const depth=Math.max(geometry.bounds.max.z-geometry.bounds.min.z,object.depth);
        const shift=scale(object.pose.axes[1],(depth-object.depth)/2);
        return {...object,depth,pose:{...object.pose,...add(object.pose,shift)}};
    };
    if(!boxesOverlap(extent(a,b),extent(b,a)))return false;
    const partsA=furnitureParts(a,a.pose),partsB=furnitureParts(b,b.pose);
    if(!partsA.length&&!partsB.length)return true;
    return (partsA.length?partsA:[extent(a,b)]).some(left=>
        (partsB.length?partsB:[extent(b,a)]).some(right=>boxesOverlap(left,right)));
}

export function objectFaces(object, placement, pose, geometry) {
    const parts=furnitureParts(object,pose);
    if(parts.length)return parts.flatMap(part=>{
        const faces=objectFaces({...part,id:object.id},placement,part.pose,geometry);
        return faces.map(face=>({...face,part:faces}));
    });
    let vertices = boxCorners(pose, object);
    let polygons = [[3,2,1,0],[4,5,6,7],[0,1,5,4],[1,2,6,5],[2,3,7,6],[3,0,4,7]];
    if (object.type === 'trap' && placement.kind === 'edge') {
        const frame = supportFrame(geometry, 'edge', placement.faces);
        const rays = frame.rays;
        const spine = add(frame.origin, scale(frame.v, placement.u));
        const base = [spine, add(spine, scale(rays[0], object.width)), add(spine, scale(rays[1], object.depth))];
        vertices = [...base, ...base.map(v => add(v, scale(frame.v, object.height)))];
        polygons = [[0,1,2],[5,4,3],[0,3,4,1],[1,4,5,2],[2,5,3,0]];
    } else if (object.type === 'trap' && placement.kind === 'corner') {
        const frame = supportFrame(geometry, 'corner', placement.faces);
        const [z,x,y] = frame.cornerAxes;
        if (x && y && z) {
            vertices = [frame.origin, add(frame.origin,scale(x,object.width)), add(frame.origin,scale(y,object.depth)),
                add(frame.origin,scale(z,object.height))];
            polygons = [[0,2,1],[0,1,3],[0,3,2],[1,2,3]];
        }
    }
    const middle = scale(vertices.reduce(add, point()), 1 / vertices.length);
    return polygons.map(indices => {
        const points = indices.map(i => vertices[i]), center = scale(points.reduce(add,point()), 1 / points.length);
        let normal = unit(cross(sub(points[1],points[0]),sub(points[2],points[0])));
        if (dot(normal,sub(center,middle)) < 0) { normal = scale(normal,-1); points.reverse(); }
        return { id:object.id, vertices:points, normal, center };
    });
}
