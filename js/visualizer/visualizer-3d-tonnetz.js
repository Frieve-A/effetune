// Tonnetz 3D: fifths run across, major and minor thirds run diagonally, so every triad is a triangle.
import { PlacedContent } from './visualizer-3d-field.js';
import { SCENE_GLSL, instanceArray, paintOf } from './visualizer-gl-parts.js';
import { HALT, KEYS, LOWEST_KEY } from './visualizer-3d-feeds.js';

// Radius around the middle that the camera keeps in view, in steps of the net. A wide frame has room on its sides.
const STAGE = { wide: 1.4, tall: 2 };
const REACH = 10; // Radius of the net where the frame does not end it earlier.
const OUTSIDE = 1.25; // Where the net has faded out, in halves of the frame.
const LIMIT = 96;
const BASE = .55; // Height of the silent net above the floor.
const RADIUS = { silent: .08, loud: .21 };
const RISE = 1;
const ROW = Math.sqrt(3) / 2;
const HOME = [.5, -ROW / 3]; // The middle of the C major triad.
const PULL = 6.5; // How fast the net glides to bring what sounds to the middle.
const MOVE = .05; // Seconds that the light takes to the place of the next chord.
const RINGS = 7;
const TURN = 24;
const SIDES = 10;
const ATTACK = .035; // Seconds.
const RELEASE = .22;
// Steps to the right and up from a point to the others that an edge or a face joins it with.
const EDGES = [[1, 0], [0, 1], [-1, 1]];
const FACES = [[0, 1, 1, 0], [1, -1, 1, 0]]; // The third, and the fifth.

const smoothstep = (from, to, value) => {
    const share = Math.min(1, Math.max(0, (value - from) / (to - from)));
    return share * share * (3 - 2 * share);
};

/** The note of a point of the net: a fifth to the right, a major third up to the right, a minor third down to the right. */
const noteAt = (column, row) => ((column * 7 + row * 4) % 12 + 12) % 12;

/** Unique among the points of a frame, which spans fewer than LIMIT rows. */
const keyOf = (column, row) => column * LIMIT + row;

/** The points of the endless net that are within a frame, and what joins them. */
export class Net {
    constructor() {
        this.nodes = []; // From the middle outward.
        this.pool = []; // Objects for the nodes, which every frame uses again.
        this.indexes = new Map();
        this.edges = new Float32Array(LIMIT * EDGES.length * 4); // Two indexes of nodes in every four numbers.
        this.faces = new Float32Array(LIMIT * FACES.length * 4); // The root, third, and fifth of a triad.
    }

    /**
     * Takes the points that `matrix`, the view-projection, puts in the frame or a little outside of it.
     * The place `focus` on the net is at the origin.
     */
    lay(matrix, [middle, front] = HOME) {
        const { nodes, pool, indexes } = this;
        const clip = (axis, x, z) => matrix[axis] * x + matrix[axis + 4] * BASE + matrix[axis + 8] * z + matrix[axis + 12];
        nodes.length = 0;
        for (let row = Math.ceil((-front - REACH) / ROW); row <= (REACH - front) / ROW; row++) {
            for (let column = Math.ceil(middle - row / 2 - REACH); column <= middle - row / 2 + REACH; column++) {
                const x = column + row / 2 - middle;
                const z = -row * ROW - front;
                const depth = clip(3, x, z);
                if (depth < .1) continue;
                const across = Math.abs(clip(0, x, z)) / depth / OUTSIDE;
                const upward = Math.abs(clip(1, x, z)) / depth / OUTSIDE;
                const distance = Math.cbrt(across ** 3 + upward ** 3 + (Math.hypot(x, z) / REACH) ** 3);
                if (distance >= 1) continue;
                const node = pool[nodes.length] ||= {};
                node.x = x;
                node.z = z;
                node.column = column;
                node.row = row;
                node.distance = distance;
                node.note = noteAt(column, row);
                nodes.push(node);
            }
        }
        nodes.sort((a, b) => a.distance - b.distance);
        if (nodes.length > LIMIT) {
            const edge = nodes[LIMIT].distance;
            nodes.length = LIMIT;
            for (const node of nodes) node.distance /= edge;
        }
        indexes.clear();
        nodes.forEach(({ column, row }, index) => indexes.set(keyOf(column, row), index));
        this.edgeCount = this.join(EDGES, this.edges);
        this.faceCount = this.join(FACES, this.faces);
    }

    join(kinds, parts) {
        const { nodes, indexes } = this;
        let count = 0;
        for (const [right, up, nextRight = 0, nextUp = 0] of kinds) {
            nodes.forEach(({ column, row }, index) => {
                const second = indexes.get(keyOf(column + right, row + up));
                const third = indexes.get(keyOf(column + nextRight, row + nextUp));
                if (second === undefined || third === undefined) return;
                const at = count++ * 4;
                parts[at] = index;
                parts[at + 1] = second;
                parts[at + 2] = third;
            });
        }
        return count;
    }
}

/** The highest value of each of the 12 notes in the newest column of the note analysis. */
export function readNotes({ history, levelHistory, columnSerial }, midi, notes) {
    notes.fill(0);
    if (!columnSerial) return notes;
    const start = (columnSerial - 1) * KEYS * 5 % history.length;
    for (let i = 0; i < KEYS * 5; i++) {
        const strength = history[start + i];
        if (!strength) continue;
        const value = levelHistory[start + i] * (midi ? 1 : strength);
        const note = (LOWEST_KEY + Math.floor(i / 5)) % 12;
        if (value > notes[note]) notes[note] = value;
    }
    return notes;
}

/** Moves the levels toward their targets: fast up, and slower down. */
export function followNotes(levels, targets, seconds) {
    for (let note = 0; note < 12; note++) {
        const difference = targets[note] - levels[note];
        levels[note] += difference * (1 - Math.exp(-seconds / (difference > 0 ? ATTACK : RELEASE)));
    }
}

// The palettes are rather gray; light and glass need them pure.
function saturated(color) {
    const peak = Math.max(...color);
    const gray = Math.min(...color) * .6;
    return color.map(channel => (channel - gray) * peak / Math.max(peak - gray, 1));
}

// Mixtures of several hues are gray, so gray is taken out of them.
const PURE_GLSL = `
vec3 pure(vec3 color,float mixed) {
    float peak=brightest(color),gray=min(color.r,min(color.g,color.b))*mixed;
    return (color-gray)*peak/max(peak-gray,.01);
}`;
const SIDE_GLSL = `
uniform float uSide; // -1 for the reflection in the floor.
vec3 sided(vec3 p) { return vec3(p.x,p.y*uSide,p.z); }`;
const NET_GLSL = `${SCENE_GLSL}
uniform vec4 uNodes[${LIMIT}]; // Position, and how much of it shows.
uniform vec4 uTones[${LIMIT}]; // Color and level.
${SIDE_GLSL}
float shownAt(vec3 p) { return uSide<0.?.5*exp(-p.y):1.; }
vec4 ballAt(int i) { return vec4(sided(uNodes[i].xyz),mix(${RADIUS.silent},${RADIUS.loud},uTones[i].w)); }
// What joins the balls ends at their outlines, also where it comes toward the camera.
bool within(vec4 ball,vec3 e) { return length(cross(ball.xyz-uEye,e))<ball.w*.98; }`;
const NET_FRAGMENT = `${NET_GLSL}
in vec3 vPosition,vNormal,vColor; in float vLevel,vShown;
out vec4 outColor;
// Colored glass: it is bright where light enters, at its rim, and opposite of the light, where the light gathers.
vec3 glass(vec3 color,vec3 n,vec3 e) {
    float facing=min(abs(dot(n,e)),1.),light=dot(n,uLight);
    vec3 across=uLight-e*dot(uLight,e);
    float gathered=pow(max(-dot(n,across),0.)/max(length(across),1e-4),2.)*facing;
    float gloss=pow(max(dot(n,normalize(uLight+e)),0.),70.);
    // Details below the size of a pixel would sparkle.
    vec2 fine=mix(vec2(pow(1.-facing,2.5),gloss),vec2(.2,.03),smoothstep(.25,.8,fwidth(facing)));
    return color*(.14+.34*max(light,0.)+.55*gathered+.75*fine.x)+(color*.5+.5)*.55*fine.y;
}`;

// A spiral of strips from the point nearest to the camera to just behind the rim.
const NODE_VERTEX = `${NET_GLSL}
out vec3 vPosition,vNormal,vColor; out float vLevel,vShown;
void main() {
    vec4 node=uNodes[gl_InstanceID],tone=uTones[gl_InstanceID],ball=ballAt(gl_InstanceID);
    int at=(gl_VertexID>>1)+(gl_VertexID&1)*${TURN};
    float polar=clamp(float(at-${TURN})/float(${TURN * (RINGS - 1)}),0.,1.)*1.65,turn=float(at)*${(2 * Math.PI / TURN).toFixed(6)};
    vec3 front=normalize(uEye-ball.xyz);
    vec3 across=normalize(cross(abs(front.y)>.9?vec3(1.,0.,0.):vec3(0.,1.,0.),front)),up=cross(front,across);
    vNormal=front*cos(polar)+(across*cos(turn)+up*sin(turn))*sin(polar);
    vPosition=ball.xyz+vNormal*ball.w;
    vColor=tone.rgb; vLevel=tone.w; vShown=node.w*shownAt(node.xyz);
    gl_Position=toClip(vPosition);
}`;
// Dark glass in silence, and a lamp with a hot core when the note sounds.
const NODE_FRAGMENT = `${NET_FRAGMENT}
void main() {
    vec3 n=normalize(vNormal),e=normalize(uEye-vPosition);
    float facing=max(dot(n,e),0.),lamp=smoothstep(.04,.5,vLevel);
    if (uEmission>0.) {
        float light=.03+lamp*(.3*vLevel+2.2*vLevel*vLevel*pow(facing,5.));
        outColor=vec4(vColor*light,light)*vShown; return;
    }
    vec3 shaded=glass(vColor,sided(n),sided(e));
    vec3 burning=heated(vColor*(.45+.55*facing),lamp*(.5*facing+.5*vLevel*facing*facing*facing));
    outColor=vec4(mix(shaded,burning,lamp),1.)*vShown;
}`;

// The light of a ball flows into its tubes, which are wider there.
const TUBE_VERTEX = `${NET_GLSL}
layout(location=0) in vec4 aPart;
out vec3 vPosition,vNormal,vColor; out float vLevel,vShown,vNear,vEnd;
flat out vec4 vFrom,vTo;
void main() {
    int a=int(aPart.x),b=int(aPart.y);
    float end=float(gl_VertexID&1),turn=float(gl_VertexID>>1)*${(2 * Math.PI / SIDES).toFixed(6)};
    vec4 node=mix(uNodes[a],uNodes[b],end),tone=mix(uTones[a],uTones[b],end);
    vLevel=min(uTones[a].w,uTones[b].w); vNear=tone.w; vFrom=ballAt(a); vTo=ballAt(b);
    vec3 along=normalize(vTo.xyz-vFrom.xyz),side=normalize(cross(along,vec3(0.,1.,0.)));
    vNormal=side*cos(turn)+cross(side,along)*sin(turn);
    vPosition=sided(node.xyz)+vNormal*(.011+.02*vNear*vNear+.022*vLevel);
    vColor=tone.rgb; vShown=node.w*shownAt(node.xyz); vEnd=end;
    gl_Position=toClip(vPosition);
}`;
const TUBE_FRAGMENT = `${NET_FRAGMENT}${PURE_GLSL}
in float vNear,vEnd; // Level of the closer end, whose light enters the tube, and the place between the ends.
flat in vec4 vFrom,vTo;
void main() {
    vec3 n=normalize(vNormal),e=normalize(uEye-vPosition);
    float facing=max(dot(n,e),0.),lamp=smoothstep(.04,.5,vLevel),flow=vNear*vNear;
    vec3 tint=pure(vColor,2.4*vEnd*(1.-vEnd));
    vec3 shaded=glass(mix(tint,uInk,.3),sided(n),sided(e))*1.2+tint*flow*(.3+.7*facing);
    if (within(vFrom,e)||within(vTo,e)) discard;
    if (uEmission>0.) { float light=.02+.45*flow*vNear+lamp*(.15+.6*vLevel); outColor=vec4(tint*light,light)*vShown; return; }
    outColor=vec4(mix(shaded,heated(tint*(.55+.45*facing),.5+.42*vLevel*pow(facing,3.)),lamp),1.)*vShown;
}`;

const FACE_VERTEX = `${NET_GLSL}
layout(location=0) in vec4 aPart;
out vec3 vPosition,vWeight; out float vLevel,vShown;
flat out ivec3 vPart;
void main() {
    vPart=ivec3(aPart.xyz);
    vWeight=vec3(gl_VertexID==0,gl_VertexID==1,gl_VertexID==2);
    vLevel=min(uTones[vPart.x].w,min(uTones[vPart.y].w,uTones[vPart.z].w));
    vec4 node=uNodes[vPart[gl_VertexID]];
    vPosition=sided(node.xyz); vShown=node.w*shownAt(node.xyz);
    gl_Position=toClip(vPosition);
}`;
// A plate of light, brightest along its sides.
const FACE_FRAGMENT = `${NET_GLSL}${PURE_GLSL}
in vec3 vPosition,vWeight; in float vLevel,vShown;
flat in ivec3 vPart;
out vec4 outColor;
void main() {
    vec3 e=normalize(uEye-vPosition);
    if (within(ballAt(vPart.x),e)||within(ballAt(vPart.y),e)||within(ballAt(vPart.z),e)) discard;
    // The corners keep their colors, and the root colors the middle.
    vec3 share=vWeight*vWeight*vWeight+vec3(.4,0.,0.); share/=share.x+share.y+share.z;
    vec3 color=uTones[vPart.x].rgb*share.x+uTones[vPart.y].rgb*share.y+uTones[vPart.z].rgb*share.z;
    color=pure(color,1.6*(1.-max(share.x,max(share.y,share.z))));
    float lamp=smoothstep(.04,.5,vLevel),side=1.-3.*min(vWeight.x,min(vWeight.y,vWeight.z)); side*=side;
    if (uEmission>0.) { outColor=vec4(color,1.)*lamp*vLevel*(.14+.3*side)*vShown; return; }
    outColor=vec4(heated(color,.5)*mix(.75,1.,side),1.)*mix(.025,.72+.25*side,lamp)*vShown;
}`;

export class TonnetzContent extends PlacedContent {
    constructor() {
        super();
        this.net = new Net();
        this.targets = new Float32Array(12);
        this.levels = new Float32Array(12);
        this.points = new Float32Array(LIMIT * 4);
        this.tones = new Float32Array(LIMIT * 4);
        this.focus = [...HOME];
        this.drift = [0, 0];
        this.chord = [...HOME]; // The place on the net around which the notes sound in full.
        this.nearest = new Array(12);
        this.gathered = {};
        this.best = {};
        this.layout = 'flat';
        this.size = { width: 6, depth: 6 };
        this.floorLevel = 0;
    }

    setup(plugin) {
        plugin.setParameters({ ts: 10 });
    }

    create(stage, scope) {
        super.create(stage, scope);
        this.tubes = instanceArray(stage.gl, scope, LIMIT * EDGES.length);
        this.faces = instanceArray(stage.gl, scope, LIMIT * FACES.length);
    }

    update(item, analyzer, time, aspect) {
        this.arrange(item.params.height, aspect);
        this.glide(this.listen(analyzer, time));
        const { source, colorAt } = paintOf(item.palette, time, position => 60 + Math.round(position * 11));
        this.colors = Array.from(this.levels, (level, note) => saturated(colorAt(source === 1 ? level : note / 11)));
    }

    // The camera shows the stage of the chord, silent or raised, and the net goes on around it.
    arrange(height, aspect) {
        if (this.height === height && this.aspect === aspect) return;
        this.height = height;
        this.aspect = aspect;
        this.rise = RISE * height / 100;
        const radius = STAGE.tall + (STAGE.wide - STAGE.tall) * smoothstep(1, 1.6, aspect);
        this.outline = [BASE, BASE + this.rise + RADIUS.loud].flatMap(y => Array.from({ length: 24 }, (_, i) => {
            const turn = i * Math.PI / 12;
            return [radius * Math.cos(turn), y, radius * Math.sin(turn)];
        }));
    }

    place(matrix) {
        this.net.lay(matrix, this.focus);
        this.net.nodes.forEach(({ x, z, note, distance }, index) => {
            // A note repeats every three steps. Only the one in the chord sounds in full, the others are echoes.
            const away = Math.hypot(x + this.focus[0] - this.chord[0], z + this.focus[1] - this.chord[1]);
            const level = this.levels[note] * (1 - .85 * smoothstep(1.4, 2.2, away));
            const shown = 1 - smoothstep(.55 + .4 * level, 1, distance);
            const [red, green, blue] = this.colors[note];
            this.points.set([x, BASE + this.rise * level, z, shown], index * 4);
            this.tones.set([red / 255, green / 255, blue / 255, level], index * 4);
        });
    }

    listen({ plugin, sourceKind }, time) {
        const position = plugin.columnSerial + plugin.columnPhase;
        if (position !== this.position) this.moved = time;
        this.position = position;
        readNotes(plugin, sourceKind === 'midi', this.targets);
        if (time - this.moved > HALT) this.targets.fill(0);
        const passed = time - this.time;
        this.time = time;
        if (passed >= 0 && passed < 1) {
            followNotes(this.levels, this.targets, passed);
            return Math.min(passed, .1);
        }
        this.levels.set(this.targets);
        return 0;
    }

    // The place where what sounds is the closest together, and not far away, glides to the middle of the picture.
    glide(seconds) {
        const { drift, focus, chord, gathered, best } = this;
        best.cost = Infinity;
        for (const node of this.net.nodes) {
            if (Math.hypot(node.x, node.z) < 2.5 && this.gather(node).cost < best.cost) Object.assign(best, gathered);
        }
        const heard = best.cost < Infinity;
        for (let axis = 0; axis < 2; axis++) {
            const away = heard ? best[axis ? 'z' : 'x'] : 0;
            if (heard) chord[axis] += (focus[axis] + away - chord[axis]) * (1 - Math.exp(-seconds / MOVE));
            drift[axis] += (away * PULL - 2 * drift[axis]) * PULL * seconds;
            focus[axis] += drift[axis] * seconds;
        }
    }

    // The middle of the sounding notes, each at its place nearest to a node. They cost more the wider and the farther they are.
    gather({ x: fromX, z: fromZ }) {
        const { levels, gathered, nearest } = this;
        nearest.fill(null);
        for (const node of this.net.nodes) {
            const other = nearest[node.note];
            if (!other || Math.hypot(node.x - fromX, node.z - fromZ) < Math.hypot(other.x - fromX, other.z - fromZ)) {
                nearest[node.note] = node;
            }
        }
        let total = 0;
        let across = 0;
        let along = 0;
        let square = 0;
        for (let note = 0; note < 12; note++) {
            const weight = smoothstep(.1, .5, levels[note]);
            if (!weight || !nearest[note]) continue;
            const { x, z } = nearest[note];
            total += weight;
            across += weight * x;
            along += weight * z;
            square += weight * (x * x + z * z);
        }
        gathered.x = across / total;
        gathered.z = along / total;
        gathered.cost = total ? square / total - .9 * (gathered.x ** 2 + gathered.z ** 2) : Infinity;
        return gathered;
    }

    gridKey() {
        return 'net';
    }

    gridLines() {
        return [0, 2].flatMap(kind => Array.from({ length: 13 }, (_, i) => [kind, i / 12, .7, 1]));
    }

    prepare(view, item) {
        super.prepare(view, item);
        this.camera = view.camera;
        this.place(view.values);
        const { gl } = view.stage;
        for (const [{ buffer }, parts] of [[this.tubes, this.net.edges], [this.faces, this.net.faces]]) {
            gl.bindBuffer(gl.ARRAY_BUFFER, buffer);
            gl.bufferSubData(gl.ARRAY_BUFFER, 0, parts);
        }
    }

    draw(view, item) {
        if (item.params.floor === 'mirror' && view.pass === 'scene') this.drawNet(view, -1);
        super.draw(view, item);
        this.drawNet(view, 1);
    }

    drawNet(view, side) {
        const { gl } = view.stage;
        const { nodes, edgeCount, faceCount } = this.net;
        const use = (...program) => {
            const uniforms = this.use(view, ...program);
            gl.uniform4fv(uniforms.uNodes, this.points);
            gl.uniform4fv(uniforms.uTones, this.tones);
            gl.uniform1f(uniforms.uSide, side);
        };
        use('tonnetz-node', NODE_VERTEX, NODE_FRAGMENT, 'opaque');
        gl.drawArraysInstanced(gl.TRIANGLE_STRIP, 0, TURN * RINGS * 2, nodes.length);
        use('tonnetz-tube', TUBE_VERTEX, TUBE_FRAGMENT, 'opaque', this.tubes.array);
        gl.drawArraysInstanced(gl.TRIANGLE_STRIP, 0, (SIDES + 1) * 2, edgeCount);
        use('tonnetz-face', FACE_VERTEX, FACE_FRAGMENT, 'translucent', this.faces.array);
        gl.drawArraysInstanced(gl.TRIANGLES, 0, 3, faceCount);
    }

    // The names of sounding notes come first, because of two that overlap the first stays.
    // A silent name is left out also when its ball is hidden: it would crowd the name of the ball in front.
    labels() {
        const names = window.NoteSpectrogramPlugin.noteNamesForKey();
        const { points, tones } = this;
        const labels = [];
        this.net.nodes.forEach(({ note }, index) => {
            const at = index * 4;
            const light = smoothstep(.04, .5, tones[at + 3]);
            if (points[at + 3] <= .4 || light <= .5 && this.covers(points[at], points[at + 1], points[at + 2])) return;
            const position = this.besideBall(index);
            if (!this.covers(...position)) labels.push({ text: names[note], position, light });
        });
        return labels.sort((a, b) => b.light - a.light);
    }

    // A name stands above its ball, or on the side that faces away from the light of the chord.
    besideBall(index) {
        const { points, tones, camera: { right, up } } = this;
        const at = index * 4;
        let across = 0;
        let above = .15;
        for (let other = 0; other < this.net.nodes.length * 4; other += 4) {
            if (!tones[other + 3]) continue;
            const x = points[at] - points[other];
            const y = points[at + 1] - points[other + 1];
            const z = points[at + 2] - points[other + 2];
            const light = tones[other + 3] ** 2 * Math.exp(-x * x - z * z);
            across += (x * right[0] + y * right[1] + z * right[2]) * light;
            above += (x * up[0] + y * up[1] + z * up[2]) * light;
        }
        const share = (this.radiusOf(index) + .08) / Math.hypot(across, above);
        return right.map((value, i) => points[at + i] + (value * across + up[i] * above) * share);
    }

    radiusOf(index) {
        return RADIUS.silent + (RADIUS.loud - RADIUS.silent) * this.tones[index * 4 + 3];
    }

    // Whether a nearer ball hides a position: its name would seem to belong to that ball.
    covers(x, y, z) {
        const { points, camera: { eye } } = this;
        const length = Math.hypot(x - eye[0], y - eye[1], z - eye[2]);
        for (let index = 0; index < this.net.nodes.length; index++) {
            const ballX = points[index * 4] - eye[0];
            const ballY = points[index * 4 + 1] - eye[1];
            const ballZ = points[index * 4 + 2] - eye[2];
            const depth = (ballX * (x - eye[0]) + ballY * (y - eye[1]) + ballZ * (z - eye[2])) / length;
            if (depth < length - .1 &&
                ballX * ballX + ballY * ballY + ballZ * ballZ - depth * depth < (this.radiusOf(index) + .05) ** 2) return true;
        }
        return false;
    }
}
