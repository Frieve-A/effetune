// Chroma 3D: the spectrum along a spiral of octaves, on which a note stands at the same angle in every octave.
// Positions along the path are in octaves from the lowest C.
import {
    SCENE_GLSL, PALETTE_GLSL, FLIP_GLSL, STROKE_VERTEX, STROKE_FRAGMENT, BOX_VERTEX, PaletteTexture, useField, paintOf
} from './visualizer-gl-parts.js';
import { HALT } from './visualizer-3d-feeds.js';

const NOTES = ['C', 'C#', 'D', 'D#', 'E', 'F', 'F#', 'G', 'G#', 'A', 'A#', 'B'];
const OCTAVE_LIMIT = 9;
const STEPS = 96; // Points of an octave, eight for each note.
const HALF_NOTE = STEPS / 24;
const SPARE = 4; // Octaves that the path goes on beyond both ends, for the lines that cross it.
const POINTS = OCTAVE_LIMIT * STEPS + 1;
const PATH_POINTS = (OCTAVE_LIMIT + SPARE * 2) * STEPS + 2;

const FALL = .7; // Seconds in which the highest value falls to 0.
const FOLLOW = .035; // Seconds in which a value covers most of a step, longer than a displayed frame.
const RANGE = 36; // Decibels below the loudest note that the values span.
// Keeps weak sounds low and dark, so that the main notes stand out. 0 and 1 stay, and so does the order.
const contrast = level => 2.5 * level ** 3 / (1 + 1.5 * level ** 3);

const TOWER = { rise: .42, tilt: 62 * Math.PI / 180, foot: .14, rim: 1.3 };
const REFLECTION = .35; // Depth of the reflection that the picture keeps in view.
const DISC = { inner: .2, pitch: .26, rim: 1.13 };

/** The path at `x`: its position, and the direction in which the values rise from it. */
function pathAt({ flat, pitch, octaves }, x) {
    const sin = Math.sin(x * 2 * Math.PI);
    const cos = -Math.cos(x * 2 * Math.PI);
    if (flat) {
        const radius = 1 - pitch * (octaves - x);
        return { position: [sin * radius, 0, cos * radius], rise: [0, 1, 0] };
    }
    const out = Math.cos(TOWER.tilt);
    return { position: [sin, pitch * (x - octaves / 2), cos], rise: [sin * out, Math.sin(TOWER.tilt), cos * out] };
}

const PATH_GLSL = `${SCENE_GLSL}${PALETTE_GLSL}${FLIP_GLSL}
uniform sampler2D uPlacement,uHistory; // Positions of the path above the directions of its values; the values above the highest one of each note.
uniform vec4 uField[4];
#define uOctaves uField[0].x
#define uLength uField[0].y  // Of the value 1.
#define uTurns uField[0].z   // Octaves that share the palette.
#define uSource uField[0].w
#define uFoot uField[1].x    // Octaves that the pillars go on below the path, and above it.
#define uCrown uField[1].y
#define uRim uField[1].z     // Radius of the labels.
struct Place { vec3 position,along,rise; };
// Shares are taken from the same floor() as the index: next to a whole number, fract() may disagree with it.
Place pathAt(float x) {
    float at=(x+${SPARE}.)*${STEPS}.,cell=floor(at),f=at-cell; ivec2 i=ivec2(int(cell),0),n=i+ivec2(1,0),down=ivec2(0,1);
    vec3 a=texelFetch(uPlacement,i,0).xyz,b=texelFetch(uPlacement,n,0).xyz;
    return Place(mix(a,b,f),normalize(b-a),normalize(mix(texelFetch(uPlacement,i+down,0).xyz,texelFetch(uPlacement,n+down,0).xyz,f)));
}
float pointAt(int i) { return i<0||i>int(uOctaves)*${STEPS}?0.:texelFetch(uHistory,ivec2(i,0),0).x; }
float noteAt(int octave,int note) { return octave<0||octave>=int(uOctaves)?0.:texelFetch(uHistory,ivec2(octave*12+note,1),0).x; }
float highestAt(int note) { float highest=0.; for (int i=0;i<int(uOctaves);i++) highest=max(highest,noteAt(i,note)); return highest; }
// A cubic B-spline: smooth along the path, and never beyond the points.
float valueAt(float x) {
    float at=x*${STEPS}.+${HALF_NOTE}.,cell=floor(at),f=at-cell,g=1.-f; int i=int(cell);
    return dot(vec4(pointAt(i-1),pointAt(i),pointAt(i+1),pointAt(i+2)),vec4(g*g*g,4.+f*f*(3.*f-6.),4.+g*g*(3.*g-6.),f*f*f))/6.;
}
// The top fades away without an edge.
float crownAt(float x) { return clamp((uOctaves+uCrown-x)/(uCrown+.5),0.,1.); }
float seenAt(vec3 p) { return shownAt(p)*nearFade(distance(p,uEye)); }
// 1 for the side that faces the camera; the far side sinks into the dark.
float nearness(vec3 p) {
    float level=length(uEye.xz),far=1.-smoothstep(-1.1,.9,dot(p.xz,uEye.xz)/max(level,1e-4));
    return 1.-far*level/length(uEye);
}`;
const PATH_FRAGMENT = `${PATH_GLSL}
out vec4 outColor;
// What is silent keeps the color of the grid with a breath of its own.
vec3 toneOf(float x,float value) {
    vec3 color=paintOf(uSource,uTurns==1.?fract(x):clamp(x/uTurns,0.,1.),value,0.);
    return mix(mix(uInk,color,uSource==0.?.8:0.),color,smoothstep(.02,.2,value));
}
// The far side sinks into a deeper color of the same hue.
vec3 sunk(vec3 color,float near) { return mix(.85*color*color/max(max(color.r,color.g),max(color.b,.01)),color,near); }`;

const STROKE = `${PATH_GLSL}${STROKE_VERTEX}
out float vX,vLevel,vShown,vNear;
void stroke(vec3 p,vec3 along,float x,float level,float width,float opacity) {
    vX=x; vLevel=level; vNear=nearness(p); p=flipped(p); vShown=opacity*seenAt(p);
    gl_Position=strokeAt(p,turned(along),width*mix(.7,1.,vNear),float(gl_VertexID&1)*2.-1.);
}`;
const GLOW = `${PATH_FRAGMENT}${STROKE_FRAGMENT}
in float vX,vLevel,vShown,vNear;
void main() {
    float cover=strokeCover()*vShown*mix(.75,1.,vNear);
    vec3 color=toneOf(vX,vLevel);
    if (uEmission>0.) {
        float light=(.12+.6*vLevel*vLevel)*mix(.3,1.,vNear);
        outColor=vec4(color*light,light)*cover;
    } else outColor=vec4(heated(sunk(color,vNear),.75*vLevel*vLevel*vNear*strokeCore()),1.)*cover;
}`;
// A thin line in silence, a beam with a bright core and clear sides when its note sounds.
const BEAM = `${PATH_FRAGMENT}${STROKE_FRAGMENT}
in float vX,vLevel,vShown,vNear;
void main() {
    float across=abs(vStroke.x)/vStroke.y,core=1.-smoothstep(.08,.34,across),soft=smoothstep(0.,.12,vLevel);
    float cover=strokeCover()*vShown*mix(.75,1.,vNear)*mix(1.,mix(.5*pow(max(1.-across,0.),1.5),1.,core),soft);
    vec3 color=toneOf(vX,vLevel);
    if (uEmission>0.) {
        float light=(.06+1.1*vLevel*vLevel)*mix(.3,1.,vNear);
        outColor=vec4(color*light,light)*cover;
    } else outColor=vec4(heated(sunk(color,vNear),.9*vLevel*vLevel*vNear*core),1.)*cover;
}`;
// The path itself, or the line through the ends of the values.
const CURVE_VERTEX = `${STROKE}
uniform float uColumns,uRaised;
vec3 curveAt(float x) { Place place=pathAt(x); return place.position+place.rise*uLength*uRaised*valueAt(x); }
void main() {
    float x=float(gl_VertexID>>1)/uColumns*uOctaves-.5/12.,value=valueAt(x);
    stroke(curveAt(x),curveAt(x+.001)-curveAt(x-.001),x,value,mix(1.6+1.2*value,1.4+2.2*value,uRaised),mix(1.,smoothstep(.0,.06,value),uRaised));
}`;
// One line through all octaves of a note. It lights up around its sounding octaves and joins them.
const PILLAR_VERTEX = `${STROKE}
uniform float uColumns;
void main() {
    float note=float(gl_InstanceID)/12.,x=mix(-uFoot,uOctaves+uCrown,float(gl_VertexID>>1)/uColumns),at=x-note,f=at-floor(at);
    int octave=int(floor(at));
    vec3 low=pathAt(float(octave)+note).position,high=pathAt(float(octave)+note+1.).position;
    float a=noteAt(octave,gl_InstanceID),b=noteAt(octave+1,gl_InstanceID);
    float level=max(max(min(a,b),.7*highestAt(gl_InstanceID)),max(a*pow(1.-f,3.),b*pow(f,3.)));
    stroke(mix(low,high,f),(high-low)*.01,uTurns==1.?note:x,level*crownAt(x),1.2+10.*level+8.*level*level,.8*crownAt(x));
}`;
// Rings on the floor, and a ray to the name of each note. They shine where the pillars of sounding notes stand.
const FLOOR_VERTEX = `${STROKE}
uniform float uColumns;
void main() {
    float along=float(gl_VertexID>>1)/uColumns,ring=float(gl_InstanceID-12),radius=mix(1.,uRim-.09,ring),turn=along;
    int note=gl_InstanceID;
    if (ring<0.) { radius=mix(.62,uRim-.09,along); turn=float(note)/12.; }
    else note=int(along*12.+.5)%12;
    float off=ring<0.?abs(radius-1.)*2.4:abs(along*12.-floor(along*12.+.5))*1.6+ring*.5;
    vec3 across=vec3(sin(turn*6.2831853),0.,-cos(turn*6.2831853));
    stroke(across*radius+vec3(0.,uFloor,0.),ring<0.?across*.01:vec3(-across.z,0.,across.x)*.01,ring<0.?turn:along,
        highestAt(note)*max(1.-off,0.),1.2+2.*max(1.-off,0.)*highestAt(note),.75*(ring<0.?smoothstep(0.,.3,along):1.));
}`;

const SHEET = `${PATH_GLSL}
out vec2 vAt; out vec3 vNormal,vWorld; out float vLevel,vShown,vNear;
uniform float uColumns;`;
// A clear veil from the path up to the line through the values.
const VEIL_VERTEX = `${SHEET}
void main() {
    float x=float(gl_VertexID>>1)/uColumns*uOctaves-.5/12.,up=float(gl_VertexID&1);
    Place place=pathAt(x); vLevel=valueAt(x); vAt=vec2(x,up); vNormal=vec3(0.);
    vec3 p=place.position+place.rise*uLength*vLevel*up;
    vNear=nearness(p); vWorld=p=flipped(p); vShown=seenAt(p); gl_Position=toClip(p);
}`;
const VEIL_FRAGMENT = `${PATH_FRAGMENT}
in vec2 vAt; in float vLevel,vShown,vNear;
void main() {
    float cover=(.06+.5*vAt.y*vAt.y)*smoothstep(0.,.5,vLevel)*vShown;
    outColor=vec4(sunk(toneOf(vAt.x,uSource==1.?vLevel*vAt.y:vLevel),vNear),1.)*cover;
}`;
// A cloth over the turns, one instance for each row between a turn and the next one. The values of both push it out.
// It goes on by a turn beyond both ends of the path, where it fades away.
const SKIN_ROWS = 8;
const SKIN_VERTEX = `${SHEET}
vec4 skinAt(float x,float v) {
    Place low=pathAt(x),high=pathAt(x+1.); vec3 span=high.position-low.position;
    float value=valueAt(x)*pow(1.-v,1.6)+valueAt(x+1.)*pow(v,1.6);
    return vec4(mix(low.position,high.position,v)+normalize(low.rise-span*dot(low.rise,span)/dot(span,span))*uLength*value,value);
}
void main() {
    float x=float(gl_VertexID>>1)/uColumns*(uOctaves+2.)-1.,v=float(gl_InstanceID+(gl_VertexID&1))/${SKIN_ROWS}.;
    vec4 at=skinAt(x,v); vec3 p=at.xyz; float up=v>.5?-.05:.05; Place place=pathAt(x);
    // Toward the side to which the values rise.
    float side=sign(dot(cross(place.along,pathAt(x+1.).position-place.position),place.rise));
    vNormal=normalize(turned(cross(skinAt(x+.005,v).xyz-p,(skinAt(x,v+up).xyz-p)*up)))*side;
    vAt=vec2(x+v,v); vLevel=at.w; vNear=nearness(p); vWorld=p=flipped(p);
    vShown=seenAt(p)*crownAt(x+v)*smoothstep(-.3,.3,x+v); gl_Position=toClip(p);
}`;
// Clear in silence. What sounds glows and hides what is behind it.
const SKIN_FRAGMENT = `${PATH_FRAGMENT}
uniform float uSide; // 1 for the side to which the values rise, -1 for the other one, 0 for what hides on both.
in vec2 vAt; in vec3 vNormal,vWorld; in float vLevel,vShown,vNear;
float lineAt(float at,float width) { float size=max(fwidth(at),1e-4); return (1.-smoothstep(width-.6,width+.6,abs(at-floor(at+.5))/size))*min(1.,.18/size); }
void main() {
    float x=vAt.x-vAt.y,at=x*12.,turns=lineAt(vAt.y,1.),notes=lineAt(at,.6);
    vec3 toEye=normalize(uEye-vWorld),normal=normalize(vNormal);
    float faced=dot(normal,toEye);
    if (faced*uSide<0.) discard;
    float nearest=floor(at+.5),highest=highestAt(int(mod(nearest,12.)));
    // The light of a note joins its octaves as the pillars do.
    float shaft=exp(-60.*(at-nearest)*(at-nearest))*highest*highest,level=max(vLevel,.5*shaft);
    float line=max(turns,notes*(.4+.6*highest))*smoothstep(.1,.35,vLevel)*smoothstep(.1,.4,abs(faced));
    vec3 color=toneOf(x+step(.5,vAt.y),level),body=lit(color,faced<0.?-normal:normal,toEye);
    body=heated(mix(body,color,.3+.6*level),.6*pow(max(vLevel,0.),3.)+line*.4*level);
    float cover=max(max(mix(.04,1.,smoothstep(.03,.4,vLevel)),.3*shaft),.7*line)*vShown;
    if (uSide==0.&&cover<.97) discard;
    if (uEmission>0.) { float light=(pow(level,3.)*.35+line*level*level*.4)*mix(.3,1.,vNear); outColor=vec4(color*light,light)*cover; }
    else outColor=vec4(sunk(body,vNear),1.)*cover;
}`;

const BAR_VERTEX = `${PATH_GLSL}${BOX_VERTEX}
out vec3 vNormal,vWorld; out vec4 vFace; flat out vec2 vData; out float vShown,vNear;
void main() {
    float x=float(gl_InstanceID-${HALF_NOTE - 1})/${STEPS}.,value=valueAt(x),high=value*uLength,wide=mix(.24,.4,value)/${STEPS}.;
    if (value<.01) { gl_Position=vec4(2.,2.,2.,1.); return; }
    Place middle=pathAt(x); vec3 across=cross(middle.along,middle.rise);
    vec3 view=vec3(uEye.x,(uEye.y-uFlip.y)*uFlip.x,uEye.z)-middle.position;
    vec3 facing=vec3(dot(view,middle.along)>0.?1.:-1.,dot(view,middle.rise)>high?1.:-1.,dot(view,across)>0.?1.:-1.);
    int axis; vec3 corner=boxCorner(gl_VertexID,facing,axis);
    Place place=pathAt(x+corner.x*wide);
    float up=corner.y*.5+.5;
    vec3 p=place.position+place.rise*high*up+across*corner.z*mix(.008,.018,value);
    vNear=nearness(p); p=flipped(p);
    vNormal=turned(axis==0?middle.along*corner.x:axis==1?middle.rise*corner.y:across*corner.z);
    vData=vec2(x,value); vFace=vec4(boxFace(corner,axis),up,axis==1?1.:0.);
    vWorld=p; vShown=seenAt(p); gl_Position=toClip(p);
}`;
const BAR_FRAGMENT = `${PATH_FRAGMENT}
in vec3 vNormal,vWorld; in vec4 vFace; flat in vec2 vData; in float vShown,vNear;
void main() {
    float level=vData.y,height=vFace.z,cap=vFace.w,depth=height*height;
    vec3 color=toneOf(vData.x,level*(uSource==1.?mix(height,1.,cap):1.));
    vec2 inside=(1.-abs(vFace.xy))/max(fwidth(vFace.xy),vec2(1e-4));
    float edge=1.-smoothstep(.5,1.6,min(inside.x,inside.y));
    vec3 body=mix(lit(color,normalize(vNormal),normalize(uEye-vWorld)),color,.45+.4*depth)*mix(.6,1.,height);
    body=sunk(heated(body,cap*.3*pow(level,4.)+edge*(.04+.2*level*height)+.35*level*depth*depth),vNear);
    float opacity=mix(mix(.85,.98,height),1.,cap)*mix(.3,1.,smoothstep(0.,.12,level))*vShown;
    if (uEmission>0.) {
        float light=level*level*(cap*.4+(1.-cap)*(depth*.4+edge*.2*height))*opacity*mix(.3,1.,vNear);
        outColor=vec4(color*light,light);
    } else outColor=vec4(body,1.)*opacity;
}`;

export class ChromaContent {
    constructor() {
        this.palette = new PaletteTexture();
        this.field = new Float32Array(16);
        this.target = new Float32Array(POINTS);
        this.held = new Float32Array(POINTS);
        this.values = new Float32Array(POINTS * 2);
    }

    create({ gl }, scope) {
        this.placement = { texture: scope.texture('RGBA32F', PATH_POINTS, 2, 'NEAREST'), path: null };
        this.history = { texture: scope.texture('R32F', POINTS, 2, 'NEAREST') };
        this.palette.create(gl, scope);
    }

    update(item, { plugin }, time, aspect) {
        const { lo, hi, shape, layout, height, floor } = item.params;
        if (plugin.lo !== lo || plugin.hi !== hi) plugin.setParameters({ lo, hi });
        const lowest = (lo + 1) * 12;
        const octaves = hi - lo + 1;
        if (this.lowest !== lowest || this.octaves !== octaves) {
            this.lowest = lowest;
            this.octaves = octaves;
            this.display = null;
            this.target.fill(0);
            this.held.fill(0);
            this.values.fill(0);
        }
        const frameKey = [octaves, shape, layout, height, floor, aspect].join();
        if (this.frameKey !== frameKey) {
            this.frameKey = frameKey;
            this.frame(item.params, aspect);
        }
        this.read(plugin, time);
        this.follow(time);
    }

    frame({ shape, layout, height, floor }, aspect) {
        const { octaves } = this;
        const flat = layout === 'flat';
        // The tower grows taller in a tall picture and wider in a wide one.
        const tall = Math.min(2.9, Math.max(1.1, 1.7 / aspect));
        const pitch = flat ? Math.min(DISC.pitch, (1 - DISC.inner) / octaves) : Math.min(TOWER.rise, tall / octaves);
        const place = { flat, pitch, octaves };
        this.path = new Float32Array(PATH_POINTS * 8);
        for (let i = 0; i < PATH_POINTS; i++) {
            const { position, rise } = pathAt(place, i / STEPS - SPARE);
            this.path.set(position, i * 4);
            this.path.set(rise, (PATH_POINTS + i) * 4);
        }
        const outward = !flat && shape === 'surface'; // The skin of the tower swells sideways only.
        this.valueLength = height / 100 * (flat ? .55 : outward ? .3 : .42);
        this.flat = flat;
        this.rim = flat ? DISC.rim : TOWER.rim;
        this.foot = flat ? 0 : TOWER.foot / pitch;
        this.crown = flat ? .3 : .3 / pitch;
        const { position, rise } = pathAt(place, octaves);
        const reach = flat ? 0 : this.valueLength * (outward ? 1 : Math.cos(TOWER.tilt));
        const top = position[1] + (outward ? .25 : rise[1] * this.valueLength);
        this.floorLevel = flat ? 0 : -pitch * octaves / 2 - TOWER.foot;
        const rings = [[this.rim, this.floorLevel], [1 + reach, top]];
        if (floor === 'mirror') rings.push([1, this.floorLevel - REFLECTION]);
        this.outline = rings.flatMap(([radius, y]) => Array.from({ length: 24 }, (_, i) => {
            const angle = i * Math.PI / 12;
            return [Math.sin(angle) * radius, y, -Math.cos(angle) * radius];
        }));
    }

    /** Takes the highest level around each point when the analysis has news. */
    read({ display, levelReference, df }, time) {
        const { target } = this;
        if (display && display !== this.display) {
            this.display = display;
            this.arrival = time;
            target.fill(0);
            for (const { midi, level } of display) {
                const value = contrast(window.NoteSpectrogramPlugin.normalizedLevel(level, levelReference, RANGE, df));
                const i = Math.round((midi - this.lowest) * STEPS / 12 + HALF_NOTE);
                if (value > target[i]) target[i] = value;
            }
        } else if (!(time - this.arrival < HALT)) target.fill(0);
    }

    follow(time) {
        const { target, held, values } = this;
        const seconds = Math.max(0, time - (this.time ?? time));
        const share = 1 - Math.exp(-seconds / FOLLOW);
        this.time = time;
        for (let i = 0; i < POINTS; i++) {
            held[i] = Math.max(target[i], held[i] - seconds / FALL);
            values[i] += (held[i] - values[i]) * share;
        }
        for (let note = 0; note < this.octaves * 12; note++) {
            const first = note * HALF_NOTE * 2;
            values[POINTS + note] = Math.max(...values.subarray(first, first + HALF_NOTE * 2 + 1));
        }
    }

    prepare({ stage: { gl } }, item) {
        const { octaves, placement } = this;
        const { mode, mapping } = item.palette;
        // The colors of the notes, and of a gradient over one octave, repeat in every octave.
        const turns = mode === 'note-colors' || mapping === 'octave' ? 1 : octaves;
        const paint = paintOf(item.palette, this.time, position => position * 12 * turns);
        this.palette.update(gl, paint.key, paint.colorAt);
        this.field.set([octaves, this.valueLength, turns, paint.source, this.foot, this.crown, this.rim]);
        gl.activeTexture(gl.TEXTURE0);
        if (placement.path !== this.path) {
            placement.path = this.path;
            gl.bindTexture(gl.TEXTURE_2D, placement.texture);
            gl.texSubImage2D(gl.TEXTURE_2D, 0, 0, 0, PATH_POINTS, 2, gl.RGBA, gl.FLOAT, this.path);
        }
        gl.bindTexture(gl.TEXTURE_2D, this.history.texture);
        gl.texSubImage2D(gl.TEXTURE_2D, 0, 0, 0, POINTS, 2, gl.RED, gl.FLOAT, this.values);
        this.flips = [[1, 0, 0, 0]];
        if (item.params.floor === 'mirror') this.flips.push([-1, 2 * this.floorLevel, 1, 0]);
    }

    draw(view, item) {
        const { shape, floor } = item.params;
        const scene = view.pass === 'scene';
        const lines = scene ? 'translucent' : 'additive';
        const fine = this.octaves * STEPS;
        const strip = columns => (columns + 1) * 2;
        if (shape === 'bars') this.drawPart(view, 'bars', BAR_VERTEX, BAR_FRAGMENT, 'opaque', {}, 18, fine - 1);
        const drawSkin = (state, uSide) => {
            const uColumns = (fine + STEPS * 2) * 2;
            this.drawPart(view, 'skin', SKIN_VERTEX, SKIN_FRAGMENT, state, { uColumns, uSide }, strip(uColumns), SKIN_ROWS);
        };
        if (shape === 'surface') {
            drawSkin(scene ? 'depth' : 'opaque', 0);
            if (scene) drawSkin(lines, -1);
        }
        if (scene && floor !== 'off') {
            this.drawPart(view, 'floor', FLOOR_VERTEX, GLOW, lines, { uColumns: STEPS }, strip(STEPS), 14);
        }
        const coarse = fine / 4;
        this.drawPart(view, 'pillars', PILLAR_VERTEX, BEAM, lines, { uColumns: coarse }, strip(coarse), 12);
        this.drawPart(view, 'curve', CURVE_VERTEX, GLOW, lines, { uColumns: fine, uRaised: 0 }, strip(fine), 1);
        if (scene && shape === 'surface') drawSkin(lines, 1);
        if (shape === 'lines') {
            const uColumns = fine * 4;
            if (scene) this.drawPart(view, 'veil', VEIL_VERTEX, VEIL_FRAGMENT, lines, { uColumns }, strip(uColumns), 1);
            this.drawPart(view, 'curve', CURVE_VERTEX, GLOW, lines, { uColumns, uRaised: 1 }, strip(uColumns), 1);
        }
    }

    drawPart(view, name, vertex, fragment, state, numbers, vertices, instances) {
        const { stage } = view;
        const { gl } = stage;
        const uniforms = view.use(stage.program(`chroma-${name}`, vertex, fragment));
        stage.setState(state);
        useField(gl, uniforms, this);
        for (const [key, value] of Object.entries(numbers)) gl.uniform1f(uniforms[key], value);
        gl.bindVertexArray(null);
        for (const flip of this.flips) {
            if (flip[2] && view.pass === 'emission') continue;
            gl.uniform4fv(uniforms.uFlip, flip);
            gl.drawArraysInstanced(numbers.uColumns ? gl.TRIANGLE_STRIP : gl.TRIANGLES, 0, vertices, instances);
        }
    }

    labels() {
        return NOTES.map((text, note) => {
            const { position: [x, , z] } = pathAt({ octaves: 1, pitch: 0 }, note / 12);
            let highest = 0;
            for (let octave = 0; octave < this.octaves; octave++) {
                highest = Math.max(highest, this.values[POINTS + octave * 12 + note]);
            }
            return {
                text, position: [x * this.rim, this.floorLevel, z * this.rim],
                normal: this.flat ? undefined : [x, 0, z],
                light: highest * highest
            };
        });
    }
}
