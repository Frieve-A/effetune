// Rhythm 3D: hits rise from the present as curtains of light and run down a runway with one lane per band or drum.
import { PlacedContent } from './visualizer-3d-field.js';
import { LABEL_SLOPE, isOpen, layoutSize, place, ringLong, tunnelOutline, tunnelPast, valueLength } from './visualizer-3d-math.js';
import {
    SCENE_GLSL, FIELD_GLSL, PALETTE_GLSL, STROKE_VERTEX, STROKE_FRAGMENT, instanceArray, paintOf
} from './visualizer-gl-parts.js';

const HIT_LIMIT = 256;
const LINE_LIMIT = 64;
const LINE_SEGMENTS = 128;
const STRIKE_SECONDS = 1; // After this time, the light of a hit at the present is gone.
const QUIET_ROWS_PER_SECOND = 2; // Of lamps, while no beat is known.
const CROWDED = .06; // Hits of a lane that are closer than this share of the runway hold back each other's light.
const MIDI_STEP = .05;
const CYCLIC = 3;

const CURTAIN_ROOM = { flat: .85, valley: .6, ring: .35 }; // The height that the frame keeps free for the curtains of the present.
const RING_NAMES = 1.12; // Place of the names beyond the ring.

const LANE_GLSL = `
uniform vec4 uStrike,uTone; // Of each lane: its light at the present, and its place in the palette.
int laneOf(float s) { return int(min(s*uShape.y,uShape.y-1.)); }
float strikeAt(float s) { float d=abs(fract(s*uShape.y)-.5)*2.; return uStrike[laneOf(s)]*(1.-d*d*d*d); }
// Lines change their color smoothly from lane to lane.
vec3 toneAt(float s) {
    float x=clamp(s*uShape.y-.5,0.,uShape.y-1.); int lane=int(min(x,uShape.y-2.));
    return paletteAt(mix(uTone[lane],uTone[lane+1],x-float(lane)));
}`;

// A hit shoots up from the present as a curtain of light, and sinks to a low wall that runs down the runway.
const CURTAIN_VERTEX = `${SCENE_GLSL}${FIELD_GLSL}${PALETTE_GLSL}
layout(location=0) in vec4 aHit; // Lane, with the share its neighbors take away as a fraction; age in seconds; power; place in the palette.
uniform vec2 uForms; // Pieces across a lane, for curved ones; 1 where the curtains point to the axis of the tunnel.
uniform vec4 uForm; // Of a hit at full power: height of the curtain and of the wall, reach of the light on the floor, and light.
out vec3 vColor; out vec4 vAt,vHit; flat out float vSeed;
vec2 between(vec4 a,vec4 b) { return (b.xy/b.w-a.xy/a.w)*uScreen*.5; }
void main() {
    float x=float(gl_VertexID>>1)/uForms.x*2.-1.,held=fract(aHit.x),age=aHit.y,power=aHit.z,past=min(uClock.z,1.);
    float t=past>0.?min(age/uClock.z,1.):0.;
    // Without a past, the curtains stay longer and are all there is to see.
    float flash=(1.-exp(-30.*age-.4))*exp(-mix(2.,5.,past)*age)*max(1.-age,0.)*(1.-.8*held);
    vec2 lane=laneAt(int(aHit.x));
    Place place=placeAt(lane.x+x*lane.y*.96,t);
    // Without its share toward the viewer, so that it does not spread beyond its lane.
    vec3 p=place.position,ahead=vec3(uScene[0].w,uScene[1].w,uScene[2].w),up=mix(vec3(0.,1.,0.),place.normal,uForms.y);
    up-=ahead*dot(up,ahead);
    float tall=mix(.1,1.,power)*(uForm.x*flash+uForm.y*past*(1.-.5*held)*(1.-.5*t));
    vec4 base=toClip(p),top=toClip(p+up*tall*place.gain+normalize(place.alongT)*uForm.z*power*flash);
    // The line covers a short time, so that dense hits stay apart at any distance.
    float width=min(length(between(base,toClip(p+place.alongT*mix(.018,.06,power)/max(uClock.z,.5)))),6.*uStroke);
    float drawn=max(width,uEmission>0.?2.:1.),margin=drawn*.5+1.;
    vec2 across=between(base,toClip(p+place.alongS*.01)),along=across/max(length(across),1e-5),upward=vec2(-along.y,along.x);
    vec2 shift=between(base,top); float rise=dot(shift,upward),side=float(gl_VertexID&1)*2.-1.;
    bool raise=rise*side>0.; // The curtain stands on either side of the line, as seen on the screen.
    // It narrows to nothing where the line itself runs upright.
    shift-=along*dot(shift,along)*(1.-smoothstep(0.,.7,abs(rise)/max(length(shift),1e-3)));
    vec4 clip=base;
    clip.xy+=(upward*side*margin+(raise?shift:vec2(0.)))*2./uScreen*clip.w; clip.z=raised(p,.004)*clip.w;
    vAt=vec4(x,(raise?rise:0.)+side*margin,drawn*.5,rise<0.?min(rise,-1.):max(rise,1.)); vSeed=aHit.x*9.+power*60.;
    vColor=paletteAt(aHit.w);
    vHit=vec4(t,past*mix(.12,1.,power*power)*(1.-.7*held),mix(.2,1.,power)*flash,width/drawn*nearFade(base.w*2.)*fading(t)*uForm.w);
    gl_Position=clip;
}`;
const CURTAIN_FRAGMENT = `${SCENE_GLSL}
in vec3 vColor; in vec4 vAt,vHit; flat in float vSeed; out vec4 outColor;
void main() {
    float x=vAt.x,wall=vHit.y,flash=vHit.z,high=clamp(vAt.y/vAt.w,0.,1.),low=1.-high;
    float line=clamp(vAt.z+.5-abs(vAt.y),0.,1.),above=clamp(vAt.y*sign(vAt.w)+.5,0.,1.);
    // Folds of uneven height, which part into fine rays further up.
    float folds=.6*sin(x*5.+vSeed)+.4*sin(x*13.-vSeed*1.7),rays=.5+.3*sin(x*31.+4.*folds)+.2*sin(x*57.-vSeed);
    float left=max(1.-high/(.82+.18*folds),0.),root=exp(-32.*high);
    float body=above*(.5*wall*low*low+.8*flash*left*left*mix(1.,rays,.8*smoothstep(0.,.6,high)));
    float light=min(max(line*max(wall,flash),body),1.)*(1.-smoothstep(.75,1.,abs(x)))*vHit.w;
    vec3 color=aged(vColor,max(vHit.x,high));
    outColor=uEmission>0.?vec4(color,1.)*light*(.1+.6*wall+flash*(.15+2.*root)):vec4(heated(color,.45*wall*(1.-vHit.x)+flash*(.3+.7*root)),1.)*light;
}`;

const LINE_GLSL = `
uniform vec4 uLines[${LINE_LIMIT}]; // Place in time, opacity, width, opacity of the lamps. The first is the present.`;
const LINE_VERTEX = `${SCENE_GLSL}${FIELD_GLSL}${STROKE_VERTEX}${LINE_GLSL}
out float vS,vOpacity; flat out float vPresent;
void main() {
    vec4 line=uLines[gl_InstanceID];
    vS=float(gl_VertexID>>1)/${LINE_SEGMENTS}.; vOpacity=line.y; vPresent=gl_InstanceID==0?1.:0.;
    Place place=placeAt(vS,line.x);
    gl_Position=strokeAt(place.position,place.alongS*.01,line.z,float(gl_VertexID&1)*2.-1.);
    if (vPresent>0.) vStroke.z=1.; // Bright at any distance.
}`;
const LINE_FRAGMENT = `${SCENE_GLSL}${FIELD_GLSL}${PALETTE_GLSL}${LANE_GLSL}${STROKE_FRAGMENT}
in float vS,vOpacity; flat in float vPresent; out vec4 outColor;
void main() {
    float strike=vPresent*strikeAt(vS),cover=strokeCover()*vOpacity;
    vec3 color=toneAt(vS);
    if (uEmission>0.) outColor=vec4(color,1.)*cover*(vPresent>0.?.35+2.5*strike:.12);
    else outColor=vec4(heated(mix(uInk,color,.75),vPresent*(.4+.6*strike)*strokeCore()),1.)*cover;
}`;

// Lamps where the beats cross the sides of the lanes.
const LAMP_VERTEX = `${SCENE_GLSL}${FIELD_GLSL}${PALETTE_GLSL}${LANE_GLSL}${LINE_GLSL}
uniform float uAcross; // Lamps of a row.
out vec2 vAt; out vec3 vColor; out float vShown;
void main() {
    int across=int(uAcross); vec4 line=uLines[1+gl_InstanceID/across];
    float s=float(gl_InstanceID%across)/uShape.y;
    vec3 p=placeAt(s,line.x).position; vec4 clip=toClip(p);
    float size=5.*uStroke*clamp(uReach/clip.w,.3,2.),drawn=max(size,3.);
    vAt=vec2(gl_VertexID&1,gl_VertexID>>1)*2.-1.; vColor=toneAt(s);
    vShown=line.w*size*size/(drawn*drawn)*nearFade(clip.w);
    clip.xy+=vAt*drawn*2./uScreen*clip.w; clip.z=raised(p,.004)*clip.w;
    gl_Position=clip;
}`;
const LAMP_FRAGMENT = `${SCENE_GLSL}
in vec2 vAt; in vec3 vColor; in float vShown; out vec4 outColor;
void main() {
    float d=dot(vAt,vAt),light=exp(-d*5.)*(1.-smoothstep(.6,1.,d))*vShown;
    outColor=vec4(uEmission>0.?vColor:heated(vColor,exp(-d*14.)*.5),1.)*light*(uEmission>0.?.5:1.);
}`;

// Detected hits are at least about half sure. Their differences are spread over the whole range.
function powerOf(strength) {
    const x = Math.max(0, (strength - .35) / .65);
    return .1 + .9 * x * x * (3 - 2 * x);
}

/** Writes [lane, age in seconds, power, _] of the hits of the last `span` seconds into `out` and returns their number. */
export function readHits(plugin, now, span, out) {
    const { eventTime, eventTimelineOffset, eventBand, eventStrength, timelineBeats } = plugin;
    const oldest = plugin.midiSnapshot ? Math.max(plugin.oldestSerial(), plugin.midiFirstSerial) : plugin.oldestSerial();
    let count = 0;
    for (let serial = plugin.eventSerial - 1; serial >= oldest && count < out.length / 4; serial--) {
        const index = serial % eventTime.length;
        const age = now - eventTime[index] - (timelineBeats ? eventTimelineOffset[index] : 0);
        if (age > span + 1) break; // Hits arrive nearly in order.
        if (age < 0 || age > span) continue;
        out[count * 4] = eventBand[index];
        out[count * 4 + 1] = age;
        out[count * 4 + 2] = powerOf(Math.min(1, eventStrength[index]));
        count++;
    }
    return count;
}

/** Ages in seconds of the beats of the last `span` seconds. */
export function beatAges(plugin, now, span) {
    const ages = [];
    const add = age => { if (age <= span && age >= 0) ages.push(age); };
    if (!plugin.midiSnapshot) {
        const correction = Math.exp((plugin.timelineChangeTime - performance.now()) / 100);
        for (const beat of plugin.timelineBeats ?? []) add(now - beat.time - beat.displayOffset * correction);
        return ages;
    }
    const audioNow = plugin.timelineBeats ? now - plugin.timelineOffset : now;
    const quarterAt = time => plugin.midiSnapshot.beatAt(plugin.midiClockAt(time).position).quarter;
    // The steps stay at the same times, so that the lines do not tremble.
    let step = Math.ceil(Math.max(audioNow - span, plugin.midiClockAnchors[0].start) / MIDI_STEP);
    let quarter = quarterAt(step * MIDI_STEP);
    while (step * MIDI_STEP < audioNow) {
        const next = quarterAt((step + 1) * MIDI_STEP);
        const whole = Math.floor(next);
        if (whole > quarter && next - quarter < 1) add(audioNow - (step + (whole - quarter) / (next - quarter)) * MIDI_STEP);
        quarter = next;
        step++;
    }
    return ages;
}

export class RhythmContent extends PlacedContent {
    constructor() {
        super();
        this.hits = new Float32Array(HIT_LIMIT * 4);
        this.lines = new Float32Array(LINE_LIMIT * 4);
        this.strike = new Float32Array(4);
        this.tone = new Float32Array(4);
        this.newer = new Int16Array(4);
        this.beatLight = 0;
    }

    create(stage, scope) {
        super.create(stage, scope);
        ({ array: this.array, buffer: this.buffer } = instanceArray(stage.gl, scope, HIT_LIMIT));
    }

    update(item, { plugin }, time, aspect) {
        const { dm, layout, ts, height } = item.params;
        if (plugin.dm !== dm) plugin.setParameters({ dm });
        this.lanes = plugin.lanes.names;
        const long = ringLong(item.params, aspect);
        const past = layout === 'tunnel' ? tunnelPast(item.params) : 0;
        const frameKey = `${layout} ${ts} ${aspect} ${long} ${past}`;
        if (this.frameKey !== frameKey) {
            this.frameKey = frameKey;
            this.frameRunway(layout, ts, aspect, long, past);
        }
        this.valueLength = valueLength(layout, height);
        this.follow(plugin, time);
        const read = readHits(plugin, this.now, Math.max(ts, STRIKE_SECONDS), this.hits);
        // The newest come first.
        const within = span => { let count = 0; while (count < read && this.hits[count * 4 + 1] < span) count++; return count; };
        this.hitCount = within(ts);
        this.strikeCount = within(STRIKE_SECONDS);
        this.strikeLanes();
        this.holdBack(ts);
        this.beats = ts > 0 ? beatAges(plugin, this.now, ts) : [];
        // The rows of the quiet runway give way to the beats.
        const passed = time - this.time || 0;
        this.beatLight = this.beats.length ? Math.min(1, this.beatLight + passed * 2) : Math.max(0, this.beatLight - passed * 2);
        this.time = time;
    }

    // Sets the size of the runway, and an outline that keeps all of it in the frame from the natural view.
    frameRunway(layout, ts, aspect, long, past) {
        const size = { ...layoutSize(layout, ts, Math.max(1, aspect)), aspect, long };
        if (isOpen(layout)) {
            // A tall frame has a narrow and long runway.
            const narrow = Math.max(.5, Math.min(1, aspect));
            size.width *= .62 * narrow;
            size.depth *= 2 / narrow;
        }
        this.frame(layout, size, 0);
        if (layout === 'tunnel') {
            this.outline = tunnelOutline(size, past);
            return;
        }
        this.outline = [];
        for (let i = 0; i <= 24; i++) {
            const { position: [x, y, z] } = place(layout, i / 24, 0, size);
            this.outline.push([x, y, z], place(layout, i / 24, 1, size).position);
            // Curtains at the sides may leave a frame that is filled by the runway.
            if (!isOpen(layout) || i > 6 && i < 18) this.outline.push([x, y + CURTAIN_ROOM[layout], z]);
            if (layout === 'ring') this.outline.push([x, y, z * RING_NAMES]);
        }
        if (isOpen(layout)) this.outline.push(...[-.4, .4].map(x => [x * size.width, -.14, size.depth / 2 + .1])); // The names.
    }

    // Follows the clock of the hits without the jitter of its messages.
    follow(plugin, time) {
        const now = plugin.audioNow() + (plugin.timelineBeats ? plugin.timelineOffset : 0);
        const passed = time - this.time;
        const late = now - this.now - passed;
        this.now = Math.abs(late) < .25 ? this.now + passed + late * Math.min(1, passed * 4) : now;
    }

    strikeLanes() {
        const { hits, strike } = this;
        strike.fill(0);
        for (let i = 0; i < this.strikeCount * 4; i += 4) {
            strike[hits[i]] = Math.max(strike[hits[i]], hits[i + 2] * Math.exp(-7 * hits[i + 1]));
        }
    }

    // Neighbors in a lane hold back each other's light, the stronger one more, so that a busy lane does not become a wall.
    holdBack(ts) {
        const { hits, newer } = this;
        newer.fill(-1);
        for (let i = 0; i < this.hitCount * 4; i += 4) {
            const lane = hits[i], j = newer[lane];
            newer[lane] = i;
            if (j < 0) continue;
            const near = 2 * Math.max(0, 1 - (hits[i + 1] - hits[j + 1]) / (ts * CROWDED)) / (hits[i + 2] + hits[j + 2]);
            hits[j] = lane + Math.max(hits[j] - lane, Math.min(.99, near * hits[i + 2]));
            hits[i] = lane + Math.min(.99, near * hits[j + 2] * Math.min(1, hits[j + 1] * 4)); // Gently after a new hit.
        }
    }

    prepare(view, item) {
        super.prepare(view, item);
        const { gl } = view.stage;
        const { layout, ts } = item.params;
        const { hits, tone, strike, lines } = this;
        const lanes = this.lanes.length, count = Math.max(this.hitCount, this.strikeCount);
        const paint = paintOf(item.palette, this.time);
        for (let lane = 0; lane < lanes; lane++) tone[lane] = paint.source === 1 ? strike[lane] : lane / (lanes - 1);
        for (let i = 0; i < count * 4; i += 4) hits[i + 3] = paint.source === 1 ? hits[i + 2] : Math.floor(hits[i]) / (lanes - 1);
        this.palette.update(gl, paint.key, paint.colorAt);
        this.field.set([0, 0, ts, 0, 0, 0, 0, 0, 0, lanes, isOpen(layout) ? 0 : CYCLIC, 1, 0, 1.3 * Math.min(1, ts), 0, 0]);
        gl.bindBuffer(gl.ARRAY_BUFFER, this.buffer);
        gl.bufferSubData(gl.ARRAY_BUFFER, 0, hits, 0, count * 4);
        lines.set([0, 1, 4, 0]);
        this.lineCount = 1;
        if (item.params.floor === 'off' || ts === 0) return;
        const add = (t, light, line) => {
            if (this.lineCount === LINE_LIMIT) return;
            const shown = light * (1 - t) ** 1.3;
            lines.set([t, shown * line, 1.6, shown], this.lineCount++ * 4);
        };
        for (const age of this.beats) add(age / ts, this.beatLight, .5);
        for (let age = this.now % (1 / QUIET_ROWS_PER_SECOND); age < ts && this.beatLight < 1; age += 1 / QUIET_ROWS_PER_SECOND) {
            add(age / ts, 1 - this.beatLight, .25);
        }
    }

    gridKey(item) {
        return `${this.lanes} ${item.params.layout} ${item.params.ts > 0}`;
    }

    gridLines({ params }) {
        if (params.ts === 0) return [];
        const count = this.lanes.length;
        return Array.from({ length: isOpen(params.layout) ? count + 1 : count }, (_, i) => [0, i / count, .9, 1.2]);
    }

    draw(view, item) {
        const { gl } = view.stage;
        const { floor, layout, ts } = item.params;
        const scene = view.pass === 'scene';
        const pieces = layout === 'flat' ? 1 : layout === 'valley' ? 8 : 24;
        const light = scene ? 'translucent' : 'additive';
        const across = (LINE_SEGMENTS + 1) * 2;
        const rise = layout === 'flat' ? 1.6 : layout === 'valley' ? 1.2 : 1;
        super.draw(view, item);
        const lines = this.use(view, 'rhythm-lines', LINE_VERTEX, LINE_FRAGMENT, light);
        gl.uniform4fv(lines.uStrike, this.strike);
        gl.uniform4fv(lines.uTone, this.tone);
        gl.uniform4fv(lines.uLines, this.lines);
        gl.drawArraysInstanced(gl.TRIANGLE_STRIP, 0, across, this.lineCount);
        if (this.lineCount > 1) {
            const lamps = this.lanes.length + (isOpen(layout) ? 1 : 0);
            const uniforms = this.use(view, 'rhythm-lamps', LAMP_VERTEX, LAMP_FRAGMENT, light);
            gl.uniform4fv(uniforms.uTone, this.tone);
            gl.uniform4fv(uniforms.uLines, this.lines);
            gl.uniform1f(uniforms.uAcross, lamps);
            gl.drawArraysInstanced(gl.TRIANGLE_STRIP, 0, 4, lamps * (this.lineCount - 1));
        }
        // Prepared before the first hit needs it.
        const hits = this.use(view, 'rhythm-hits', CURTAIN_VERTEX, CURTAIN_FRAGMENT, light, this.array);
        gl.uniform2f(hits.uForms, pieces, layout === 'tunnel' ? 1 : 0);
        const curtains = (count, height, wall, reach, share) => {
            if (!count) return;
            gl.uniform4f(hits.uForm, this.valueLength * height, this.valueLength * wall, reach, share);
            gl.drawArraysInstanced(gl.TRIANGLE_STRIP, 0, (pieces + 1) * 2, count);
        };
        if (floor !== 'off') curtains(this.strikeCount, 0, 0, -.3, .5);
        if (floor === 'mirror' && scene) curtains(this.strikeCount, -.25, 0, 0, .5);
        curtains(ts > 0 ? this.hitCount : this.strikeCount, rise, .24, 0, 1);
    }

    labels({ params: { layout } }) {
        const { size, lanes } = this;
        const gap = Math.min(1, size.width); // Smaller under the narrow runway of a tall frame.
        return lanes.map((text, lane) => {
            // The names of the tunnel stand on the wall behind the present.
            const { position: [x, y, z], normal } = place(layout, (lane + .5) / lanes.length, layout === 'tunnel' ? .1 : 0, size);
            if (isOpen(layout)) return { text, position: [x, y - (.08 * LABEL_SLOPE + .03) * gap, z + .08 * gap] };
            if (layout === 'ring') return { text, position: [x * 1.2, y, z * RING_NAMES] };
            return { text, position: [x, y, z], outward: normal };
        });
    }
}
