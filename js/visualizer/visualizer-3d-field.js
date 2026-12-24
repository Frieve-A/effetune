// Draws values over a position and time as bars, lines, a surface, or ribbons, on any layout.
import { dot, layoutSize, valueLength, outlinePoints, tunnelOutline, tunnelPast, floorLevel, place, foldsOf, uToS, isOpen, ringLong, LABEL_SLOPE } from './visualizer-3d-math.js';
import {
    SCENE_GLSL, FIELD_GLSL, FLIP_GLSL, PALETTE_GLSL, STROKE_VERTEX, STROKE_FRAGMENT, BOX_VERTEX, HISTORY_POINTS, HISTORY_RATE,
    HistoryTexture, PlacementTexture, PaletteTexture, FloorGrid, Keyboard, Bursts, useField, paintOf
} from './visualizer-gl-parts.js';

// The most rows of the past, and the rows on a sphere, where they stay at their latitudes.
const ROW_LIMITS = { bars: [22, 9], lines: [60, 28], surface: [72, 32], ribbons: [150, 40] };
const SPHERE_LANES = 256; // Around the whole sphere.
const COLUMNS = HISTORY_POINTS * 2;
const WRAPS = { mirror: 1, gap: 2, cyclic: 3 };

// Shaders of lanes and of points leave out the other way of reading, as compiling both takes seconds on some GPUs.
const fieldVertex = laned => `${SCENE_GLSL}
#define LANED ${laned}
${FIELD_GLSL}${FLIP_GLSL}
// A wave is as strong as its swing around a point, and not silent where it crosses zero.
float strengthOf(Reading reading,float u,float age) {
    if (uPaint.z==0.) return reading.value;
    float power=0.;
    for (int i=-2;i<=2;i++) { float value=readAt(u+float(i)*.02,age).value; power+=value*value; }
    return min(sqrt(power*.4),1.);
}`;
const LANE_VERTEX = fieldVertex(true), POINT_VERTEX = fieldVertex(false);
const FIELD_FRAGMENT = `${SCENE_GLSL}${PALETTE_GLSL}
uniform vec4 uField[4];
out vec4 outColor;
float fading(float t) { return pow(max(1.-t,1e-4),uField[3].y); }
// Toward silence, a color sinks into the skeleton of the picture, which has a touch of it.
vec3 toneOf(vec3 data,float value,float t) {
    vec3 color=aged(paintOf(uField[3].x,data.x,value,data.z),t);
    return mix(mix(mix(uInk,presentInk(),exp(-t*40.)),color,.6),color,smoothstep(.015,.14,abs(data.y)));
}`;

// The core of a sphere, from which everything rises, hides what lies behind it.
const CORE_COLUMNS = 96, CORE_ROWS = 24; // Around it, and from its equator to a pole.
const CORE_VERTEX = `${SCENE_GLSL}${FIELD_GLSL}${FLIP_GLSL}
out vec3 vNormal,vWorld;
void main() {
    Place place=placeAt(float(gl_InstanceID+(gl_VertexID&1))/${CORE_COLUMNS}.,float(gl_VertexID>>1)/${CORE_ROWS}.);
    vNormal=turned(place.normal);
    vWorld=flipped((place.position+place.normal*place.gain*uShape.x*uPaint.z)*.997); gl_Position=toClip(vWorld);
}`;
const CORE_FRAGMENT = `${SCENE_GLSL}${FLIP_GLSL}
in vec3 vNormal,vWorld; out vec4 outColor;
void main() {
    float graze=1.-clamp(dot(normalize(vNormal),normalize(uEye-vWorld)),0.,1.),rim=.25*graze*graze+.75*pow(graze,6.);
    vec3 color=mix(vec3(.04,.05,.19),vec3(.3,.34,.95),rim);
    outColor=uEmission>0.?vec4(color,1.)*rim*.5:vec4(color,1.)*shownAt(vWorld);
}`;

// Columns stand on the points of the data and between them.
const COLUMN = `
uniform float uStride; // 1, or 2 for only those on the points.
float columnAt() {
    float s=(float(gl_VertexID>>1)*uStride-uStride+(uShape.z==1.?1.5:1.))/${COLUMNS}.;
    return uShape.z>0.?fract(s):clamp(s,0.,1.);
}`;
const LINE_SHAPE = `${COLUMN}
out vec3 vData; out float vT,vShown;
void main() {
    float s=columnAt(),side=float(gl_VertexID&1);
    vec2 row=rowAt(float(gl_InstanceID)),data=dataAt(s);
    Place place=placeAt(s,row.x); Reading reading=readAt(data.x,row.y);
    float value=reading.value*data.y,scale=uShape.x*place.gain;
    vData=vec3(data.x,strengthOf(reading,data.x,row.y)*data.y,reading.mark); vT=row.x;`;
// A curtain hangs from every line to the base and hides the rows behind it.
const CURTAIN_VERTEX = `${POINT_VERTEX}
out float vHeight; out vec3 vWorld;${LINE_SHAPE}
    vWorld=flipped(place.position+place.normal*scale*mix(uPaint.z,value,side));
    vHeight=side; vShown=data.y; gl_Position=toClip(vWorld);
}`;
const CURTAIN_FRAGMENT = `${FIELD_FRAGMENT}${FLIP_GLSL}
in vec3 vData,vWorld; in float vT,vShown,vHeight;
void main() {
    float front=exp(-vT*30.),level=abs(vData.y);
    float fill=mix(.1*level*vHeight*(1.-vT)*(1.-vT),smoothstep(0.,.12,level)*mix(.06+.06*uField[3].z,.72,pow(max(vHeight,0.),1.4)),front)*vShown*shownAt(vWorld);
    vec3 color=toneOf(vData,vData.y*(uField[3].x==1.?vHeight:1.),vT);
    outColor=uEmission>0.?vec4(color,1.)*fill*.06:vec4(color*fill,fill);
}`;
const LINE_VERTEX = `${POINT_VERTEX}${STROKE_VERTEX}
vec2 towards(vec4 from,vec3 p) { vec4 to=toClip(p); return normalize((to.xy*from.w-from.xy*to.w)*uScreen+1e-9); }
${LINE_SHAPE}
    vec3 p=flipped(place.position+place.normal*scale*value);
    float turn=(dataAt(s+.0005).x-dataAt(s-.0005).x)*1000.,slope=turn*reading.slope,steep=abs(turn)*reading.steep;
    vec3 along=turned(place.alongS+place.normal*scale*slope)*.002;
    vec3 beside=turned(place.alongS+place.normal*scale*(slope<0.?-steep:steep))*.002;
    float front=exp(-row.x*90.);
    // In a narrow picture the peaks stand closer together, so their lines are finer and glow less.
    float room=uRows.x>0.?1.:clamp(uScreen.x/uScreen.y*.7,.6,1.);
    // Seen from the side, only specks of the past lines would stick out at the ends of an open layout.
    float ends=uShape.z>0.?1.:smoothstep(0.,.02,min(s,1.-s));
    vShown=data.y*shownAt(p)*mix(fading(row.x*row.x)*(.5+.5*abs(value))*ends,1.,front)*(uEmission>0.?room*room:1.);
    // On a sphere, which stays round, the lines swell with the sound instead. Waves would only tear them at every zero.
    float swell=uRows.x>0.?1.+(uPaint.z<0.?.3:abs(vData.y))*mix(.8,2.6,front):1.;
    gl_Position=strokeAt(p,along,mix(1.2+.5*abs(value),3.*room,front)*swell,side*2.-1.);
    // At a bend the sides move apart, so that a fine line keeps its width along a steep peak.
    vec4 middle=toClip(p);
    float bend=abs(dot(towards(middle,p+along),towards(middle,p+beside)));
    gl_Position.xy=mix(middle.xy,gl_Position.xy,min(1./max(bend,.01),mix(4.,1.,front)));
}`;
const LINE_FRAGMENT = `${FIELD_FRAGMENT}${STROKE_FRAGMENT}
in vec3 vData; in float vT,vShown;
void main() {
    float level=abs(vData.y),front=exp(-vT*90.),cover=strokeCover()*vShown;
    vec3 color=heated(toneOf(vData,vData.y,vT),mix(.5*level*level*level,.4+.45*level*level,front)*mix(.4,1.,strokeCore()));
    if (uEmission>0.) {
        float light=mix(level*level*.5,.2+.9*level*level,front);
        outColor=vec4(toneOf(vData,vData.y,vT)*light,light)*cover;
    } else outColor=vec4(color,1.)*cover;
}`;

const SURFACE_VERTEX = `${POINT_VERTEX}${COLUMN}
out vec3 vData,vNormal,vWorld; out float vT,vRow,vShown,vCrest;
void main() {
    float s=columnAt(),index=float(gl_InstanceID+(gl_VertexID&1));
    vec2 row=rowAt(index),data=dataAt(s);
    Place place=placeAt(s,row.x); Reading reading=readAt(data.x,row.y);
    float value=reading.value*data.y,scale=uShape.x*place.gain,near=max(row.y-uRows.z,0.),far=min(row.y+uRows.z,uClock.z);
    float slopeS=(dataAt(s+.0005).x-dataAt(s-.0005).x)*1000.*reading.slope;
    float slopeT=far>near?(readAt(data.x,far).value-readAt(data.x,near).value)*uClock.z/(far-near):0.;
    // Both halves of a sphere meet without a crease.
    if (uRows.x>0.) slopeT*=smoothstep(0.,.1,row.x);
    vec3 across=place.alongS+place.normal*scale*slopeS,away=place.alongT+place.normal*scale*slopeT;
    vec3 normal=normalize(cross(across,away)+place.normal*1e-6);
    vec3 p=flipped(place.position+place.normal*scale*value);
    float upright=dot(normal,place.normal);
    vNormal=turned(normal*(upright<0.?-1.:1.)); vCrest=abs(upright*upright*upright);
    vData=vec3(data.x,strengthOf(reading,data.x,row.y)*data.y,reading.mark); vWorld=p; vT=row.x; vRow=index;
    vShown=data.y*shownAt(p)*nearFade(distance(p,uEye)); gl_Position=toClip(p);
}`;
const SURFACE_FRAGMENT = `${FIELD_FRAGMENT}
in vec3 vData,vNormal,vWorld; in float vT,vRow,vShown,vCrest;
void main() {
    vec3 normal=normalize(vNormal),toEye=normalize(uEye-vWorld);
    float level=abs(vData.y);
    vec3 color=toneOf(vData,vData.y,vT);
    // Fine lines at equal times trace the relief.
    float line=1.-smoothstep(.4,1.4,(.5-abs(fract(vRow)-.5))/max(fwidth(vRow),1e-4));
    line*=.35*(1.-smoothstep(.25,.7,fwidth(vRow)));
    float opacity=fading(vT)*mix(.3+.7*smoothstep(0.,.35,level),1.,exp(-vT*60.))*vShown;
    // The light runs along the crests and leaves the slopes darker, so that ridges look round.
    float crest=level*level*vCrest;
    vec3 body=lit(color*(.3+level),normal,toEye);
    body=heated(mix(body,color,.3*level),.1*level*level+.4*crest+line*(.06+.3*level));
    if (uEmission>0.) {
        float light=(level*level*(.2+.2*line)+.4*crest)*opacity;
        outColor=vec4(color*light,light);
    } else outColor=vec4(body,1.)*opacity;
}`;
// The surface of a sphere is a film of light, which is seen through. Its opacity is its brightness, on any background.
const FILM_FRAGMENT = `${FIELD_FRAGMENT}
in vec3 vData,vNormal,vWorld; in float vT,vShown;
void main() {
    float level=abs(vData.y),shade=pow(level,.4),now=exp(-vT*(40.-28.*level));
    float graze=1.-min(abs(dot(normalize(vNormal),normalize(uEye-vWorld))),1.),rim=graze*graze*graze;
    // Layers leave the present and stream to the poles at the pace of the values.
    float seconds=uField[0].z,count=clamp(round(20./max(seconds,.1)),1.,10.),wave=(vT*seconds-uField[0].w)*count;
    float crest=.5+.5*cos(wave*6.28319),layer=seconds>0.?crest*crest*crest*(1.-smoothstep(.2,.5,fwidth(vT*seconds*count))):0.;
    vec3 color=aged(paintOf(uField[3].x,vData.x,shade*mix(.55,1.,max(layer,now*level)),vData.z),vT);
    float opacity=(.12+.45*shade*shade+(.1+.35*shade)*layer+.4*rim+.2*now*shade)*(1.-.4*vT);
    opacity=min(opacity,.95)*vShown;
    if (uEmission>0.) {
        float light=(.05+.3*rim+.3*now*level)*opacity;
        outColor=vec4(color*light,light);
    } else outColor=vec4(heated(color,.3+.2*shade*layer+.3*now*level),1.)*opacity;
}`;

const SEEN = `
// What stands behind the horizon of a sphere sinks into the dark.
float seenAt(vec3 p,vec3 normal) {
    float side=uRows.x>0.?smoothstep(-.3,.1,dot(turned(normal),normalize(uEye-p))):1.;
    return side*shownAt(p)*nearFade(distance(p,uEye));
}`;
const BAR_VERTEX = `${LANE_VERTEX}${SEEN}${BOX_VERTEX}
uniform float uLaneCount;
out vec3 vData,vNormal; out vec4 vFace; out float vT,vShown;
void main() {
    int count=int(uLaneCount); float index=float(gl_InstanceID/count);
    vec2 lane=laneAt(gl_InstanceID%count),row=rowAt(index);
    float cell=uRows.x>0.?1./uRows.x:uClock.z>0.?min(uRows.z/uClock.z,1.):1.;
    // Past bars are a little narrower, so that they slide out of the front ones.
    float wide=lane.y*(index<.5?.8:.74),far=min(row.x+cell*(index<.5?.7:.66),1.);
    float u=dataAt(lane.x).x;
    Reading reading=readAt(u,row.y);
    Place middle=placeAt(lane.x,(row.x+far)*.5);
    vec3 view=vec3(uEye.x,(uEye.y-uFlip.y)*uFlip.x,uEye.z)-middle.position;
    // A negative value grows downward, so the foot is the upper end of its bar.
    float grows=reading.value<0.?-1.:1.,over=dot(view,middle.normal)-uShape.x*reading.value*middle.gain;
    vec3 facing=vec3(dot(view,middle.alongS)>0.?1.:-1.,over*grows>0.?1.:-1.,dot(view,middle.alongT)>0.?1.:-1.);
    int axis; vec3 corner=boxCorner(gl_VertexID,facing,axis);
    Place place=placeAt(lane.x+corner.x*wide,corner.z<0.?row.x:far);
    float up=corner.y*.5+.5;
    vec3 p=flipped(place.position+place.normal*((reading.value*uShape.x+.004)*place.gain*up));
    vNormal=turned(axis==0?normalize(middle.alongS)*corner.x:axis==1?middle.normal*corner.y*grows:normalize(middle.alongT)*corner.z);
    vData=vec3(u,reading.value,reading.mark); vFace=vec4(boxFace(corner,axis),up,axis==1?1.:0.);
    vT=row.x; vShown=seenAt(p,middle.normal); gl_Position=toClip(p);
}`;
// Columns of light: the color reaches down to the foot, and the light gathers at the head.
const BAR_FRAGMENT = `${FIELD_FRAGMENT}
in vec3 vData,vNormal; in vec4 vFace; in float vT,vShown;
void main() {
    float level=abs(vData.y),height=clamp(vFace.z,0.,1.),cap=vFace.w;
    vec3 color=paintOf(uField[3].x,vData.x,level*mix(height,1.,cap),vData.z);
    vec2 inside=(1.-abs(vFace.xy))/max(fwidth(vFace.xy),vec2(1e-4));
    float edge=1.-smoothstep(.5,1.6,min(inside.x,inside.y)),head=mix(pow(height,2.+10.*level),1.,cap);
    float face=.6+.4*max(dot(normalize(vNormal),uLight),0.);
    vec3 body=heated(color,(.5*head+.2*edge*height)*level+.2*cap*pow(level,4.))*mix(.4,1.,height)*mix(face,1.,.5*head);
    float opacity=fading(vT)*.97*smoothstep(.01,.12,level)*vShown;
    if (opacity<.004) discard;
    if (uEmission>0.) {
        float light=level*(.05+.6*head*level+.15*edge*height)*opacity;
        outColor=vec4(color*light,light);
    } else outColor=vec4(body,1.)*opacity;
}`;

const BAND = `${SEEN}
uniform float uNotes; // 1 for the ribbons of notes: loud ones are much wider than quiet ones.
out vec3 vData; out float vT,vShown,vOn,vRise,vInside; // vInside falls to a half at the ends of a sound.
// The middle, half width, and time of this ribbon in a row.
vec3 bandAt(float index) {
    vec2 lane=laneAt(gl_InstanceID),row=rowAt(index);
    float u=dataAt(lane.x).x,sum=1e-4,squares=0.,rise=0.,spread=uRows.z*min(index,1.)*(1.+.5*uNotes);
    Reading reading=readAt(u,row.y);
    // The mean height near this row, weighted by itself: a ribbon is smooth and keeps its height up to its ends.
    for (int i=-3;i<=3;i++) {
        float near=i==0?reading.value:readAt(u,clamp(row.y+float(i)*spread,0.,uClock.z)).value;
        sum+=near; squares+=near*near; rise+=i>0?max(reading.value-near,0.):0.;
    }
    float value=squares/sum;
    vData=vec3(u,value,reading.mark); vT=row.x;
    vOn=smoothstep(.02,.06,reading.value); vRise=rise/3.; vInside=min(sum/(7.*value+1e-4),1.);
    float wide=uNotes>0.?.4+1.6*value:.7+.7*sqrt(value);
    return vec3(lane.x,lane.y*wide*smoothstep(.02,.2,value),row.x);
}
`;
// A streak of light with a hot core and firm edges.
const RIBBON_VERTEX = `${LANE_VERTEX}${BAND}
out float vAcross;
void main() {
    vec3 band=bandAt(float(gl_VertexID>>1));
    vAcross=float(gl_VertexID&1)*2.-1.;
    Place place=placeAt(band.x+vAcross*band.y,band.z);
    // Neighbors may touch, so every other one lies a little higher.
    vec3 p=flipped(place.position+place.normal*(vData.y*uShape.x*place.gain+.006+.004*float(gl_InstanceID&1)));
    vShown=seenAt(p,place.normal); gl_Position=toClip(p);
}`;
const RIBBON_FRAGMENT = `${FIELD_FRAGMENT}
in vec3 vData; in float vT,vShown,vAcross,vOn,vRise;
void main() {
    float level=vData.y,across=abs(vAcross),pixel=max(fwidth(vAcross),1e-4),opacity=fading(vT)*vShown;
    // Quiet parts fade away, and a loud ribbon ends in a firm edge.
    opacity*=smoothstep(.03,.2,level)*clamp((vOn-.5)/max(fwidth(vOn),1e-4)+.5,0.,1.);
    if (opacity<.004) discard;
    vec3 color=paintOf(uField[3].x,vData.x,level,vData.z);
    // The present is a belt around a sphere, whatever time it shows.
    float front=exp(-5.*vT*(uField[1].x>0.?4.:uField[0].z)),rise=smoothstep(.1,.5,vRise);
    float edge=1.-smoothstep(.6,1.8,(1.-across)/pixel);
    float core=mix(exp(-across*across*16.),.7,smoothstep(.25,.7,pixel))*smoothstep(.1,.7,level),hot=max(front*level,.5*rise);
    vec3 body=heated(color,.3*level)*(.4+.55*level)*(1.-.35*across*across);
    body=mix(body,heated(color,.45),edge*(.3+.7*level));
    body=mix(body,heated(color,.45+.5*hot),core);
    opacity*=.8+.2*level;
    if (uEmission>0.) {
        float light=(.2+.25*edge+core*(.5+.4*level+hot))*level*opacity;
        outColor=vec4(color*light,light);
    } else outColor=vec4(body,1.)*opacity;
}`;
// A band with a bright middle and darker sides, which set it apart from its neighbors.
// A quiet one is clear rather than dark, so that it does not cover the light behind it.
const NOTE_FRAGMENT = `${FIELD_FRAGMENT}
in vec3 vData; in float vT,vShown,vAcross,vOn,vRise;
void main() {
    float level=vData.y,across=vAcross*vAcross,strong=smoothstep(.1,.75,level);
    float opacity=fading(vT)*vShown*smoothstep(.03,.2,level)*clamp((vOn-.5)/max(fwidth(vOn),1e-4)+.5,0.,1.);
    opacity*=.3+.7*strong;
    if (opacity<.004) discard;
    vec3 color=aged(paintOf(uField[3].x,vData.x,level,vData.z),vT);
    float front=exp(-5.*vT*(uField[1].x>0.?4.:uField[0].z)),hot=strong*max(front,smoothstep(.1,.5,vRise));
    float core=exp(-across*14.)*strong;
    vec3 body=heated(color,.4*strong)*(.65+.2*strong)*(1.-.5*across);
    body=mix(body,heated(color,.68+.17*hot),core*(.7+.3*hot));
    if (uEmission>0.) {
        float light=(.15+core*(.4+.8*hot))*strong*opacity;
        outColor=vec4(color*light,light);
    } else outColor=vec4(body,1.)*opacity;
}`;
// The light that a ribbon casts on the base around it, five times as wide.
const GLOW_VERTEX = `${LANE_VERTEX}${BAND}
out float vAcross;
void main() {
    vec3 band=bandAt(float(gl_VertexID>>1));
    vAcross=float(gl_VertexID&1)*10.-5.;
    Place place=placeAt(band.x,band.z);
    vec3 p=flipped(place.position+place.alongS*vAcross*band.y+place.normal*.003);
    vShown=seenAt(p,place.normal); gl_Position=toClip(p);
}`;
const GLOW_FRAGMENT = `${FIELD_FRAGMENT}
in vec3 vData; in float vT,vShown,vAcross,vOn,vInside;
void main() {
    float across=abs(vAcross),level=vData.y;
    float light=exp(-across*.7)*(1.-smoothstep(2.,5.,across))*(.2+.4*level)*smoothstep(.05,.15,level)*vOn*vInside;
    light*=fading(vT)*vShown*(uEmission>0.?.15:1.);
    outColor=vec4(paintOf(uField[3].x,vData.x,level,vData.z),1.)*light;
}`;
// The light at the present of a ribbon always faces the viewer: rays that fade as they rise from it,
// or without a past a beam that is brightest at its head.
const BEAM_VERTEX = `${LANE_VERTEX}${BAND}
uniform float uBeam; // Its length for the value 1.
out vec3 vAt;
void main() {
    vec3 band=bandAt(0.);
    Place place=placeAt(band.x,0.);
    float wide=max(band.y*length(place.alongS),1e-5),tall=vData.y*uBeam*place.gain;
    vec3 view=normalize(vec3(uEye.x,(uEye.y-uFlip.y)*uFlip.x,uEye.z)-place.position),across=cross(place.normal,view);
    // A beam with a head that points at the viewer is still as long as it is wide.
    float slant=length(across),reach=max(tall/wide*slant,(1.-uNotes)*2.+1e-3),end=float(gl_VertexID>>1);
    across/=max(slant,1e-4);
    vAt=vec3(float(gl_VertexID&1)*8.-4.,mix(-4.,reach+4.,end),reach);
    vec3 p=flipped(place.position+place.normal*tall*end+(across*vAt.x+cross(view,across)*(end*8.-4.))*wide);
    vShown=seenAt(p,place.normal); gl_Position=toClip(p); gl_Position.z=raised(p,.03)*gl_Position.w;
}`;
const BEAM_FRAGMENT = `${FIELD_FRAGMENT}
uniform float uNotes;
in vec3 vData,vAt; in float vShown,vOn;
void main() {
    // The distance from the axis in half widths, and the place between the foot and the head.
    float off=length(vec2(vAt.x,vAt.y-clamp(vAt.y,0.,vAt.z))),up=clamp(vAt.y/vAt.z,0.,1.),level=vData.y;
    float core=exp(-off*off*7.),halo=exp(-off*1.3)*(1.-smoothstep(2.,4.,off));
    float bright=uNotes>0.?(1.-up)*(1.-up):mix(.4,1.,up*up);
    // Where the past begins, the ribbon meets the present in a point of light.
    float far=length(vAt.xy),spot=uNotes*exp(-far*far*2.6),around=uNotes*exp(-far*.8)*(1.-smoothstep(2.,4.,far));
    // Slightly rounded corners.
    vec2 box=vec2(vAt.x,max(max(vAt.y-vAt.z,-vAt.y)+1.,0.)); box*=box;
    float body=(1.-uNotes)*(1.-smoothstep(.7,1.2,dot(box,box)));
    float light=min((body*.5+core*.4+halo*.3)*bright+spot*.6+around*.4,1.)*smoothstep(.03,.15,level)*vOn*vShown;
    float heat=max(core*bright*bright,spot*1.2)*level;
    vec3 color=paintOf(uField[3].x,vData.x,level,vData.z);
    if (uEmission>0.) outColor=vec4(color,1.)*light*(.3+heat*2.);
    else outColor=vec4(heated(color,.35+.6*heat),1.)*light;
}`;

/** The base of a picture that stands on a layout: its frame, colors, and grid. */
export class PlacedContent {
    constructor() {
        this.placement = new PlacementTexture();
        this.palette = new PaletteTexture();
        this.grid = new FloorGrid();
        this.field = new Float32Array(16);
        this.textures = { placement: this.placement, palette: this.palette, history: this.placement, field: this.field };
    }

    create(stage, scope) {
        for (const part of [this.placement, this.palette, this.grid]) part.create(stage.gl, scope);
    }

    /** Sets `outline`, the points for the camera, and `floorLevel`. The values reach from `low` to `high`. */
    frame(layout, size, high, low = 0) {
        this.layout = layout;
        this.size = size;
        this.outline = outlinePoints(layout, size, high, low);
        this.floorLevel = floorLevel(this.outline);
    }

    prepare({ stage }, item) {
        this.placement.update(stage.gl, this.layout, this.size);
        this.grid.update(stage.gl, this.gridKey(item), () => this.gridLines(item));
    }

    draw(view, item) {
        if (view.pass === 'scene' && item.params.floor !== 'off') this.grid.draw(view, this.textures);
    }

    /** Starts a program with the state and the attributes it draws with. */
    use(view, name, vertex, fragment, state, array = null) {
        const { stage } = view;
        const uniforms = view.use(stage.program(name, vertex, fragment));
        stage.setState(state);
        useField(stage.gl, uniforms, this.textures);
        stage.gl.bindVertexArray(array);
        return uniforms;
    }

    labels() {
        return [];
    }
}

/** Content of a type whose feed writes rows of values: see LiveFeed in visualizer-3d-feeds.js. */
export class FieldContent extends PlacedContent {
    constructor(feed) {
        super();
        this.feed = feed;
        this.setup = feed.setup;
        this.history = new HistoryTexture();
        this.textures.history = this.history;
        this.keyboard = new Keyboard();
        this.flashes = new Bursts('flash');
        this.ripples = new Bursts('ripple');
    }

    create(stage, scope) {
        super.create(stage, scope);
        for (const part of [this.history, this.keyboard, this.flashes, this.ripples]) part.create(stage.gl, scope);
    }

    update(item, analyzer, time, aspect) {
        const { shape, layout, ts, height, kb, elevation } = item.params;
        const { feed } = this;
        this.keys = kb && isOpen(layout) ? feed.midiRange(item) : null;
        this.shape = shape;
        this.folds = foldsOf(layout);
        this.copies = !isOpen(layout) && feed.wrap === 'mirror' ? this.folds * 2 : 1;
        const long = ringLong(item.params, aspect);
        const past = layout === 'tunnel' ? tunnelPast(item.params) : 0;
        // From above, the values reach over their base, so that the labels rise with them.
        this.overhead = Math.max(0, (Math.sin(elevation * Math.PI / 180) - .7) / .3);
        const frameKey = `${shape} ${layout} ${ts} ${height} ${aspect} ${long} ${past} ${this.overhead} ${this.keys}`;
        if (this.frameKey !== frameKey) {
            this.frameKey = frameKey;
            this.past = ts > 0;
            // Without a past, the few notes that sound stand tall in the empty frame.
            const pillars = !ts && feed.wrap === 'gap' && isOpen(layout) && (shape === 'ribbons' || shape === 'bars');
            this.valueLength = this.beamLength = valueLength(layout, height) * (pillars ? 1.7 : 1);
            this.rays = shape === 'ribbons' && this.past && feed.wrap === 'gap';
            if (shape === 'ribbons' && this.past) {
                // The ribbons of notes lie on the base, and those of bands show their relief close to it.
                this.beamLength *= .35;
                this.valueLength *= this.rays ? .03 : .35;
            } else if (feed.wrap === 'gap' && (shape === 'lines' || shape === 'surface') && layout !== 'sphere') {
                // Lines and surfaces of notes are low ridges instead of thin blades.
                this.valueLength *= .6;
            } else if (layout === 'sphere') {
                // Low enough to stay round.
                this.valueLength *= .25;
            }
            const size = { ...layoutSize(layout, ts, aspect), aspect, long };
            // The ribbons of notes run far into the distance, in a tall frame no farther than in a wide one.
            if (this.rays && isOpen(layout)) size.depth = 1.4 * layoutSize(layout, ts, 1).depth;
            // Around the ring, the highest values are rare.
            this.high = this.valueLength * (layout === 'ring' ? .7 + .3 * this.overhead : 1);
            this.low = feed.signed && layout !== 'sphere' ? -this.high : 0;
            this.frame(layout, size, this.high, this.low);
            if (isOpen(layout)) this.frameFront();
            // Room for the labels.
            if (layout === 'ring') this.outline = this.outline.map(point => point.map(value => value * 1.08));
            if (layout === 'sphere') this.outline = this.outline.map(point => point.map(value => value * 1.06));
            if (layout === 'tunnel') this.outline = tunnelOutline(size, past, this.low);
        }
        feed.advance(this, item, analyzer, time);
        this.time = time;
    }

    // Keeps the keyboard and the labels in the frame.
    frameFront() {
        const lane = this.keys && this.size.width / (this.keys[1] - this.keys[0]);
        this.keyLength = lane && Math.min(.42, Math.max(.15, lane * 6.4));
        this.outline.push(...[0, .5, 1].map(s => this.placeInFront(s, .13)));
    }

    // `beyond` counts from the front edge of the keys, or of the floor without them.
    placeInFront(s, beyond) {
        const [x, y] = place(this.layout, s, 0, this.size).position;
        const base = this.feed.signed ? -this.valueLength : 0;
        const level = base + (this.valueLength - base) * this.overhead ** 4;
        return [x, y + level - beyond * LABEL_SLOPE - .03, this.size.depth / 2 + this.keyLength + beyond];
    }

    prepare(view, item) {
        super.prepare(view, item);
        const { gl } = view.stage;
        const { params } = item;
        const { shape, layout, ts } = params;
        const { feed, history } = this;
        const closed = !isOpen(layout);
        const sphere = layout === 'sphere';
        this.lanes = shape === 'bars' || shape === 'ribbons' ? feed.lanes(item) : 0;
        if (sphere) this.lanes = Math.min(this.lanes, SPHERE_LANES / this.copies);
        // Two columns for each point, so that no peak is cut.
        const points = HISTORY_POINTS / this.copies;
        const limit = ROW_LIMITS[shape][sphere ? 1 : 0];
        // Rows flow with the time they show, except on a sphere, where only their values do.
        const joined = Math.max(1, (sphere ? Math.round : Math.ceil)(ts * HISTORY_RATE / limit));
        const age = (history.newest % joined + history.fraction) / HISTORY_RATE;
        const step = sphere ? ts / limit : joined / HISTORY_RATE;
        this.rows = sphere ? limit : age < ts ? 2 + Math.floor((ts - age) / step) : 1;
        const paint = paintOf(item.palette, this.time, position => {
            const [low, high] = feed.midiRange(item);
            return low + (high - low) * position;
        });
        this.field.set([
            ...history.clock, ts, this.time % 1,
            sphere ? limit : 0, age, step, joined,
            // Waves swing around a zero halfway to the ends of a sphere's values.
            this.valueLength * (sphere && feed.signed ? .5 : 1), this.lanes, closed ? WRAPS[feed.wrap] : 0, this.copies,
            paint.source, Math.min(closed || this.rays ? .6 : 1, ts), feed.signed ? -1 : 0, points
        ]);
        this.paint = paint;
        this.palette.update(gl, paint.key, paint.colorAt);
        history.update(gl, this.lanes || points);
        if (this.keys) this.keyboard.update(gl, ...this.keys);
        this.flashes.update(gl, this.time);
        this.ripples.update(gl, this.time);
        this.flips = sphere ? [[1, 0, 0], [-1, 0, 0]] : [[1, 0, 0]];
        if (params.floor === 'mirror') {
            // Of a sphere, only the southern half is near enough to show.
            this.flips.push([-this.flips.at(-1)[0], 2 * this.floorLevel, 1]);
        }
    }

    // Every place of a data position on the layout.
    placesOf(u) {
        if (this.copies === 1) return [uToS(this.feed.wrap, this.layout, u)];
        const places = new Set();
        for (let turn = -this.folds / 2; turn <= this.folds / 2; turn++) {
            for (const half of [-u / 2, u / 2]) places.add(.5 + (turn + half) / this.folds);
        }
        return [...places].filter(s => s >= 0 && s <= 1);
    }

    gridKey(item) {
        const { shape, layout, ts } = item.params;
        return `${shape} ${layout} ${ts} ${this.feed.midiRange(item)}`;
    }

    gridLines(item) {
        const { shape, layout } = item.params;
        const sphere = layout === 'sphere';
        // Where a bright line already shows the present, the base stays a quiet scale behind it.
        const lines = [shape === 'lines' || shape === 'surface' ? [2, 0, .35, 1] : this.rays ? [2, 0, 1.6, 1.3] : [2, 0, 1, 1.6]];
        for (const [u, strength] of this.feed.divisions(item)) {
            // Minor lines would crowd at the poles.
            if (sphere && strength < .5) continue;
            for (const s of this.placesOf(u)) lines.push([0, s, strength, 1]);
        }
        // The film of a sphere shows the time by its layers.
        if (sphere && shape === 'surface') return lines;
        const widths = sphere ? [1, -1] : [1];
        for (let second = 0; second < item.params.ts; second++) lines.push(...widths.map(width => [1, second, .8, width]));
        return lines;
    }

    draw(view, item) {
        const { stage } = view;
        const { gl } = stage;
        const scene = view.pass === 'scene';
        const { shape, layout } = this;
        const sphere = layout === 'sphere', grid = item.params.floor !== 'off';
        this.gl = gl;
        this.pass = view.pass;
        const film = sphere && shape === 'surface', ribbon = (this.rows + 1) * 2;
        if (sphere) {
            if (!film) this.drawFlips(this.use(view, 'field-core', CORE_VERTEX, CORE_FRAGMENT, 'opaque'), gl.TRIANGLE_STRIP, (CORE_ROWS + 1) * 2, CORE_COLUMNS);
            if (grid) this.grid.draw(view, this.textures);
        }
        if (shape === 'lines' || shape === 'surface' && !film) {
            this.drawColumns(this.use(view, 'field-curtain', CURTAIN_VERTEX, CURTAIN_FRAGMENT, 'opaque'), 2, shape === 'lines' ? this.rows : 1);
        }
        if (film) {
            // Its far side first, and then the near one over it.
            const uniforms = this.use(view, 'field-film', SURFACE_VERTEX, FILM_FRAGMENT, 'translucent');
            gl.enable(gl.CULL_FACE);
            for (const hidden of [gl.FRONT, gl.BACK]) {
                gl.cullFace(hidden);
                this.drawColumns(uniforms, scene ? 1 : 2, this.rows);
            }
        } else if (shape === 'surface') {
            this.drawColumns(this.use(view, 'field-surface', SURFACE_VERTEX, SURFACE_FRAGMENT, 'opaque'), 1, this.rows);
        } else if (shape === 'bars') {
            const uniforms = this.use(view, 'field-bars', BAR_VERTEX, BAR_FRAGMENT, 'opaque'), lanes = this.lanes * this.copies;
            gl.uniform1f(uniforms.uLaneCount, lanes);
            this.drawFlips(uniforms, gl.TRIANGLES, 18, lanes * this.rows);
        } else if (shape === 'ribbons' && this.past && !this.rays) {
            this.drawRibbons(this.use(view, 'field-ribbons', RIBBON_VERTEX, RIBBON_FRAGMENT, 'opaque'), ribbon);
        }
        if (this.keys) this.keyboard.draw(view, this.textures, this.keyLength);
        if (grid && !sphere) {
            this.grid.draw(view, this.textures);
            if (layout !== 'tunnel' && this.past) this.ripples.draw(view, this.textures);
        }
        // A surface shines along the present.
        if (shape === 'lines' || shape === 'surface') {
            const uniforms = this.use(view, 'field-lines', LINE_VERTEX, LINE_FRAGMENT, scene ? 'translucent' : 'additive');
            // Light needs no more columns than the curtains.
            this.drawColumns(uniforms, scene ? 1 : 2, shape === 'lines' ? this.rows : 1);
        } else if (shape === 'ribbons') {
            if (this.past) this.drawRibbons(this.use(view, 'field-glow', GLOW_VERTEX, GLOW_FRAGMENT, 'translucent'), ribbon);
            // The light on the base shines through the quiet notes.
            if (this.rays) this.drawRibbons(this.use(view, 'field-notes', RIBBON_VERTEX, NOTE_FRAGMENT, 'translucent'), ribbon);
            const uniforms = this.use(view, 'field-beams', BEAM_VERTEX, BEAM_FRAGMENT, 'translucent');
            gl.uniform1f(uniforms.uBeam, this.beamLength);
            this.drawRibbons(uniforms, 4);
        }
        this.flashes.draw(view, this.textures);
    }

    drawRibbons(uniforms, vertices) {
        this.gl.uniform1f(uniforms.uNotes, this.rays ? 1 : 0);
        this.drawFlips(uniforms, this.gl.TRIANGLE_STRIP, vertices, this.lanes * this.copies);
    }

    drawColumns(uniforms, stride, rows) {
        this.gl.uniform1f(uniforms.uStride, stride);
        this.drawFlips(uniforms, this.gl.TRIANGLE_STRIP, (COLUMNS / stride + stride) * 2, rows);
    }

    drawFlips(uniforms, mode, vertices, instances) {
        for (const flip of this.flips) {
            if (flip[2] && this.pass === 'emission') continue;
            this.gl.uniform4f(uniforms.uFlip, ...flip, 0);
            this.gl.frontFace(flip[0] < 0 ? this.gl.CW : this.gl.CCW);
            this.gl.drawArraysInstanced(mode, 0, vertices, instances);
        }
    }

    labels(item, camera) {
        const { layout, paint } = this;
        return this.feed.labels(item).map(([u, text]) => {
            const s = uToS(this.feed.wrap, layout, u);
            // By source, as in PALETTE_GLSL: the color of the place, of a high value, or of no channel.
            const color = paint.colorAt(...[[u], [.7, 178], [0, 0]][paint.source]);
            if (isOpen(layout)) return { text, color, position: this.placeInFront(s, 0), outward: [0, -LABEL_SLOPE, 1] };
            const { position, normal, gain } = place(layout, s, 0, this.size);
            if (layout === 'tunnel') {
                // Outside of the lowest values.
                return { text, color, position: position.map((value, i) => value + normal[i] * gain * this.low), outward: normal.map(value => -value) };
            }
            return { text, color, ...(layout === 'sphere' ? this.aroundSphere(position, camera) : this.besideRing(position, normal, camera)) };
        });
    }

    // Around the ring as seen on the screen, outside of the values that lean over its base there.
    besideRing(position, normal, { right, up, back, eye }) {
        const x = dot(position, right);
        const y = dot(position, up) - .001;
        const outward = right.map((value, i) => (value * x + up[i] * y) / Math.hypot(x, y));
        const ray = eye.map((value, i) => value - position[i]);
        const lean = dot(normal, outward) - dot(normal, back) * dot(ray, outward) / dot(ray, back);
        // The gap stays similar all around, because the highest values are rare.
        const beyond = this.valueLength * Math.min(.75, Math.max(.3, this.low ? Math.abs(lean) : lean));
        return { position: position.map((value, i) => value + outward[i] * beyond), outward };
    }

    // Around the outline of the sphere as seen from above, so that the labels stay apart and no side of it hides one.
    aroundSphere([x, , z], { right, up }) {
        const beside = x * right[0] + z * right[2];
        const front = (z * right[0] - x * right[2]) * place('sphere', 0, 1, this.size).position[1];
        const outward = right.map((value, i) => value * beside - up[i] * front);
        const radius = 1.04 + this.valueLength;
        return { position: outward.map(value => value * radius), outward };
    }
}
