import { edgeFragment,supportFrame } from './placement.js';
import { EPS } from './geometry.js';

export const objectTypes = ['speaker', 'subwoofer', 'seat', 'furniture', 'curtain', 'rug', 'panel', 'trap', 'diffuser', 'exclusion'];
export const speakerRadiations = ['box','omni','dipole'];
export const subwooferDelayMax = 100;
export const subwooferGainMax = 24;
export const record = o => o !== null && typeof o === 'object' && !Array.isArray(o);
export const validId = s => typeof s === 'string' && /^[\w-]{1,120}$/.test(s) && !Object.hasOwn(Object.prototype, s) && s !== 'prototype';
export const finite = (o, keys) => record(o) && keys.every(k => Number.isFinite(o[k]));
export const unique = values => values.length === new Set(values).size;

export function completionValid(entry) {
    return record(entry) && typeof entry.date==='string' && Number.isFinite(Date.parse(entry.date)) &&
        typeof entry.estimated==='boolean' && [entry.before,entry.after].every(v=>v===null||Number.isFinite(v)) &&
        Array.isArray(entry.summary) && entry.summary.length>0 && entry.summary.every(item=>record(item) &&
            ['add','remove','move'].includes(item.action) && objectTypes.includes(item.type) && typeof item.subtype==='string' &&
            (item.channel===undefined || ['L','R'].includes(item.channel)));
}

function simpleFootprint(vertices) {
    const turn = (a,b,c) => (b.x-a.x)*(c.y-a.y)-(b.y-a.y)*(c.x-a.x);
    const within = (p,a,b) => Math.abs(turn(a,b,p))<=EPS &&
        p.x>=Math.min(a.x,b.x)-EPS && p.x<=Math.max(a.x,b.x)+EPS &&
        p.y>=Math.min(a.y,b.y)-EPS && p.y<=Math.max(a.y,b.y)+EPS;
    const n=vertices.length;
    let twiceArea=0;
    for(let i=0;i<n;i++) {
        const a=vertices[i], b=vertices[(i+1)%n], next=vertices[(i+2)%n];
        if(Math.hypot(b.x-a.x,b.y-a.y)<=EPS || within(next,a,b) || within(a,b,next)) return false;
        twiceArea+=turn(vertices[0],a,b);
        for(let j=i+2;j<n;j++) {
            if(i===0 && j===n-1) continue;
            const c=vertices[j], d=vertices[(j+1)%n];
            if(within(c,a,b)||within(d,a,b)||within(a,c,d)||within(b,c,d) ||
                (turn(a,b,c)*turn(a,b,d)<0 && turn(c,d,a)*turn(c,d,b)<0)) return false;
        }
    }
    return Math.abs(twiceArea)>EPS;
}

export function solidValid(s) {
    if (!record(s) || !validId(s.id) || !['air', 'solid'].includes(s.role) ||
        !finite(s.position,['x','y','z']) || !finite(s.rotation,['x','y','z']) ||
        !Array.isArray(s.vertices) || s.vertices.length < 3 || !Array.isArray(s.tops) || !s.tops.length) return false;
    return s.vertices.every(v => finite(v,['x','y']) && validId(v.id) && validId(v.edgeId)) &&
        s.tops.every(t => finite(t,['x1','y1','x2','y2','height','slope']) && validId(t.id) &&
            Math.abs(t.slope)<90 && Math.hypot(t.x2-t.x1,t.y2-t.y1)>EPS) &&
        unique(s.vertices.map(v=>v.id)) && unique(['floor',...s.vertices.map(v=>v.edgeId),...s.tops.map(t=>t.id)]) &&
        simpleFootprint(s.vertices);
}

export function sourceFaceIds(solids) {
    return new Set(solids.flatMap(s=>[s.id+'/floor',...s.vertices.map(v=>s.id+'/'+v.edgeId),...s.tops.map(t=>s.id+'/'+t.id)]));
}

export function objectValid(o) {
    return finite(o,['width','depth','height','minHeight','maxHeight']) && validId(o.id) && objectTypes.includes(o.type) &&
        typeof o.subtype==='string' && o.width>0 && o.depth>0 && o.height>0 &&
        ['fixed','limited','free'].includes(o.mobility) &&
        (o.radiation===undefined || (o.type==='speaker' && speakerRadiations.includes(o.radiation))) &&
        (o.delayMs===undefined || (o.type==='subwoofer' && (o.delayMs===null ||
            (Number.isFinite(o.delayMs) && o.delayMs>=0 && o.delayMs<=subwooferDelayMax)))) &&
        (o.gainDb===undefined || (o.type==='subwoofer' && Number.isFinite(o.gainDb) && Math.abs(o.gainDb)<=subwooferGainMax)) &&
        (o.polarity===undefined || (o.type==='subwoofer' && (o.polarity===1 || o.polarity===-1)));
}

export function placementValid(p,geometry,height=0) {
    if(!record(p) || (p.off!==undefined && p.off!==true)) return false;
    if(p.kind==='free') return finite(p,['x','y','z','yaw','pitch','roll']);
    const count={face:1,edge:2,corner:3}[p.kind];
    return Boolean(count && finite(p,['u','v','angle','gap']) && Array.isArray(p.faces) &&
        (p.kind==='corner'?p.faces.length>=count:p.faces.length===count) && unique(p.faces) && p.faces.every(f=>typeof f==='string') &&
        (p.kind==='edge'?edgeFragment(geometry,p.faces,p.u,height):supportFrame(geometry,p.kind,p.faces)));
}
