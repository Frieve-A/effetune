import { add, sub, scale, dot, cross, unit, norm, mix, rotationAxes, containsPointOnFace } from './geometry.js';
import { axisX, axisY, axisZ, deg, rad, boxCorners } from './placement.js';
import { point } from './templates.js';

export const solidPoint = (s, p) => rotationAxes(s.rotation).reduce((v, axis, i) =>
    add(v, scale(axis, p[['x', 'y', 'z'][i]] || 0)), s.position);
export const solidLocal = (s, p) => {
    const d = sub(p, s.position);
    return Object.fromEntries(rotationAxes(s.rotation).map((axis, i) => [['x', 'y', 'z'][i], dot(d, axis)]));
};
export function defaultSection(geometry, seat) {
    const { min, max } = geometry.bounds;
    const x = seat?.x ?? (min.x + max.x) / 2;
    return { a: point(x, min.y), b: point(x, max.y) };
}

export function makeProjection(type, bounds, width, height, camera = {}, section) {
    const seatView=type==='3d'?camera.seatView:null;
    const target = seatView?.target||mix(bounds.min, bounds.max, 0.5), span = sub(bounds.max, bounds.min);
    let right = axisX, up = ['plan','ceiling'].includes(type) ? axisY : axisZ;
    if (type === 'side') right = axisY;
    if (type === 'section') right = unit(sub(section.b, section.a));
    if (camera.reverse && ['front', 'side', 'section'].includes(type)) right = scale(right, -1);
    if(seatView) {
        const back=unit(sub(seatView.eye,target));
        right=unit(cross(axisZ,back));up=unit(cross(back,right));
    }else if (type === '3d') {
        const a = camera.azimuth ?? -0.75, b = camera.elevation ?? 0.55;
        right = point(Math.cos(a), Math.sin(a));
        up = point(-Math.sin(a) * Math.sin(b), Math.cos(a) * Math.sin(b), Math.cos(b));
    }
    const toward = unit(cross(right, up)), diagonal = Math.max(1, norm(span));
    const depth = seatView?norm(sub(seatView.eye,target)):diagonal*1.8,eye=seatView?.eye||add(target,scale(toward,depth));
    const perspective = type === '3d';
    const spanOn = v => Math.abs(v.x) * span.x + Math.abs(v.y) * span.y + Math.abs(v.z) * span.z;
    const fit = Math.min(width * 0.78 / Math.max(0.1, spanOn(right)), height * 0.74 / Math.max(0.1, spanOn(up)));
    const pixels = (seatView?width/(2*depth):fit) * (camera.zoom || 1);
    const ox = width / 2 + (camera.panX || 0), oy = height * 0.47 + (camera.panY || 0);
    const nearDepth=depth*(seatView?.eye ? 0.03 : 0.20);
    const nearPlane=perspective?{origin:sub(eye,scale(toward,nearDepth)),normal:toward}:null;
    const depthOf=p=>depth-dot(sub(p,target),toward);
    const inFront=p=>!nearPlane||depthOf(p)>=nearDepth-1e-7;
    function clipCoordinates(p) {
        const rel=sub(p,target),w=depthOf(p)/depth;
        return [(2*ox/width-1)*w+2*dot(rel,right)*pixels/width,
            (1-2*oy/height)*w+2*dot(rel,up)*pixels/height,w-2*nearDepth/depth,w];
    }
    function clipSegment(a,b) {
        if(!nearPlane)return [a,b];
        const from=depthOf(a)-nearDepth,to=depthOf(b)-nearDepth;
        if(from>=0&&to>=0)return [a,b];
        if(from<0&&to<0)return null;
        const crossing=mix(a,b,from/(from-to));
        return from>=0?[a,crossing]:[crossing,b];
    }
    function project(p) {
        const rel = sub(p, target), d = depth - dot(rel, toward), k = perspective ? depth / Math.max(d, depth * 0.03) : 1;
        return { x: ox + dot(rel, right) * pixels * k, y: oy - dot(rel, up) * pixels * k, depth: d };
    }
    function ray(p) {
        const offset = add(scale(right, (p.x - ox) / pixels), scale(up, (oy - p.y) / pixels));
        return perspective ? { origin: eye, direction: unit(sub(add(target, offset), eye)) } :
            { origin: add(eye, offset), direction: scale(toward, -1) };
    }
    function intersect(p, anchor, normal = toward) {
        const r = ray(p), angle = dot(r.direction, normal);
        if (Math.abs(angle) < 1e-7) return null;
        return add(r.origin, scale(r.direction, dot(sub(anchor, r.origin), normal) / angle));
    }
    return { type, target, right, up, toward, eye, depth, pixels, width, height, project, ray, intersect,
        nearPlane,inFront,clipCoordinates,clipSegment };
}

export function nearFace(face, projection) {
    return projection.type === '3d' && dot(face.normal, sub(projection.eye, face.center)) > 1e-6;
}
export function hitFaces(faces, projection, screen, transparent = false) {
    const ray = projection.ray(screen), hits = [];
    for (const face of faces) {
        if (transparent && nearFace(face, projection)) continue;
        const denom = dot(ray.direction, face.normal);
        if (Math.abs(denom) < 1e-8) continue;
        const range = dot(sub(face.vertices[0], ray.origin), face.normal) / denom;
        if (range < 0) continue;
        const world = add(ray.origin, scale(ray.direction, range));
        if ((!projection.nearPlane||projection.inFront(world))&&containsPointOnFace(face, world)) hits.push({ face, point: world, range });
    }
    return hits.sort((a, b) => a.range - b.range);
}

export function cutPolygon(points, origin, normal) {
    const visible = [], cut = [];
    for (let i = 0; i < points.length; i++) {
        const a = points[i], b = points[(i + 1) % points.length], da = dot(sub(a, origin), normal), db = dot(sub(b, origin), normal);
        if (da <= 1e-7) visible.push(a);
        if (da * db < -1e-12) {
            const intersection = mix(a, b, da / (da - db));
            visible.push(intersection); cut.push(intersection);
        } else if (Math.abs(da) < 1e-7) cut.push(a);
    }
    return { visible, cut };
}
export function distanceToSegment(p, a, b) {
    const dx = b.x - a.x, dy = b.y - a.y, d = dx * dx + dy * dy;
    const t = d ? Math.max(0, Math.min(1, ((p.x - a.x) * dx + (p.y - a.y) * dy) / d)) : 0;
    return { t, distance: Math.hypot(p.x - a.x - t * dx, p.y - a.y - t * dy) };
}

export function screenAxes(pose, projection) {
    const pairs = [[0,1],[0,2],[1,2]];
    const visibleArea = ([i,j]) => Math.abs(dot(cross(pose.axes[i],pose.axes[j]),projection.toward));
    const [a,b] = pairs.sort((x,y)=>visibleArea(y)-visibleArea(x))[0];
    return Math.abs(dot(pose.axes[a],projection.right)) >= Math.abs(dot(pose.axes[b],projection.right)) ? [a,b] : [b,a];
}
export const dimKeys = ['width', 'depth', 'height'];
export const snapValue=(value,grid)=>grid?Math.round(value/grid)*grid:value;

export function resizeBox(object, pose, axes, signs, delta, centered, proportional, grid = 0) {
    const sizes = dimKeys.map(k => object[k]), next = sizes.slice();
    // The sides of an edge-mounted trap follow its walls, which can meet at an oblique angle.
    const [x, y, z] = pose.axes, normals = [cross(y,z), cross(z,x), cross(x,y)];
    const determinant = dot(x,normals[0]);
    axes.forEach((axis, i) => {
        if (!signs[i]) return;
        const displacement = dot(delta,normals[axis]) / determinant;
        // Snap the dragged edge. For an oblique corner trap, use its local travel instead.
        const edge=grid && Math.abs(determinant)>.999999
            ? dot(pose,pose.axes[axis])+sizes[axis]*(signs[i]+(axis===2?1:0))/2 : 0;
        const amount = snapValue(edge+displacement,grid)-edge;
        next[axis] = Math.max(0.01, sizes[axis] + amount * signs[i] * (centered ? 2 : 1));
    });
    if (proportional) {
        const ratios = axes.map(axis => next[axis] / sizes[axis]);
        const ratio = ratios.reduce((a, b) => Math.abs(a - 1) >= Math.abs(b - 1) ? a : b, 1);
        for (const axis of axes) next[axis] = Math.max(0.01, sizes[axis] * ratio);
    }
    let offset = point();
    axes.forEach((axis, i) => {
        const centerMove = centered ? 0 : signs[i] * (next[axis] - sizes[axis]) / 2;
        offset = add(offset, scale(pose.axes[axis], centerMove - (axis === 2 ? (next[axis] - sizes[axis]) / 2 : 0)));
    });
    return { patch: Object.fromEntries(dimKeys.map((k, i) => [k, next[i]])), offset };
}

export function snapTranslation({ projection, pose, object, delta, targets, faces = [], normal = projection.toward, grid = 0, disabled }) {
    if (disabled) return { delta, guides: [] };
    let adjusted = { ...delta };
    const guides = [], base = add(pose, delta), corners = object && !grid ? boxCorners({ ...pose, ...base }, object) : [];
    const tangent = projection.type==='3d' ? unit(cross(Math.abs(normal.z)>0.9?axisY:axisZ,normal)) : projection.right;
    const across = projection.type==='3d' ? unit(cross(normal,tangent)) : projection.up;
    for (const axis of [tangent, across]) {
        const center = dot(base, axis);
        if(grid){
            adjusted=add(adjusted,scale(axis,snapValue(center,grid)-center));
            continue;
        }
        const values = corners.map(p => dot(p, axis));
        const anchors = values.length ? [center, Math.min(...values), Math.max(...values)] : [center];
        let best = 7 / projection.pixels, shift = 0, guide;
        for (const target of targets) for (const value of anchors) {
            const change = dot(target, axis) - value;
            if (Math.abs(change) < best) { best = Math.abs(change); shift = change; guide = target; }
        }
        adjusted = add(adjusted, scale(axis, shift));
        if (guide) guides.push({ target: guide, axis });
    }
    if (object && !grid) {
        // Use perpendicular clearance to finite faces. Project the correction into
        // the drag plane so snapping to an inclined wall cannot alter hidden depth.
        let best = 6 / projection.pixels, contact;
        const translated = boxCorners({...pose,...add(pose,adjusted)},object);
        for (const face of faces) {
            const tangent=sub(face.normal,scale(normal,dot(face.normal,normal))),length=norm(tangent);
            if (length<0.15) continue;
            for (const corner of translated) {
                const gap=dot(sub(face.vertices[0],corner),face.normal);
                const foot=add(corner,scale(face.normal,gap)),shift=gap/length;
                if (Math.abs(shift)>=best || !containsPointOnFace(face,foot)) continue;
                best=Math.abs(shift);contact={offset:scale(tangent,shift/length),target:foot,axis:face.normal};
            }
        }
        if (contact) { adjusted=add(adjusted,contact.offset);guides.push(contact); }
    }
    return { delta: adjusted, guides };
}

export function snapAngle(angle, shift, alt, directions = []) {
    if (alt) return angle;
    if (shift) return Math.round(angle / 15) * 15;
    for (const direction of directions) {
        const parallel = direction + Math.round((angle - direction) / 90) * 90;
        if (Math.abs(parallel - angle) < 3) return parallel;
    }
    return angle;
}

export function axisDrag(projection, start, end, anchor, axis) {
    const a = projection.project(anchor), b = projection.project(add(anchor, axis)), dx = b.x - a.x, dy = b.y - a.y;
    const d = dx * dx + dy * dy;
    return d < 0.01 ? 0 : ((end.x - start.x) * dx + (end.y - start.y) * dy) / d;
}

export function openingFace(opening, geometry) {
    const wall = geometry.faces.find(f => f.id === opening.faceId);
    if (!wall) return null;
    const { origin, u, v } = wall.frame;
    const center = add(origin, add(scale(u, opening.u), scale(v, opening.v)));
    const vertices = [[-1,-1],[1,-1],[1,1],[-1,1]].map(([a,b]) =>
        add(center, add(scale(u, a * opening.width / 2), scale(v, b * opening.height / 2))));
    return { id: opening.id, center, vertices, normal: wall.normal, solidId: wall.solidId };
}
export function rotationDrag(center, a, b) {
    return deg(Math.atan2(center.y - b.y, b.x - center.x) - Math.atan2(center.y - a.y, a.x - center.x));
}
export function rotateAxes(axes,axis,degrees) {
    const c=Math.cos(rad(degrees)),s=Math.sin(rad(degrees));
    return axes.map(v=>add(add(scale(v,c),scale(cross(axis,v),s)),scale(axis,dot(axis,v)*(1-c))));
}
export const screenDistance = (p, q) => Math.hypot(p.x - q.x, p.y - q.y);
export const suitableForTilt = object => object.type === 'speaker' || ['panel', 'trap', 'diffuser', 'curtain', 'rug', 'exclusion'].includes(object.type);
export const circlePoint = (center, a, b, angle, radius) => add(center,
    add(scale(a, Math.cos(rad(angle)) * radius), scale(b, Math.sin(rad(angle)) * radius)));
