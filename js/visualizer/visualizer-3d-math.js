// Placement, wrapping, and camera arithmetic of the 3D items. Right-handed: x right, y up, the past toward -z.
// Every layout is centered on the vertical axis through the origin, which is the pivot of the camera.

export const FIELD_OF_VIEW = 40;
const SWAY = 7; // Degrees to both sides.
const SWAY_RISE = 1.5; // Half the degrees that the sway climbs.

const TAU = Math.PI * 2;
const RADIANS = Math.PI / 180;
const CLOSED = new Set(['ring', 'tunnel', 'sphere']);

// World length of the value 1 at 100 % height.
const VALUE_LENGTHS = { flat: .8, valley: .8, ring: .5, tunnel: .45, sphere: .5 };

// [thinnest, deepest]: the extent of the history along z, or toward the center for the ring.
const DEPTHS = { flat: [.08, 2.4], valley: [.08, 2.4], ring: [.06, .92], tunnel: [.12, 8], sphere: [0, 0] };
const DEPTH_SECONDS = 1.5;

const VALLEY_RISE = .2;
const RING_TILT = 50 * RADIANS;
export const NOTE_GAP = .06; // The share of a closed layout between the last and the first note.
const TUNNEL_TAPER = .8; // The tunnel closes in on its past, which ends in a small spot.
const LABEL_ROOM = 1.05; // Around the mouth of the tunnel.
export const LABEL_SLOPE = .42; // How far labels in front sink per unit toward the viewer.
const SPHERE_FOLDS = 4;
const SPHERE_STRETCH = 1.2; // The most that the sphere rises to fill a tall frame.
const PAST_RISE = .75; // The share of the highest value that the camera expects at the end of the past.

const NEAR = .02;
const FAR = 100;

const set = (out, x, y, z) => { out[0] = x; out[1] = y; out[2] = z; };
export const dot = (a, b) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];

export const isOpen = layout => layout === 'flat' || layout === 'valley';

/** `long` for place(): in a tall frame the ring reaches into the depth, up to where it looks like a circle. */
export function ringLong({ layout, motion, elevation }, aspect) {
    if (layout !== 'ring' || motion === 'rotate') return 1;
    return Math.max(1, Math.min(1 / aspect, 1 / Math.sin(elevation * RADIANS)));
}

/** The flat and valley layouts are as wide as the frame. A tall one makes them narrower and deeper, which fills its height. */
export function layoutSize(layout, ts, aspect) {
    const ratio = Math.min(3, Math.max(.5, aspect));
    const tall = Math.min(1, ratio) ** 1.5;
    const [thinnest, longest] = DEPTHS[layout];
    const deepest = isOpen(layout) ? longest / tall : longest;
    return {
        width: 1.7 * Math.max(1, ratio) * tall,
        depth: deepest - (deepest - thinnest) * Math.exp(-ts / DEPTH_SECONDS)
    };
}

export const valueLength = (layout, heightPercent) => VALUE_LENGTHS[layout] * heightPercent / 100;

/**
 * Places the field point (s, t) in the world. A value v is drawn at position + normal * v * gain * valueLength.
 * `size` is layoutSize(). With an `aspect` in it, the tunnel is a rounded frame of these proportions, and its values point to its axis.
 * With `long` in it, the ring is an ellipse that reaches this much further along z.
 * 'sphere' covers the northern half only; the southern half is its mirror image in y. A tall `aspect` stretches it a little.
 */
export function place(layout, s, t, size, out = { position: [0, 0, 0], normal: [0, 0, 0], gain: 1 }) {
    const { position, normal } = out;
    out.gain = 1;
    if (isOpen(layout)) {
        const across = 2 * s - 1;
        const rise = layout === 'valley' ? VALLEY_RISE * size.width : 0;
        // Half the lean of the slope keeps the values of both sides from crossing in a narrow valley.
        const lean = 2 * rise * across / size.width;
        const length = Math.hypot(lean, 1);
        set(position, across * size.width / 2, rise * across * across, (.5 - t) * size.depth);
        set(normal, -lean / length, 1 / length, 0);
        return out;
    }
    // The middle of s faces the viewer, or the bottom of the tunnel, so that its left stays on the left.
    const angle = (s - .5) * TAU;
    const x = Math.sin(angle);
    const front = Math.cos(angle);
    if (layout === 'tunnel') {
        const wide = x * (size.aspect ?? 1);
        const corner = size.aspect ? (Math.abs(x) ** 3 + Math.abs(front) ** 3) ** (-1 / 3) : 1;
        const radius = corner * (1 - t * TUNNEL_TAPER);
        const length = Math.hypot(wide, front);
        out.gain = length * radius;
        set(position, wide * radius, -front * radius, (.5 - t) * size.depth);
        set(normal, -wide / length, front / length, 0);
    } else if (layout === 'ring') {
        const long = size.long ?? 1;
        const radius = 1 - t * size.depth;
        const outward = Math.cos(RING_TILT) / Math.hypot(x * long, front);
        set(position, x * radius, 0, front * radius * long);
        set(normal, x * long * outward, Math.sin(RING_TILT), front * outward);
    } else {
        const latitude = t * Math.PI / 2;
        const radius = Math.cos(latitude);
        // Values sink faster than the circles shrink, so that high ones keep apart near the poles.
        out.gain = radius * radius;
        const tall = Math.min(SPHERE_STRETCH, Math.max(1, 1 / (size.aspect ?? 1)));
        const upright = Math.sin(latitude) / tall;
        const length = Math.hypot(radius, upright);
        set(position, x * radius, Math.sin(latitude) * tall, front * radius);
        set(normal, x * radius / length, upright / length, front * radius / length);
    }
    return out;
}

/** How often the data and its mirror image go around a closed layout. */
export const foldsOf = layout => layout === 'sphere' ? SPHERE_FOLDS : 1;

/** The data position shown at s, or null inside the gap. */
export function sToU(wrap, layout, s) {
    if (!CLOSED.has(layout) || wrap === 'cyclic') return s;
    if (wrap === 'mirror') {
        const turn = (s - .5) * foldsOf(layout);
        return 2 * Math.abs(turn - Math.round(turn));
    }
    const u = (s - NOTE_GAP / 2) / (1 - NOTE_GAP);
    if (u < -1e-9 || u > 1 + 1e-9) return null;
    return Math.min(1, Math.max(0, u));
}

/** The place of u; of the mirrored places, the one nearest the front on the left. */
export function uToS(wrap, layout, u) {
    if (!CLOSED.has(layout) || wrap === 'cyclic') return u;
    if (wrap === 'mirror') return .5 - u / (2 * foldsOf(layout));
    return NOTE_GAP / 2 + u * (1 - NOTE_GAP);
}

/**
 * Points of the base and of the highest values that the camera has to frame, without the outermost edges.
 * `low` is the lowest drawn length (negative for signed values).
 */
export function outlinePoints(layout, size, high, low = 0) {
    const points = [];
    const open = isOpen(layout);
    const [first, last] = open ? [.03, .97] : [0, 1];
    const sSteps = 24;
    const tSteps = 6;
    for (let j = 0; j <= tSteps; j++) {
        const t = open ? .03 + .97 * j / tSteps : j / tSteps;
        const share = open ? 1 + (PAST_RISE - 1) * t : 1;
        for (let i = 0; i <= sSteps; i++) {
            const { position, normal, gain } = place(layout, first + (last - first) * i / sSteps, t, size);
            for (const length of [low, high * share]) {
                const point = position.map((value, axis) => value + normal[axis] * length * gain);
                points.push(point);
                if (layout === 'sphere') points.push([point[0], -point[1], point[2]]);
            }
        }
    }
    return points;
}

/** How much of the past of a tunnel has to be in the frame: none from its axis, and all of it from the side. */
export function tunnelPast({ yaw, elevation, motion }) {
    if (motion === 'rotate') return 1;
    return Math.min(1, 2 - 2 * Math.cos(yaw * RADIANS) * Math.cos(elevation * RADIANS));
}

/**
 * Points of a tunnel up to `past` for the camera. Its present goes around just inside the frame, with room for the labels
 * beyond the lowest drawn length `low`, which is negative for signed values and lies outside the mouth.
 */
export function tunnelOutline(size, past, low = 0) {
    const reach = (1 - low) * LABEL_ROOM;
    const points = [];
    for (let j = 0; j <= 4; j++) {
        for (let i = 0; i < 24; i++) {
            const [x, y, z] = place('tunnel', i / 24, past * j / 4, size).position;
            points.push([x * reach, y * reach, z]);
        }
    }
    return points;
}

export const floorLevel = points => points.reduce((lowest, point) => Math.min(lowest, point[1]), Infinity);

/** Axes of a camera that stands at `yaw` to the right and `elevation` above the pivot, in degrees. */
export function cameraBasis(yaw, elevation) {
    const sinYaw = Math.sin(yaw * RADIANS);
    const cosYaw = Math.cos(yaw * RADIANS);
    const sinElevation = Math.sin(elevation * RADIANS);
    const cosElevation = Math.cos(elevation * RADIANS);
    return {
        right: [cosYaw, 0, -sinYaw],
        up: [-sinElevation * sinYaw, cosElevation, -sinElevation * cosYaw],
        back: [cosElevation * sinYaw, sinElevation, cosElevation * cosYaw]
    };
}

// The field of view spans the shorter side.
function halfTangents(fov, aspect) {
    const short = Math.tan(fov * RADIANS / 2);
    return aspect > 1 ? [short * aspect, short] : [short, short / aspect];
}

// Distances of the two frame edges of one axis, measured along the axis at the depth of the pivot.
function edges(points, axis, back, tangent) {
    let high = -Infinity;
    let low = -Infinity;
    for (const point of points) {
        const across = dot(point, axis);
        const nearer = dot(point, back) * tangent;
        high = Math.max(high, nearer + across);
        low = Math.max(low, nearer - across);
    }
    return { high, low };
}

/** The shortest distance from the pivot that shows every point once the view is shifted by fitOffset(). */
export function fitDistance(points, basis, fov, aspect) {
    const [horizontal, vertical] = halfTangents(fov, aspect);
    const x = edges(points, basis.right, basis.back, horizontal);
    const y = edges(points, basis.up, basis.back, vertical);
    return Math.max((x.high + x.low) / (2 * horizontal), (y.high + y.low) / (2 * vertical));
}

/** The shift [right, up] that centers the points in the frame at `distance`. */
export function fitOffset(points, basis, fov, aspect, distance) {
    return halfTangents(fov, aspect).map((tangent, i) => {
        let span;
        // The margins are even once the frame is narrowed down to the points.
        for (let step = 0; step < 4; step++) {
            span = edges(points, i ? basis.up : basis.right, basis.back, tangent);
            tangent = (span.high + span.low) / (2 * distance);
        }
        return (span.high - span.low) / 2;
    });
}

export function createCamera(basis, offset, distance, fov) {
    const { right, up, back } = basis;
    return { ...basis, fov, eye: back.map((value, i) => value * distance + right[i] * offset[0] + up[i] * offset[1]) };
}

/** Item coordinates of a world point, in the units of `width` and `height`. */
export function project(point, camera, width, height) {
    const [horizontal, vertical] = halfTangents(camera.fov, width / height);
    const ray = [point[0] - camera.eye[0], point[1] - camera.eye[1], point[2] - camera.eye[2]];
    const depth = -dot(ray, camera.back);
    const x = width / 2 * (1 + dot(ray, camera.right) / (depth * horizontal));
    const y = height / 2 * (1 - dot(ray, camera.up) / (depth * vertical));
    return { x, y, depth, visible: depth > NEAR && x >= 0 && x <= width && y >= 0 && y <= height };
}

/** Column-major view-projection matrix that agrees with project(). */
export function viewProjection(camera, aspect, out = new Float32Array(16)) {
    const { right, up, back, eye } = camera;
    const [horizontal, vertical] = halfTangents(camera.fov, aspect);
    const zScale = (FAR + NEAR) / (NEAR - FAR);
    for (let axis = 0; axis < 3; axis++) {
        out[axis * 4] = right[axis] / horizontal;
        out[axis * 4 + 1] = up[axis] / vertical;
        out[axis * 4 + 2] = back[axis] * zScale;
        out[axis * 4 + 3] = -back[axis];
    }
    out[12] = -dot(right, eye) / horizontal;
    out[13] = -dot(up, eye) / vertical;
    out[14] = -dot(back, eye) * zScale + 2 * FAR * NEAR / (NEAR - FAR);
    out[15] = dot(back, eye);
    return out;
}

/** Keeps view values in range: the yaw wraps around and the elevation stops at the horizon and overhead. */
export function normalizeView(yaw, elevation) {
    return {
        yaw: Math.abs(yaw) <= 180 ? yaw : yaw - 360 * Math.round(yaw / 360),
        elevation: Math.min(90, Math.max(0, elevation))
    };
}

/** Degrees that the camera motion adds to the view `seconds` after it started; it never dips below the view. */
export function motionAngles(motion, seconds) {
    if (motion === 'rotate') return { yaw: seconds * 9, elevation: 0 };
    if (motion === 'sway') return { yaw: SWAY * Math.sin(seconds * .3), elevation: SWAY_RISE * (1 - Math.cos(seconds * .21)) };
    return { yaw: 0, elevation: 0 };
}

const MOTION_REACH = {
    still: [{ yaw: 0, elevation: 0 }],
    sway: [-SWAY, 0, SWAY].flatMap(yaw => [0, 2 * SWAY_RISE].map(elevation => ({ yaw, elevation }))),
    rotate: Array.from({ length: 36 }, (_, i) => ({ yaw: i * 10, elevation: 0 }))
};

/**
 * Axes of the camera during a motion that is `turn` degrees away from the view. Overhead, turning around the vertical
 * axis would only roll the picture, so that the sway leans to the sides of the camera instead.
 */
export function movedBasis({ yaw, elevation, motion }, turn) {
    const over = motion === 'sway' ? Math.min(1, Math.max(0, elevation / 45 - 1)) : 0;
    const basis = cameraBasis(yaw + turn.yaw * (1 - over), elevation + turn.elevation);
    const cos = Math.cos(turn.yaw * over * RADIANS);
    const sin = Math.sin(turn.yaw * over * RADIANS);
    const { right, back } = basis;
    basis.right = right.map((value, i) => value * cos - back[i] * sin);
    basis.back = back.map((value, i) => value * cos + right[i] * sin);
    return basis;
}

/** One distance from which the motion of the view never takes a point out of a frame centered by fitOffset(). */
export function motionDistance(points, view, fov, aspect) {
    return Math.max(...MOTION_REACH[view.motion].map(turn => fitDistance(points, movedBasis(view, turn), fov, aspect)));
}
