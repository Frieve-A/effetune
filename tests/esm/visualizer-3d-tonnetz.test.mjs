import assert from 'node:assert/strict';
import test from 'node:test';

import {
    FIELD_OF_VIEW, cameraBasis, createCamera, fitDistance, fitOffset, project, viewProjection
} from '../../js/visualizer/visualizer-3d-math.js';
import { Net, TonnetzContent, followNotes, readNotes } from '../../js/visualizer/visualizer-3d-tonnetz.js';

const KEYS = 88;

function stageOf(aspect) {
    const content = new TonnetzContent();
    content.colors = Array.from({ length: 12 }, () => [255, 255, 255]);
    content.arrange(100, aspect);
    const basis = cameraBasis(-20, 42);
    const distance = fitDistance(content.outline, basis, FIELD_OF_VIEW, aspect);
    const camera = createCamera(basis, fitOffset(content.outline, basis, FIELD_OF_VIEW, aspect, distance), distance, FIELD_OF_VIEW);
    return { content, camera, matrix: viewProjection(camera, aspect) };
}

test('edges join fifths and thirds, and faces are major and minor triads', () => {
    const net = new Net();
    net.lay(stageOf(1).matrix, [3, 2]);
    net.lay(stageOf(16 / 9).matrix);
    const { nodes, edges, edgeCount, faces, faceCount } = net;
    const interval = (from, to) => (nodes[to].note - nodes[from].note + 12) % 12;
    const list = (parts, count) => Array.from({ length: count }, (_, index) => parts.subarray(index * 4, index * 4 + 3));
    assert.deepEqual([...new Set(list(edges, edgeCount).map(([from, to]) => interval(from, to)))].sort((a, b) => a - b), [4, 7, 9]);
    const triads = new Set(list(faces, faceCount).map(([root, third, fifth]) => `${interval(root, third)} ${interval(root, fifth)}`));
    assert.deepEqual([...triads].sort(), ['3 7', '4 7']);
    assert.equal(new Set(nodes.map(({ note }) => note)).size, 12);
});

test('the net is listed from the middle outward and fills the frame', () => {
    for (const aspect of [21 / 9, 16 / 9, 1, 9 / 16]) {
        const { content: { net }, camera, matrix } = stageOf(aspect);
        net.lay(matrix);
        const { nodes } = net;
        nodes.slice(1).forEach((node, index) => assert.ok(node.distance >= nodes[index].distance));
        assert.ok(nodes.at(-1).distance > .8 && nodes.at(-1).distance <= 1);
        const places = nodes.map(({ x, z }) => project([x, .55, z], camera, aspect, 1));
        assert.ok(places.some(({ x }) => x < 0) && places.some(({ x }) => x > aspect), `${aspect} from side to side`);
        assert.ok(places.some(({ y }) => y > .95), `${aspect} to the bottom`);
    }
});

test('the net glides until every ball of the sounding chord is near the middle of the frame', () => {
    for (const aspect of [21 / 9, 16 / 9, 1, 9 / 16]) {
        const { content, camera, matrix } = stageOf(aspect);
        for (const chord of [[7, 11, 2], [8, 0, 3], [2, 5, 9, 0]]) {
            content.levels.fill(0);
            for (const note of chord) content.levels[note] = 1;
            content.place(matrix);
            for (let i = 0; i < 120; i++) {
                content.glide(1 / 60);
                content.place(matrix);
            }
            const { points, tones } = content;
            const lit = content.net.nodes.flatMap((_, index) => tones[index * 4 + 3] > .5 ? [index * 4] : []);
            assert.equal(lit.length, chord.length);
            for (const at of lit) {
                const { x, y } = project(points.subarray(at, at + 3), camera, aspect, 1);
                assert.ok(Math.abs(x / aspect - .5) < .4 && Math.abs(y - .5) < .4, `${chord} in ${aspect}`);
            }
        }
    }
});

test('a note takes the highest value of its octaves in the newest column', () => {
    const columns = 3;
    const plugin = {
        history: new Float32Array(columns * KEYS * 5), levelHistory: new Float32Array(columns * KEYS * 5), columnSerial: 2
    };
    const play = (column, note, strength, level) => {
        const index = (column * KEYS + note - 21) * 5 + 2;
        plugin.history[index] = strength;
        plugin.levelHistory[index] = level;
    };
    play(1, 60, .5, 1);
    play(1, 72, .5, .5);
    play(1, 64, 1, .75);
    play(0, 67, 1, 1);
    const notes = new Float32Array(12);
    assert.deepEqual([...readNotes(plugin, false, notes)], [.5, 0, 0, 0, .75, 0, 0, 0, 0, 0, 0, 0]);
    assert.deepEqual([...readNotes(plugin, true, notes)], [1, 0, 0, 0, .75, 0, 0, 0, 0, 0, 0, 0]);
    assert.ok(readNotes({ ...plugin, columnSerial: 0 }, true, notes).every(value => value === 0));
});

test('levels rise fast and fall slowly without passing their targets', () => {
    const levels = new Float32Array(12);
    const targets = new Float32Array(12).fill(1);
    followNotes(levels, targets, .05);
    const risen = levels[0];
    targets.fill(0);
    followNotes(levels, targets, .05);
    assert.ok(risen > .7 && risen < 1);
    assert.ok(levels[0] > risen * .7 && levels[0] < risen);
});
