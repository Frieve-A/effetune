export const point = (x = 0, y = 0, z = 0) => ({ x, y, z });
export const newId = prefix => prefix + '-' + (crypto.randomUUID?.() ||
    Array.from(crypto.getRandomValues(new Uint8Array(16)), n => n.toString(16).padStart(2,'0')).join(''));
const degrees = radians => radians * 180 / Math.PI;

function roofPlane(id, a, b, height, rise = 0, run = 1) {
    return { id, x1: a[0], y1: a[1], x2: b[0], y2: b[1], height, slope: degrees(Math.atan2(rise, run)) };
}

export function boxSolid(id, role, width, depth, height, position = point()) {
    const vertices = [[0, 0], [width, 0], [width, depth], [0, depth]].map(([x, y], i) =>
        ({ id: 'v' + i, edgeId: 'wall' + i, x, y }));
    return { id, role, position, rotation: point(), vertices,
        tops: [roofPlane('roof0', [0, 0], [width, 0], height)] };
}

export function makeRoom(options = {}) {
    const { width = 4, depth = 5, height = 2.5, lowHeight = height, highHeight = height + 1,
        roof = 'flat', connected = false, type = 'living', construction = 'unknown' } = options;
    if (![width, depth, height, lowHeight, highHeight].every(n => Number.isFinite(n) && n > 0)) {
        throw new RangeError('Room dimensions must be positive');
    }
    const base = boxSolid('room', 'air', width, depth, height);
    const rise = highHeight - lowHeight;
    const slopes = [
        [[0, depth], [0, 0], width],
        [[width, 0], [width, depth], width],
        [[0, 0], [width, 0], depth],
        [[width, depth], [0, depth], depth]
    ];
    if (['shed', 'gable', 'hip', 'attic'].includes(roof)) {
        const count = roof === 'shed' ? 1 : roof === 'hip' ? 4 : 2;
        base.tops = slopes.slice(0, count).map(([a, b, span], i) => {
            const run = roof === 'shed' ? span : roof === 'attic' ? span / 4 : roof === 'hip' ? Math.min(width, depth) / 2 : span / 2;
            return roofPlane('roof' + i, a, b, lowHeight, rise, run);
        });
        if (roof === 'attic') base.tops.push(roofPlane('roof2', [0, 0], [width, 0], highHeight));
    }
    const room = { type, construction, clutter: 'normal', solids: [base], materials: {}, openings: [] };
    if (connected) {
        const wing = boxSolid('wing', 'air', width * 0.5, depth * 0.55, lowHeight, point(width, depth * 0.45));
        room.solids.push(wing);
        room.openings.push({ id: 'adjoining', faceId: 'wing/wall1', type: 'open', u: depth * 0.275,
            v: lowHeight * 0.45, width: depth * 0.48, height: lowHeight * 0.9 });
    }
    if (roof === 'beam' || roof === 'stage') appendSolid(room, roof);
    return room;
}

export function appendSolid(room, kind) {
    const main = room.solids.find(s => s.role === 'air');
    const xs = main.vertices.map(p => p.x), ys = main.vertices.map(p => p.y);
    const w = Math.max(...xs) - Math.min(...xs), d = Math.max(...ys) - Math.min(...ys);
    const h = Math.max(...main.tops.map(p => p.height));
    const presets = {
        beam: ['solid', w, 0.26, 0.3, 0, d / 2, h - 0.3],
        column: ['solid', 0.4, 0.4, h, w / 2, d / 2, 0],
        stage: ['solid', w * 0.7, d * 0.3, 0.25, w * 0.15, 0, 0],
        soffit: ['solid', w * 0.3, d, 0.35, 0, 0, h - 0.35],
        recess: ['air', 0.5, d * 0.4, h * 0.8, w, d / 3, 0],
        coffer: ['air', w * 0.6, d * 0.6, 0.5, w * 0.2, d * 0.2, h],
        dormer: ['air', w * 0.35, d * 0.3, h * 0.6, 0, d * 0.35, h * 0.65],
        air: ['air', w / 2, d / 2, h, w, 0, 0],
        solid: ['solid', w / 4, d / 4, h / 2, w / 2, d / 2, 0]
    };
    const [role, width, depth, height, x, y, z] = presets[kind] || presets.solid;
    let id = kind, i = 1;
    while (room.solids.some(s => s.id === id)) id = kind + (++i);
    const solid = boxSolid(id, role, width, depth, height,
        point(main.position.x + Math.min(...xs) + x, main.position.y + Math.min(...ys) + y, main.position.z + z));
    room.solids.push(solid);
    return id;
}
