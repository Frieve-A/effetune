// Building blocks of the 3D pictures: shader pieces, textures, and the parts that several types share.
// Shaders have no vertex buffers unless noted; they place vertices from gl_VertexID and gl_InstanceID.
import { NOTE_GAP, place } from './visualizer-3d-math.js';
import { paletteColor } from './visualizer-effects.js';
import { midiChannelRgb } from './visualizer-midi.js';

export const HISTORY_POINTS = 256;
export const HISTORY_RATE = 30; // Rows per second.
export const HISTORY_ROWS = 320; // Ten seconds, and the rows that are joined at the far end.
const PLACEMENT_S = 256;
const PLACEMENT_T = 32;
const PALETTE_SIZE = 256;
const BURST_LIMIT = 24;

// Camera, light, and measures of one picture. Every vertex and fragment shader may start with it.
export const SCENE_GLSL = `#version 300 es
precision highp float; precision highp int; precision highp sampler2D;
uniform vec4 uScene[8];
uniform float uEmission;
#define uEye uScene[4].xyz
#define uReach uScene[4].w
#define uLight uScene[5].xyz
#define uStroke uScene[5].w
#define uScreen uScene[6].xy
#define uFloor uScene[6].z
#define uInk uScene[7].rgb
vec4 toClip(vec3 p) { return mat4(uScene[0],uScene[1],uScene[2],uScene[3])*vec4(p,1.); }
// The depth of p moved toward the camera, so that what lies on a face is not hidden by it.
float raised(vec3 p,float share) { vec4 clip=toClip(mix(p,uEye,share)); return clip.z/clip.w; }
// Things that come close to the camera dissolve before they fill the picture.
float nearFade(float depth) { return smoothstep(.12,.45,depth/uReach); }
// The skeleton of a picture is brighter where the present is, also in silence.
vec3 presentInk() { return mix(uInk,vec3(.45,.68,1.),.6); }
float brightest(vec3 color) { return max(color.r,max(color.g,color.b)); }
// Heat first brings a color to its full brightness. Only the hottest core, from .5 up, turns white.
vec3 heated(vec3 color,float heat) {
    vec3 full=color/max(brightest(color),.05);
    return mix(mix(color,full,clamp(heat*2.,0.,1.)),vec3(1.),.9*smoothstep(.5,1.,heat));
}
// The past sinks into a deeper shade of its color as it loses opacity.
vec3 aged(vec3 color,float age) { return pow(color,vec3(1.+.5*age))*(1.-.3*age); }
// Never brighter than the screen, so that no hue is lost.
vec3 lit(vec3 color,vec3 normal,vec3 toEye) {
    float light=max(dot(normal,uLight),0.),rim=pow(1.-min(abs(dot(normal,toEye)),1.),3.);
    float gloss=pow(max(dot(normal,normalize(uLight+toEye)),0.),24.);
    color*=.2+.8*light+.6*rim+.5*gloss;
    return color/max(1.,brightest(color));
}`;

// Curves of a constant width on the screen. The fragment shader multiplies its opacity by strokeCover().
export const STROKE_VERTEX = `
out vec3 vStroke;
vec4 strokeAt(vec3 p,vec3 along,float width,float side) {
    vec4 clip=toClip(p),step4=toClip(p+along)-clip;
    vec2 direction=(step4.xy*clip.w-clip.xy*step4.w)*uScreen;
    direction/=max(length(direction),1e-6);
    // Farther lines are thinner. Below one pixel, two for the half-size light, the opacity drops instead.
    float pixels=width*uStroke*clamp(uReach/max(clip.w,.01),.45,2.2);
    float drawn=max(pixels,uEmission>0.?2.:1.),extent=drawn*.5+1.;
    vStroke=vec3(side*extent,drawn*.5,(pixels/drawn)*nearFade(clip.w));
    clip.xy+=vec2(-direction.y,direction.x)*side*extent*2./uScreen*clip.w;
    clip.z=raised(p,.004)*clip.w;
    return clip;
}`;
export const STROKE_FRAGMENT = `
in vec3 vStroke;
float strokeCover() { return clamp(vStroke.y+.5-abs(vStroke.x),0.,1.)*vStroke.z; }
// 1 in the middle of the line; the sides keep the color on bright backgrounds.
float strokeCore() { return 1.-smoothstep(.1,1.,abs(vStroke.x)/vStroke.y); }`;

// Draws a picture upright, or upside down as its reflection in the floor, which fades with the depth.
export const FLIP_GLSL = `
uniform vec4 uFlip; // Factor and offset of the height, and 1 for the reflection in the floor.
vec3 flipped(vec3 p) { return vec3(p.x,p.y*uFlip.x+uFlip.y,p.z); }
vec3 turned(vec3 normal) { return vec3(normal.x,normal.y*uFlip.x,normal.z); }
float shownAt(vec3 p) { return uFlip.z>0.?.5*exp(-16.*max(uFloor-p.y,0.)):1.; }`;

// Boxes made of the three faces that can be seen: 18 vertices.
export const BOX_VERTEX = `
vec3 boxCorner(int id,vec3 facing,out int axis) {
    axis=id/6; int k=id%6;
    float a=k==1||k==4||k==5?1.:-1.,b=k==2||k==3||k==5?1.:-1.;
    return axis==0?vec3(facing.x,a,b):axis==1?vec3(a,facing.y,b):vec3(a,b,facing.z);
}
vec2 boxFace(vec3 corner,int axis) { return axis==0?corner.zy:axis==1?corner.xz:corner.xy; }`;

// Places field points (s, t) and reads the history: see PlacementTexture and HistoryTexture.
// LANED may be defined before it as true or false, which spares a shader that knows its data the other kind of reading.
export const FIELD_GLSL = `
#ifndef LANED
#define LANED (uShape.y>0.)
#endif
uniform sampler2D uPlacement,uHistory;
uniform vec4 uField[4];
#define uClock uField[0]  // Newest row, rows passed since it, seconds shown, seconds since the last whole one.
#define uRows uField[1]   // Rows that stay in place (0: they flow), age of the first past row, seconds between rows, rows joined into one.
#define uShape uField[2]  // Length of the value 1, lanes (0: single points), wrap, copies of the data.
#define uPaint uField[3]  // Color source, exponent of the fading, lowest value, points of a row.
const int ROWS=${HISTORY_ROWS};
const float GAP=${NOTE_GAP};
struct Place { vec3 position,normal,alongS,alongT; float gain; };
struct Reading { float value,slope,mark,steep; }; // The last is the greatest slope beside a point.

Place placeAt(float s,float t) {
    vec2 size=vec2(${PLACEMENT_S}.,${PLACEMENT_T}.),cell=clamp(vec2(s,t),0.,1.)*size,low=min(floor(cell),size-1.),f=cell-low;
    ivec2 i=ivec2(low),n=ivec2(0,${PLACEMENT_T + 1});
    vec4 a=texelFetch(uPlacement,i,0),b=texelFetch(uPlacement,i+ivec2(1,0),0),
        c=texelFetch(uPlacement,i+ivec2(0,1),0),d=texelFetch(uPlacement,i+ivec2(1,1),0);
    vec4 p=mix(mix(a,b,f.x),mix(c,d,f.x),f.y);
    vec3 normal=mix(mix(texelFetch(uPlacement,i+n,0),texelFetch(uPlacement,i+n+ivec2(1,0),0),f.x),
        mix(texelFetch(uPlacement,i+n+ivec2(0,1),0),texelFetch(uPlacement,i+n+ivec2(1,1),0),f.x),f.y).xyz;
    normal=normalize(normal);
    // On a sphere the lowest value touches the core, and zero floats above it.
    if (uRows.x>0.) p.xyz-=normal*p.w*uShape.x*uPaint.z;
    return Place(p.xyz,normal,mix(b-a,d-c,f.y).xyz*size.x,mix(c-a,d-b,f.x).xyz*size.y,p.w);
}
// The data position at s, and 0 as the second value in the gap between the ends.
vec2 dataAt(float s) {
    if (uShape.z==1.) { float turn=(s-.5)*uShape.w*.5; return vec2(2.*abs(turn-floor(turn+.5)),1.); }
    if (uShape.z==2.) { float u=(s-GAP*.5)/(1.-GAP); return vec2(clamp(u,0.,1.),step(-.0001,u)*step(u,1.0001)); }
    return vec2(s,1.);
}
// The middle of a lane, and half its width, in s.
vec2 laneAt(int lane) {
    float s=(float(lane)+.5)/(uShape.y*uShape.w),h=.5/(uShape.y*uShape.w);
    return uShape.z==2.?vec2(GAP*.5,0.)+(1.-GAP)*vec2(s,h):vec2(s,h);
}
vec2 pointAt(int i,int y) {
    int count=int(uPaint.w);
    i=uShape.z==3.?(i+count)%count:i<0?-1-i:i>=count?2*count-1-i:i;
    return texelFetch(uHistory,ivec2(i,y),0).xy;
}
float easedSlope(float a,float b) { return a*b<=0.?0.:2.*a*b/(a+b); }
// One row, back rows before the newest; -1 is this moment. Smooth between the points and never beyond them.
Reading readRow(float u,int back) {
    int y=back<0?ROWS:(int(uClock.x)-back+ROWS)%ROWS;
    if (LANED) {
        vec2 lane=texelFetch(uHistory,ivec2(min(u,.9999)*uShape.y,y),0).xy;
        return Reading(lane.x,0.,lane.y,0.);
    }
    float x=u*uPaint.w-.5,f=fract(x); int i=int(floor(x));
    vec2 a=pointAt(i-1,y),b=pointAt(i,y),c=pointAt(i+1,y),d=pointAt(i+2,y);
    float m=easedSlope(b.x-a.x,c.x-b.x),n=easedSlope(c.x-b.x,d.x-c.x),k=c.x-b.x;
    float p=3.*k-2.*m-n,q=m+n-2.*k,beside=f<.01?b.x-a.x:f>.99?d.x-c.x:0.;
    return Reading(b.x+f*(m+f*(p+f*q)),(m+f*(2.*p+3.*f*q))*uPaint.w,abs(b.x)>abs(c.x)?b.y:c.y,max(abs(k),abs(beside))*uPaint.w);
}
Reading mixed(Reading a,Reading b,float k) {
    return Reading(mix(a.value,b.value,k),mix(a.slope,b.slope,k),abs(a.value)*(1.-k)>=abs(b.value)*k?a.mark:b.mark,mix(a.steep,b.steep,k));
}
Reading larger(Reading a,Reading b) { if (abs(b.value)>abs(a.value)) return b; return a; }
// The value at an age in seconds. A row that stands for several keeps their highest value,
// into which it grows after it has left the present.
Reading readAt(float u,float age) {
    float back=age*${HISTORY_RATE}.-uClock.y;
    if (back<0.) return mixed(readRow(u,0),readRow(u,-1),-back/uClock.y);
    int row=int(back+.01),joined=int(uRows.w); float k=max(0.,back-float(row));
    // Each call of readRow is compiled anew, so one in a loop serves all rows.
    Reading last=readRow(u,row),here=last,top=last;
    for (int i=1;i<=joined;i++) {
        Reading next=readRow(u,row+i),between=last;
        if (k>.01) between=mixed(last,next,k);
        if (i==1) top=here=between;
        if (i==joined) top=larger(top,between); else top=larger(top,next);
        last=next;
    }
    return mixed(here,top,joined<2?0.:min(back/float(joined),1.));
}
// Position t and age of a drawn row; row 0 is always now.
vec2 rowAt(float row) {
    if (uRows.x>0.) { float t=min(row/uRows.x,1.); return vec2(t,t*uClock.z); }
    if (row<.5) return vec2(0.);
    float age=uRows.y+(row-1.)*uRows.z;
    return age<uClock.z?vec2(age/uClock.z,age):vec2(1.,uClock.z);
}
float fading(float t) { return pow(max(1.-t,1e-4),uPaint.y); }`;

export const PALETTE_GLSL = `
uniform sampler2D uPalette;
vec3 paletteAt(float position) { return texture(uPalette,vec2((position*${PALETTE_SIZE - 1}.+.5)/${PALETTE_SIZE}.,.5)).rgb; }
// source 0: the position, 1: the value, 2: the mark that came with the value.
vec3 paintOf(float source,float u,float value,float mark) {
    return source==2.?texelFetch(uPalette,ivec2(int(mark+.5),0),0).rgb:paletteAt(source==1.?abs(value):u);
}`;

/** What all shaders of one picture need to know about its camera and size. Call `begin` before each pass. */
export class SceneView {
    constructor(stage, camera, matrix, { reach, floorLevel, ink, strokeScale }) {
        this.stage = stage;
        this.camera = camera;
        this.floorLevel = floorLevel;
        this.strokeScale = strokeScale;
        const { up, back, right, eye } = camera;
        const light = up.map((value, i) => value * .72 + back[i] * .5 - right[i] * .48);
        this.values = new Float32Array([
            ...matrix, ...eye, reach, ...light, 0, 0, 0, floorLevel, 0, ...ink, 0
        ]);
    }

    /** The size is that of the scene in pixels, so that strokes stay smooth when it is smaller than the item. */
    begin(pass, width, height) {
        this.pass = pass;
        this.values[23] = Math.min(width, height) / 720 * this.strokeScale;
        this.values[24] = width;
        this.values[25] = height;
    }

    use({ program, uniforms }) {
        const { gl } = this.stage;
        gl.useProgram(program);
        gl.uniform4fv(uniforms.uScene, this.values);
        gl.uniform1f(uniforms.uEmission, this.pass === 'emission' ? 1 : 0);
        return uniforms;
    }
}

const bindTexture = (gl, unit, texture) => {
    gl.activeTexture(gl.TEXTURE0 + unit);
    gl.bindTexture(gl.TEXTURE_2D, texture);
};

/**
 * The last ten seconds of [value, mark] pairs, one row per 1/30 s of display time, and the live row of this moment.
 * A mark is a number that belongs to the value, such as a channel; it is never interpolated.
 */
export class HistoryTexture {
    constructor() {
        this.data = new Float32Array(HISTORY_POINTS * 2 * (HISTORY_ROWS + 1));
        this.live = this.data.subarray(HISTORY_POINTS * 2 * HISTORY_ROWS);
        this.upload = new Float32Array(this.data.length);
        this.changed = new Uint8Array(HISTORY_ROWS + 1);
        this.lanes = 0;
        this.clear();
    }

    clear() {
        this.data.fill(0);
        this.changed.fill(1);
        this.time = null;
    }

    /** Moves to a drawing time and returns the first and last number of the rows that became due since the last call. */
    advance(time) {
        const now = time * HISTORY_RATE;
        if (this.time !== null && (time < this.time || now - this.newest > HISTORY_ROWS)) this.clear();
        const first = this.time === null ? Math.floor(now) + 1 : this.newest + 1;
        this.time = time;
        this.newest = Math.floor(now);
        this.fraction = now - this.newest;
        this.clock = [(this.newest % HISTORY_ROWS + HISTORY_ROWS) % HISTORY_ROWS, this.fraction];
        return [first, this.newest];
    }

    /** The values of a row to write to. */
    row(number) {
        const index = (number % HISTORY_ROWS + HISTORY_ROWS) % HISTORY_ROWS;
        this.changed[index] = 1;
        return this.data.subarray(index * HISTORY_POINTS * 2, (index + 1) * HISTORY_POINTS * 2);
    }

    create(gl, scope) {
        this.texture = scope.texture('RG16F', HISTORY_POINTS, HISTORY_ROWS + 1, 'NEAREST');
        this.changed.fill(1);
    }

    /** Sends the changed rows, reduced to `lanes` values that keep the highest of their points. */
    update(gl, lanes) {
        if (this.lanes !== lanes) {
            this.lanes = lanes;
            this.changed.fill(1);
        }
        this.changed[HISTORY_ROWS] = 1;
        const { data, upload, changed } = this;
        const width = HISTORY_POINTS * 2;
        bindTexture(gl, 0, this.texture);
        for (let start = 0; start <= HISTORY_ROWS; start++) {
            if (!changed[start]) continue;
            let end = start;
            for (; end <= HISTORY_ROWS && changed[end]; end++) {
                changed[end] = 0;
                const offset = end * width;
                if (lanes < HISTORY_POINTS) joinLanes(data, upload, offset, lanes);
                else upload.set(data.subarray(offset, offset + width), offset);
            }
            gl.texSubImage2D(gl.TEXTURE_2D, 0, 0, start, HISTORY_POINTS, end - start, gl.RG, gl.FLOAT, upload, start * width);
            start = end;
        }
    }
}

function joinLanes(data, upload, offset, lanes) {
    for (let lane = 0; lane < lanes; lane++) {
        const first = Math.floor(lane * HISTORY_POINTS / lanes + .5);
        const last = Math.max(first + 1, Math.floor((lane + 1) * HISTORY_POINTS / lanes + .5));
        let best = offset + first * 2;
        let size = 0;
        for (let index = first; index < last; index++) {
            const value = data[offset + index * 2];
            const magnitude = value < 0 ? -value : value;
            if (magnitude > size) {
                size = magnitude;
                best = offset + index * 2;
            }
        }
        upload[offset + lane * 2] = data[best];
        upload[offset + lane * 2 + 1] = data[best + 1];
    }
}

/** place() of one layout in a texture: positions with the gain, and below them the normals. */
export class PlacementTexture {
    create(gl, scope) {
        this.texture = scope.texture('RGBA32F', PLACEMENT_S + 1, 2 * (PLACEMENT_T + 1), 'NEAREST');
        this.key = null;
    }

    update(gl, layout, size) {
        const key = `${layout} ${JSON.stringify(size)}`;
        if (this.key === key) return;
        this.key = key;
        const columns = PLACEMENT_S + 1;
        const half = columns * (PLACEMENT_T + 1) * 4;
        const data = this.data ||= new Float32Array(half * 2);
        const point = { position: [0, 0, 0], normal: [0, 0, 0], gain: 1 };
        for (let j = 0, offset = 0; j <= PLACEMENT_T; j++) {
            for (let i = 0; i < columns; i++, offset += 4) {
                place(layout, i / PLACEMENT_S, j / PLACEMENT_T, size, point);
                data.set(point.position, offset);
                data[offset + 3] = point.gain;
                data.set(point.normal, half + offset);
            }
        }
        bindTexture(gl, 0, this.texture);
        gl.texSubImage2D(gl.TEXTURE_2D, 0, 0, 0, columns, 2 * (PLACEMENT_T + 1), gl.RGBA, gl.FLOAT, data);
    }
}

// Light takes saturation away from a color, so pictures start from a deeper one. Gray and white stay as they are.
function deepened([r, g, b]) {
    const peak = Math.max(r, g, b, 1);
    return [r, g, b].map(value => peak * (value / peak) ** 1.35);
}

/** 256 colors; `colorAt(position)` returns [r, g, b] from 0 to 255 and is read again when `key` changes. */
export class PaletteTexture {
    create(gl, scope) {
        this.texture = scope.texture('RGBA8', PALETTE_SIZE, 1, 'LINEAR');
        this.key = null;
    }

    update(gl, key, colorAt) {
        if (this.key === key) return;
        this.key = key;
        const data = this.data ||= new Uint8Array(PALETTE_SIZE * 4).fill(255);
        for (let i = 0; i < PALETTE_SIZE; i++) data.set(deepened(colorAt(i / (PALETTE_SIZE - 1), i)), i * 4);
        bindTexture(gl, 0, this.texture);
        gl.texSubImage2D(gl.TEXTURE_2D, 0, 0, 0, PALETTE_SIZE, 1, gl.RGBA, gl.UNSIGNED_BYTE, data);
    }
}

/**
 * How a palette colors a picture: { source, key, colorAt }, with the source as in PALETTE_GLSL.
 * `midiAt(position)` tells the note at a position for the note colors and for a gradient over one octave.
 */
export function paintOf(palette, time, midiAt) {
    const key = JSON.stringify(palette);
    if (palette.mode === 'note-colors') {
        const color = position => window.NoteSpectrogramPlugin.noteColor(midiAt(position));
        return { source: 0, key: `${key} ${midiAt(0)} ${midiAt(1)}`, colorAt: color };
    }
    const stops = palette.mode === 'gradient' ? palette.stops : [{ pos: 0, color: palette.color }];
    const solid = position => paletteColor({ ...palette, stops }, position, time).match(/[\d.]+/g).map(Number);
    if (palette.mode === 'channel-colors') {
        return { source: 2, key, colorAt: (position, index) => index > 0 ? midiChannelRgb((index - 1) % 16) : solid(0) };
    }
    if (palette.mode === 'heatmap') {
        const { rgba } = window.SpectrogramPlugin.getHeatmapLuts();
        return { source: 1, key, colorAt: (position, index) => rgba.subarray(index * 4, index * 4 + 3) };
    }
    const { motion } = palette;
    const moving = motion && motion.mode !== 'none' && motion.speed;
    const timedKey = moving ? `${key} ${time}` : key;
    if (palette.direction === 'intensity') return { source: 1, key: timedKey, colorAt: solid };
    if (palette.mode === 'gradient' && palette.mapping === 'octave') {
        // Counted from half a note below C, so that the last color meets the first one between B and C.
        const color = position => solid(((midiAt(position) + .5) % 12 - .5) / 12);
        return { source: 0, key: `${timedKey} ${midiAt(0)} ${midiAt(1)}`, colorAt: color };
    }
    return { source: 0, key: timedKey, colorAt: solid };
}

/** Binds the three textures of a field and sets the uniforms of FIELD_GLSL and PALETTE_GLSL. */
export function useField(gl, uniforms, { placement, history, palette, field }) {
    if (uniforms.uField) gl.uniform4fv(uniforms.uField, field);
    const textures = { uPlacement: placement, uHistory: history, uPalette: palette };
    Object.entries(textures).forEach(([name, { texture }], unit) => {
        if (!uniforms[name]) return;
        gl.uniform1i(uniforms[name], unit);
        bindTexture(gl, unit, texture);
    });
}

/** Attributes of one vec4 per instance. */
export function instanceArray(gl, scope, count) {
    const array = scope.create('VertexArray');
    const buffer = scope.create('Buffer');
    gl.bindVertexArray(array);
    gl.bindBuffer(gl.ARRAY_BUFFER, buffer);
    gl.bufferData(gl.ARRAY_BUFFER, count * 16, gl.DYNAMIC_DRAW);
    gl.enableVertexAttribArray(0);
    gl.vertexAttribPointer(0, 4, gl.FLOAT, false, 0, 0);
    gl.vertexAttribDivisor(0, 1);
    gl.bindVertexArray(null);
    return { array, buffer };
}

const GRID_SEGMENTS = 128;
const GRID_LIMIT = 256;
const GRID_VERTEX = `${SCENE_GLSL}${FIELD_GLSL}${STROKE_VERTEX}
layout(location=0) in vec4 aLine; // 0: along the time at s, 1: across at a whole second, 2: across at t; then its place, opacity, and width, which is negative below the equator of a sphere.
out float vOpacity; out vec3 vInk;
void main() {
    float f=float(gl_VertexID>>1)/${GRID_SEGMENTS}.,t=aLine.x==1.?(aLine.y+uClock.w)/max(uClock.z,1e-4):aLine.y;
    vec2 at=aLine.x==0.?vec2(aLine.y,f):vec2(f,min(t,1.));
    float south=sign(aLine.w);
    // On a sphere, the lines along the time go from pole to pole.
    if (uRows.x>0.&&aLine.x==0.) { south=f<.5?-1.:1.; at.y=abs(2.*f-1.); }
    Place place=placeAt(at.x,at.y);
    vec3 p=place.position*vec3(1.,south,1.),along=aLine.x==0.?place.alongT*vec3(south,1.,south):place.alongS;
    // The lines of a sphere would crowd into a cross at its poles.
    vOpacity=aLine.z*(t>1.&&aLine.x==1.?0.:1.)*(1.-(uRows.x>0.?1.:.7)*at.y)*(uEmission>0.?.5:1.);
    vInk=aLine.x==2.&&aLine.y==0.?presentInk():uInk;
    gl_Position=strokeAt(p,along*.01,abs(aLine.w),float(gl_VertexID&1)*2.-1.);
}`;
const GRID_FRAGMENT = `${SCENE_GLSL}${STROKE_FRAGMENT}
in float vOpacity; in vec3 vInk; out vec4 outColor;
void main() { outColor=vec4(vInk,1.)*vOpacity*strokeCover(); }`;

/** Thin lines on the base of a field. */
export class FloorGrid {
    create(gl, scope) {
        this.instances = instanceArray(gl, scope, GRID_LIMIT);
        this.key = null;
    }

    /**
     * `lines` returns [kind, place, opacity, width] per line, as in the shader; it is read again when `key` changes.
     * In the emission pass only the first line shines: put the one of the present there.
     */
    update(gl, key, lines) {
        if (this.key === key) return;
        this.key = key;
        const list = lines().slice(0, GRID_LIMIT);
        this.count = list.length;
        gl.bindBuffer(gl.ARRAY_BUFFER, this.instances.buffer);
        gl.bufferSubData(gl.ARRAY_BUFFER, 0, new Float32Array(list.flat()));
    }

    draw(view, textures) {
        const { stage } = view;
        const { gl } = stage;
        stage.setState('translucent');
        useField(gl, view.use(stage.program('floor-grid', GRID_VERTEX, GRID_FRAGMENT)), textures);
        gl.bindVertexArray(this.instances.array);
        gl.drawArraysInstanced(gl.TRIANGLE_STRIP, 0, (GRID_SEGMENTS + 1) * 2, view.pass === 'emission' ? 1 : this.count);
    }
}

const BLACK_KEYS = new Set([1, 3, 6, 8, 10]);
const KEY_LIMIT = 160;
const KEYBOARD_VERTEX = `${SCENE_GLSL}${FIELD_GLSL}${PALETTE_GLSL}${BOX_VERTEX}
layout(location=0) in vec4 aKey; // Both edges in s, the middle in the data, and 1 for a black key.
uniform float uLength;
out vec3 vColor,vNormal,vWorld; out vec3 vFace; out float vPress;
void main() {
    bool black=aKey.w>.5;
    Reading reading=readRow(aKey.z,-1);
    // Keys follow what stands out from its neighborhood.
    float apart=1.6*(aKey.y-aKey.x),around=readRow(max(aKey.z-apart,0.),-1).value+readRow(min(aKey.z+apart,1.),-1).value;
    vPress=smoothstep(.02,.16,reading.value-.5*around)*smoothstep(.04,.5,reading.value);
    int axis; vec3 corner=boxCorner(gl_VertexID,vec3(sign(uEye.x-placeAt((aKey.x+aKey.y)*.5,0.).position.x),1.,1.),axis);
    float s=mix(aKey.x,aKey.y,corner.x*.5+.5);
    // Black keys leave the line of the present in view.
    float along=black?(corner.z>0.?.62:.1):(corner.z>0.?1.:0.);
    float top=black?.022:0.,sink=vPress*(black?.016:.02)*(.35+.65*along);
    vec3 p=placeAt(s,0.).position+vec3(0.,-.008,.006)+vec3(0.,corner.y>0.?top-sink:-.035,along*uLength);
    vNormal=axis==0?vec3(corner.x,0.,0.):axis==1?vec3(0.,1.,0.):vec3(0.,0.,1.);
    vColor=paintOf(uPaint.x==2.?2.:0.,aKey.z,reading.value,reading.mark);
    if (uPaint.x==1.) vColor=paletteAt(reading.value);
    vFace=vec3(axis==1?along:black?.4:.9,black?1.:0.,axis==1?1.:0.);
    vWorld=p; gl_Position=toClip(p);
}`;
const KEYBOARD_FRAGMENT = `${SCENE_GLSL}
in vec3 vColor,vNormal,vWorld; in vec3 vFace; in float vPress;
out vec4 outColor;
void main() {
    // The present lights the keys from behind, and a key that sounds burns down from it.
    float close=(1.-vFace.x)*(1.-vFace.x);
    vec3 ivory=mix(vec3(.075,.09,.13),vec3(.24,.29,.4),close),ebony=mix(vec3(.012,.014,.02),vec3(.05,.056,.075),vFace.x);
    vec3 toEye=normalize(uEye-vWorld);
    vec3 key=lit(vFace.y>.5?ebony:ivory,normalize(vNormal),toEye);
    float glow=vPress*mix(.5,1.,vFace.z);
    vec3 color=mix(key,heated(vColor,.6*vPress*close)*mix(.4,1.,close),glow*.95);
    float light=glow*mix(.12,.6,close);
    outColor=uEmission>0.?vec4(vColor*light,light):vec4(color,1.)*nearFade(distance(uEye,vWorld));
}`;

/** Piano keys along the front edge of a flat or valley field. They sink and glow with the live values. */
export class Keyboard {
    create(gl, scope) {
        this.instances = instanceArray(gl, scope, KEY_LIMIT);
        this.key = null;
    }

    /** Keys from `low` to `high`, in MIDI notes; both may lie inside a key. */
    update(gl, low, high) {
        const key = `${low} ${high}`;
        if (this.key === key) return;
        this.key = key;
        const list = [];
        const black = midi => BLACK_KEYS.has(((midi % 12) + 12) % 12);
        const toS = midi => Math.min(1, Math.max(0, (midi - low) / (high - low)));
        const slit = .07;
        // White keys reach under the half of the black ones beside them.
        for (let pass = 0; pass < 2; pass++) {
            for (let midi = Math.ceil(low - .5); midi - .5 < high; midi++) {
                if (black(midi) !== (pass === 1)) continue;
                const left = toS(midi - (pass || !black(midi - 1) ? .5 : 1) + slit);
                const right = toS(midi + (pass || !black(midi + 1) ? .5 : 1) - slit);
                if (right > left) list.push([left, right, toS(midi), pass]);
            }
        }
        this.count = Math.min(list.length, KEY_LIMIT);
        gl.bindBuffer(gl.ARRAY_BUFFER, this.instances.buffer);
        gl.bufferSubData(gl.ARRAY_BUFFER, 0, new Float32Array(list.slice(0, KEY_LIMIT).flat()));
    }

    draw(view, textures, length) {
        const { stage } = view;
        const { gl } = stage;
        stage.setState('opaque');
        const uniforms = view.use(stage.program('keyboard', KEYBOARD_VERTEX, KEYBOARD_FRAGMENT));
        useField(gl, uniforms, textures);
        gl.uniform1f(uniforms.uLength, length);
        gl.bindVertexArray(this.instances.array);
        gl.drawArraysInstanced(gl.TRIANGLES, 0, 18, this.count);
    }
}

const BURST_FIELD = `${SCENE_GLSL}${FIELD_GLSL}${PALETTE_GLSL}
layout(location=0) in vec4 aBurst; // Data position, age in seconds, strength, mark.
out vec2 vAt; out vec3 vColor; out float vAge,vStrength;
vec2 corner() { return vec2(gl_VertexID&1,gl_VertexID>>1)*2.-1.; }
vec3 burstColor() { return paintOf(uPaint.x,aBurst.x,1.,aBurst.w); }
float burstPlace() { return uShape.z==1.?.5-aBurst.x/uShape.w:uShape.z==2.?GAP*.5+(1.-GAP)*aBurst.x:aBurst.x; }`;
const FLASH_VERTEX = `${BURST_FIELD}
void main() {
    vAt=corner(); vAge=aBurst.y; vStrength=aBurst.z; vColor=burstColor();
    Place place=placeAt(burstPlace(),0.);
    vec3 p=place.position+place.normal*uShape.x*place.gain*readRow(aBurst.x,-1).value;
    vec4 clip=toClip(p);
    clip.xy+=vAt*.6*exp(-1.5*vAge)*step(vAge,.7)*min(uScreen.x,uScreen.y)/uScreen;
    // The lower half comes nearer, over the keys.
    clip.z=raised(p,.1-.08*vAt.y)*clip.w;
    gl_Position=clip;
}`;
const FLASH_FRAGMENT = `${SCENE_GLSL}
in vec2 vAt; in vec3 vColor; in float vAge,vStrength; out vec4 outColor;
void main() {
    float d=length(vAt),fade=exp(-6.*vAge)*sqrt(vStrength)*max(1.-d,0.);
    float core=exp(-d*d*90.),halo=exp(-d*4.5)*.9,streak=exp(-abs(vAt.y)*50.-abs(vAt.x)*3.)*.6;
    float light=(core*(uEmission>0.?3.:.6)+halo+streak)*fade;
    outColor=vec4(heated(vColor,core+streak)*light,uEmission>0.?light:light*.6);
}`;
// A ring that runs over the base, whatever its form.
const RIPPLE_SEGMENTS = 64;
const RIPPLE_VERTEX = `${BURST_FIELD}
out float vWithin;
void main() {
    float turn=float(gl_VertexID>>1)*6.28319/${RIPPLE_SEGMENTS}.,s=burstPlace();
    vAge=aBurst.y; vStrength=aBurst.z; vColor=burstColor();
    float radius=(.05+.5*(1.-exp(-3.5*vAge)))*mix(.4,1.,vStrength)*mix(.5,1.,float(gl_VertexID&1));
    vAt=vec2(cos(turn),sin(turn))*mix(.5,1.,float(gl_VertexID&1));
    Place center=placeAt(s,0.);
    vec2 at=vec2(s,0.)+vAt*radius/max(vec2(length(center.alongS),length(center.alongT)),vec2(1e-4));
    vWithin=min(at.y*length(center.alongT),uShape.z==0.?min(at.x,1.-at.x)*length(center.alongS):1.);
    Place place=placeAt(uShape.z==0.?at.x:fract(at.x),at.y);
    gl_Position=toClip(place.position-place.normal*.004);
}`;
const RIPPLE_FRAGMENT = `${SCENE_GLSL}
in vec2 vAt; in vec3 vColor; in float vAge,vStrength,vWithin; out vec4 outColor;
void main() {
    float d=length(vAt),width=fwidth(d)*1.2+.015,front=(d-.92)/width,wake=smoothstep(.5,.92,d)*step(d,.92);
    float ring=exp(-front*front)+.35*wake*wake;
    float light=.75*ring*exp(-4.*vAge)*vStrength*smoothstep(0.,.04,vWithin);
    outColor=vec4(vColor*light,light);
}`;

/** Short lights that a sound sets off: a flash at the present, and a ripple on the floor. */
export class Bursts {
    constructor(kind) {
        this.kind = kind;
        this.list = [];
    }

    add(u, time, strength, mark = 0) {
        if (this.list.length === BURST_LIMIT) this.list.shift();
        this.list.push({ u, time, strength, mark });
    }

    create(gl, scope) {
        this.instances = instanceArray(gl, scope, BURST_LIMIT);
        this.values = new Float32Array(BURST_LIMIT * 4);
    }

    update(gl, time) {
        this.list = this.list.filter(burst => time - burst.time < 2);
        if (!this.list.length) return;
        this.list.forEach((burst, i) => this.values.set([burst.u, time - burst.time, burst.strength, burst.mark], i * 4));
        gl.bindBuffer(gl.ARRAY_BUFFER, this.instances.buffer);
        gl.bufferSubData(gl.ARRAY_BUFFER, 0, this.values);
    }

    draw(view, textures) {
        const { stage } = view;
        const { gl } = stage;
        const shader = this.kind === 'flash'
            ? stage.program('flash', FLASH_VERTEX, FLASH_FRAGMENT)
            : stage.program('ripple', RIPPLE_VERTEX, RIPPLE_FRAGMENT);
        // The program is prepared before the first burst needs it.
        if (!this.list.length) return;
        stage.setState('additive');
        useField(gl, view.use(shader), textures);
        gl.bindVertexArray(this.instances.array);
        gl.drawArraysInstanced(gl.TRIANGLE_STRIP, 0, this.kind === 'flash' ? 4 : (RIPPLE_SEGMENTS + 1) * 2, this.list.length);
    }
}
