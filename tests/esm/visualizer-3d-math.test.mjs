import assert from 'node:assert/strict';
import test from 'node:test';
import {
    FIELD_OF_VIEW, cameraBasis, createCamera, fitDistance, fitOffset, floorLevel, layoutSize, motionAngles, motionDistance,
    movedBasis, normalizeView, outlinePoints, place, project, sToU, tunnelOutline, tunnelPast, uToS, valueLength, viewProjection
} from '../../js/visualizer/visualizer-3d-math.js';
import { LAYOUTS_3D, LAYOUT_VIEWS } from '../../js/visualizer/visualizer-3d-types.js';

const ASPECTS = [16 / 9, 21 / 9, 1, 9 / 16];
const CLOSED = ['ring', 'tunnel', 'sphere'];
const dot = (a, b) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
const close = (actual, expected, tolerance = 1e-9) => {
    assert.equal(actual.length, expected.length);
    actual.forEach((value, i) => assert.ok(Math.abs(value - expected[i]) <= tolerance, `${actual} is not ${expected}`));
};
const at = (layout, s, t, ts = 4) => place(layout, s, t, layoutSize(layout, ts, 16 / 9));
const fittedCamera = (points, basis, aspect) => {
    const distance = fitDistance(points, basis, FIELD_OF_VIEW, aspect);
    return createCamera(basis, fitOffset(points, basis, FIELD_OF_VIEW, aspect, distance), distance, FIELD_OF_VIEW);
};

test('every layout keeps the left on negative x, unit normals, and the past behind the present', () => {
    for (const layout of LAYOUTS_3D) {
        const left = at(layout, .25, .2);
        const right = at(layout, .75, .2);
        assert.ok(left.position[0] < 0 && right.position[0] > 0, layout);
        close([-left.position[0], ...left.position.slice(1)], right.position);
        close([-left.normal[0], ...left.normal.slice(1)], right.normal);
        assert.ok(Math.abs(dot(left.normal, left.normal) - 1) < 1e-9);
    }
    for (const layout of ['flat', 'valley', 'tunnel']) assert.ok(at(layout, .5, 1).position[2] < at(layout, .5, 0).position[2]);
    assert.ok(Math.hypot(...at('ring', .5, 1).position) < Math.hypot(...at('ring', .5, 0).position));
    assert.ok(at('sphere', .5, 0).position[2] > .99);
    close(at('sphere', .3, 1).position, [0, 1, 0]);
});

test('values point up on the plane, inward in the valley and tunnel, and outward on the ring and sphere', () => {
    close(at('flat', .1, 0).normal, [0, 1, 0]);
    const valley = at('valley', 0, 0);
    assert.ok(valley.position[1] > at('valley', .5, 0).position[1]);
    assert.ok(valley.normal[0] > 0 && valley.normal[1] > 0);
    const ring = at('ring', .25, 0).normal;
    assert.ok(ring[0] < 0 && ring[1] > 0);
    for (const s of [0, .3, .5, .8]) {
        const tunnel = at('tunnel', s, 0);
        close(tunnel.normal.slice(0, 2), tunnel.position.slice(0, 2).map(value => -value));
        const sphere = at('sphere', s, .4);
        close(sphere.normal, sphere.position);
    }
    assert.equal(at('sphere', .5, 0).gain, 1);
    assert.ok(at('sphere', .5, .5).gain < 1 && at('sphere', .5, 1).gain < 1e-9);
});

test('a tunnel follows the frame, its values meet on the axis, and those of a long ring stand square to the edge', () => {
    for (const s of [0, .1, .3, .5, .8]) {
        const [mouth, end] = [0, 1].map(t => place('tunnel', s, t, { depth: 1, aspect: 2 }));
        const [x, y] = [mouth.position[0] / 2, mouth.position[1]].map(Math.abs);
        assert.ok(Math.max(x, y) < 1 + 1e-9 && Math.hypot(x, y) > 1 - 1e-9);
        assert.ok(Math.hypot(...end.position.slice(0, 2)) < .3 * Math.hypot(...mouth.position.slice(0, 2)));
        for (const { position, normal, gain } of [mouth, end]) {
            close([0, 1].map(axis => position[axis] + normal[axis] * gain), [0, 0]);
        }
        const [edge, next] = [s, s + 1e-6].map(along => place('ring', along, 0, { depth: .5, long: 2 }));
        assert.ok(Math.abs(Math.hypot(edge.position[0], edge.position[2] / 2) - 1) < 1e-9);
        assert.ok(Math.abs(dot(edge.normal, edge.normal) - 1) < 1e-9);
        assert.ok(Math.abs(dot(edge.normal, next.position.map((value, i) => value - edge.position[i]))) < 1e-9);
    }
});

test('closed layouts join without a seam in place and in mirrored data', () => {
    for (const layout of CLOSED) {
        close(at(layout, 0, .3).position, at(layout, 1, .3).position);
        close(at(layout, 0, .3).normal, at(layout, 1, .3).normal);
        assert.ok(Math.abs(sToU('mirror', layout, 0) - sToU('mirror', layout, 1)) < 1e-9);
        for (let i = 0; i < 1000; i++) {
            assert.ok(Math.abs(sToU('mirror', layout, i / 1000) - sToU('mirror', layout, (i + 1) / 1000)) < .01);
        }
        assert.equal(sToU('mirror', layout, .5), 0);
        assert.ok(Math.abs(sToU('mirror', layout, .3) - sToU('mirror', layout, .7)) < 1e-9);
    }
});

test('data positions survive the round trip through every wrap', () => {
    for (const layout of LAYOUTS_3D) for (const wrap of ['mirror', 'gap', 'cyclic']) {
        for (const u of [0, .2, .5, .9, 1]) {
            assert.ok(Math.abs(sToU(wrap, layout, uToS(wrap, layout, u)) - u) < 1e-9, `${layout} ${wrap} ${u}`);
        }
    }
    assert.equal(sToU('gap', 'ring', 0), null);
    assert.equal(sToU('gap', 'ring', 1), null);
    assert.equal(sToU('gap', 'flat', 0), 0);
});

test('the depth grows continuously from a thin slab and saturates within seconds, and tall frames go deeper', () => {
    for (const layout of ['flat', 'valley', 'ring', 'tunnel']) {
        const depth = ts => layoutSize(layout, ts, 1).depth;
        assert.ok(depth(0) > 0 && depth(0) < .1 * depth(10));
        assert.ok(depth(.01) - depth(0) < .02 * depth(10));
        assert.ok(depth(1) > depth(.5) && depth(5) > .95 * depth(10));
    }
    const [tall, square, wide, wider] = [9 / 16, 1, 16 / 9, 21 / 9].map(aspect => layoutSize('flat', 4, aspect));
    assert.ok(wider.width > wide.width && wide.width > square.width && square.width > tall.width);
    assert.ok(tall.depth > square.depth && square.depth === wide.depth);
});

test('the camera axes stay orthonormal, also straight from above', () => {
    for (const yaw of [-180, -30, 0, 75]) for (const elevation of [0, 28, 90]) {
        const { right, up, back } = cameraBasis(yaw, elevation);
        for (const axis of [right, up, back]) assert.ok(Math.abs(dot(axis, axis) - 1) < 1e-9);
        assert.ok(Math.abs(dot(right, up)) + Math.abs(dot(up, back)) + Math.abs(dot(back, right)) < 1e-9);
        close([right[1] * up[2] - right[2] * up[1], right[2] * up[0] - right[0] * up[2], right[0] * up[1] - right[1] * up[0]], back);
    }
    const top = cameraBasis(0, 90);
    close(top.right, [1, 0, 0]);
    close(top.up, [0, 0, -1]);
    assert.ok(cameraBasis(30, 0).back[0] > 0);
});

test('the fitted view shows every outline point in the middle and touches two opposite edges', () => {
    for (const layout of LAYOUTS_3D) for (const aspect of ASPECTS) {
        const { yaw, elevation } = LAYOUT_VIEWS[layout];
        const points = outlinePoints(layout, layoutSize(layout, 4, aspect), valueLength(layout, 100));
        for (const basis of [cameraBasis(yaw, elevation), cameraBasis(-30, 28), cameraBasis(0, 90)]) {
            const camera = fittedCamera(points, basis, aspect);
            const shown = points.map(point => project(point, camera, aspect, 1));
            assert.ok(shown.every(({ depth }) => depth > 0), layout);
            const spans = [shown.map(({ x }) => x / aspect), shown.map(({ y }) => y)].map(values => {
                const [low, high] = [Math.min(...values), Math.max(...values)];
                assert.ok(low > -1e-6 && high < 1 + 1e-6, layout);
                assert.ok(Math.abs(low + high - 1) < .01, `${layout} ${aspect} is off the middle`);
                return high - low;
            });
            assert.ok(Math.max(...spans) > .999, `${layout} ${aspect} leaves a margin`);
        }
    }
});

test('the present of the plane spans the frame, and that of the tunnel goes around just inside it', () => {
    for (const aspect of ASPECTS) {
        const size = layoutSize('flat', 4, aspect);
        const points = outlinePoints('flat', size, valueLength('flat', 100));
        const camera = fittedCamera(points, cameraBasis(0, LAYOUT_VIEWS.flat.elevation), aspect);
        const [left, right] = [0, 1].map(s => project(place('flat', s, 0, size).position, camera, aspect, 1).x / aspect);
        assert.ok(right - left > .7 && right - left < 1.1, `${aspect}: ${right - left}`);

        const tunnel = { ...layoutSize('tunnel', 4, aspect), aspect };
        const inside = fittedCamera(tunnelOutline(tunnel, tunnelPast(LAYOUT_VIEWS.tunnel)), cameraBasis(0, 0), aspect);
        const [mouth, end] = [0, 1].map(t => project(place('tunnel', .5, t, tunnel).position, inside, aspect, 1).y - .5);
        assert.ok(mouth > .45 && mouth < .48 && end < .1, `${aspect}: ${mouth} ${end}`);
        const signed = fittedCamera(tunnelOutline(tunnel, 0, -.3), cameraBasis(0, 0), aspect);
        const lowest = project([0, -1.3, tunnel.depth / 2], signed, aspect, 1).y - .5;
        assert.ok(Math.abs(lowest - mouth) < .02, `${aspect}: ${lowest}`);
    }
});

test('a moving view keeps one distance that fits every angle, and the sway keeps the picture level', () => {
    for (const aspect of ASPECTS) for (const motion of ['sway', 'rotate']) for (const elevation of [0, 28, 90]) {
        const points = outlinePoints('flat', layoutSize('flat', 4, aspect), valueLength('flat', 100));
        const view = { yaw: 0, elevation, motion };
        const distance = motionDistance(points, view, FIELD_OF_VIEW, aspect);
        for (let seconds = 0; seconds < 60; seconds++) {
            const basis = movedBasis(view, motionAngles(motion, seconds));
            assert.ok(fitDistance(points, basis, FIELD_OF_VIEW, aspect) < distance * 1.01);
            if (motion === 'sway') assert.ok(Math.abs(elevation === 90 ? basis.up[0] : basis.right[1]) < .01, `${elevation} at ${seconds} s rolls`);
        }
    }
});

test('the projection matrix agrees with the projected labels', () => {
    const camera = createCamera(cameraBasis(-30, 28), [.1, -.2], 4, FIELD_OF_VIEW);
    const point = [.4, .3, -.5];
    const matrix = viewProjection(camera, 16 / 9);
    const [x, y, z, w] = [0, 1, 2, 3].map(row => dot(point, [matrix[row], matrix[4 + row], matrix[8 + row]]) + matrix[12 + row]);
    const label = project(point, camera, 1600, 900);
    assert.ok(label.visible && Math.abs(z / w) < 1);
    close([(x / w + 1) * 800, (1 - y / w) * 450, w], [label.x, label.y, label.depth], 1e-3);
    assert.equal(project(createCamera(cameraBasis(-30, 28), [0, 0], 8, FIELD_OF_VIEW).eye, camera, 1600, 900).visible, false);
});

test('the floor lies under the lowest drawn point', () => {
    const floor = (layout, low, high = .4) => floorLevel(outlinePoints(layout, layoutSize(layout, 4, 1), high, low));
    assert.equal(floor('flat'), 0);
    assert.ok(Math.abs(floor('flat', -.4) + .4) < 1e-9);
    assert.ok(Math.abs(floor('tunnel') + 1) < 1e-9);
    assert.ok(floor('sphere', 0, 1) < -1);
});

test('view values wrap and stop, and the motion starts from the view without a jump', () => {
    assert.deepEqual(normalizeView(190, 95), { yaw: -170, elevation: 90 });
    assert.deepEqual(normalizeView(-190, -5), { yaw: 170, elevation: 0 });
    assert.deepEqual(normalizeView(180, 30), { yaw: 180, elevation: 30 });
    for (const motion of ['still', 'sway', 'rotate']) assert.deepEqual(motionAngles(motion, 0), { yaw: 0, elevation: 0 });
    assert.equal(motionAngles('rotate', 20).yaw, 2 * motionAngles('rotate', 10).yaw);
    for (let seconds = 0; seconds < 60; seconds++) {
        const { yaw, elevation } = motionAngles('sway', seconds);
        assert.ok(Math.abs(yaw) < 10 && elevation >= 0 && elevation < 5);
    }
});
