import { add,sub,dot,norm,unit,distance,scale,vec,containsAir } from './geometry.js';
import { acousticGeometry,baseGeometry,surfaceRegions,acousticSolids,sceneObjects,sourceDirectionality,reflectedPaths,decay } from './acoustics.js';
import { interpolateBand,OCTAVES } from './materials.js';
import { SOUND_SPEED,interpolation,modeSample,residualField } from './modal.js';

export const METRIC_LABELS={
    bass:'bassScore',seats:'seatScore',reflections:'reflectionScore',
    symmetry:'symmetryScore',reverb:'reverbScore',sweetSpot:'sweetSpotScore'
};
export const METRICS=Object.keys(METRIC_LABELS);
export const WEIGHT_PRESETS={
    balanced:{bass:30,seats:20,reflections:20,symmetry:10,reverb:20,sweetSpot:10},
    bass:{bass:60,seats:20,reflections:10,symmetry:10,reverb:10,sweetSpot:10},
    imaging:{bass:10,seats:10,reflections:50,symmetry:40,reverb:10,sweetSpot:40},
    seats:{bass:20,seats:60,reflections:10,symmetry:10,reverb:10,sweetSpot:20}
};
export const VARIANTS=[
    {position:0,scale:1,damping:1},
    {position:-0.05,scale:0.98,damping:0.7},{position:0.05,scale:1.02,damping:1.3},
    {position:0.05,scale:0.98,damping:1.3},{position:-0.05,scale:1.02,damping:0.7}
];
const FREQUENCIES=Array.from({length:121},(_,i)=>20*2**(i/12));
export const BASS_FREQUENCIES=FREQUENCIES.filter(f=>f<=300);
const db=p=>10*Math.log10(Math.max(1e-16,p));
const avg=a=>a.length?a.reduce((s,v)=>s+v,0)/a.length:0;
const clamp=(v,lo,hi)=>Math.max(lo,Math.min(hi,v));
const score=(v,good,bad)=>100*clamp((bad-v)/(bad-good),0,1);
export function totalScore(metrics,weights) {
    const available=METRICS.filter(key=>metrics[key]!=null);
    const equal=available.every(key=>weights[key]===0);
    const applied={};
    let sum=0,total=0;
    for(const key of available) {
        const weight=equal?1:weights[key];
        applied[key]=weight;
        sum+=metrics[key]*weight;
        total+=weight;
    }
    return {score:total?sum/total:null,weights:applied};
}
export function robustChange(nominal,changes) {
    return nominal>0 && changes.length>0 && changes.every(v=>v>=0.5*nominal);
}
const acousticCache=new WeakMap();
function environment(project,layout,table,objects) {
    const key=JSON.stringify([project.room.materials,project.room.openings,project.room.construction,project.room.clutter,
        project.calibration,objects.filter(o=>!['speaker','subwoofer','seat','exclusion'].includes(o.type)).map(o=>[o.id,o.subtype,o.width,o.depth,o.height,o.placement]),
        objects.filter(o=>o.type==='seat').map(o=>o.placement)]);
    const scene={room:project.room,calibration:project.calibration,baseGeometry:baseGeometry(project),geometry:acousticGeometry(table,project,layout),objects};
    let cache=acousticCache.get(table);
    if(!cache) {cache=new Map(); acousticCache.set(table,cache);}
    if(!cache.has(key)) {
        if(cache.size>=20) cache.delete(cache.keys().next().value);
        scene.regions=new Map(scene.geometry.faces.map(f=>[f,surfaceRegions(scene,f)]));
        cache.set(key,{regions:scene.regions,decay:decay(scene,table,project.calibration)});
    }
    return {...scene,...cache.get(key)};
}
export const perturb=(p,index,amount)=>add(p,vec((index%2?1:-1)*amount,amount*(index%3?0.6:-0.6),amount*0.3));
function preparePair(source,seat,table,variant,index,fixed,reciprocal) {
    const from=perturb(source.center,index,variant.position),to=perturb(seat.center,index+1,-variant.position);
    const moving=reciprocal?to:from,anchor=reciprocal?from:to;
    const weights=interpolation(table.grid,moving);
    const residual=residualField(table,fixed||anchor);
    return {moving:modeSample(table,moving),fixed:modeSample(table,anchor),anchor,
        residual:weights.indices.reduce((s,i,j)=>s+(residual[table.indices?table.indices[i]:i]||0)*weights.weights[j],0)};
}
export function dipoleOffset(source) {
    // Keep the opposed sources inside the represented speaker along its acoustic axis.
    return scale(source.pose.axes[1],Math.min(0.30,source.depth)/2);
}
function prepareRadiation(source,seat,table,variant,index,options) {
    const reciprocal=options.reciprocal,fixed=options.fixedSeats?.[seat.id];
    if(source.radiation!=='dipole')return preparePair(source,seat,table,variant,index,fixed,reciprocal);
    const offset=dipoleOffset(source);
    const anchor=reciprocal?null:fixed;
    const positive=preparePair({...source,center:add(source.center,offset)},seat,table,variant,index,anchor,reciprocal);
    positive.negative=preparePair({...source,center:sub(source.center,offset)},seat,table,variant,index,anchor,reciprocal);
    return positive;
}
const receiverCache=new WeakMap();
function receiverMatrix(table,loss,pair,variant,frequencies,transition) {
    let cache=receiverCache.get(loss);
    if(!cache) {cache=new Map();receiverCache.set(loss,cache);}
    const key=[pair.anchor.x,pair.anchor.y,pair.anchor.z,variant.scale,variant.damping,transition,frequencies.join(',')].join('/');
    if(cache.has(key)) return cache.get(key);
    const columns=frequencies.map(f=>{
        if(f>=transition*Math.SQRT2) return null;
        const k=2*Math.PI*f/SOUND_SPEED,n=table.frequencies.length;
        const coefficients=new Float32Array(n*2);
        for(let i=0;i<n;i++) {
            const a=(2*Math.PI*table.frequencies[i]/(variant.scale*SOUND_SPEED))**2-k*k;
            const b=2*k*loss[i]*variant.damping/SOUND_SPEED;
            const gain=pair.fixed[i]/(a*a+b*b);
            coefficients[i]=a*gain;coefficients[n+i]=-b*gain;
        }
        return coefficients;
    });
    if(cache.size>=16) cache.delete(cache.keys().next().value);
    cache.set(key,columns);
    return columns;
}
export function modalGreen(pair,coefficients) {
    let real=pair.residual,imag=0;
    for(let i=0,n=pair.moving.length;i<n;i++) {
        real+=coefficients[i]*pair.moving[i];
        imag+=coefficients[n+i]*pair.moving[i];
    }
    return [real,imag];
}
function crossoverGain(source,f,system,hasSub) {
    if(!hasSub) return 1;
    const ratio=(f/(system.crossover||80))**4;
    return (source.type==='subwoofer'?1:ratio)/(1+ratio);
}
const sourceGain=source=>source.type==='subwoofer'?10**((source.gainDb??0)/20):1;
const sourcePower=(source,f,system,hasSub)=>(sourceGain(source)*crossoverGain(source,f,system,hasSub))**2;
function lowTransfer(f,pair,coefficients,source,system,hasSub,offset,gainScale,negativeCoefficients) {
    let [real,imag]=modalGreen(pair,coefficients);
    if(pair.negative){
        const [negativeReal,negativeImag]=modalGreen(pair.negative,negativeCoefficients);
        real-=negativeReal;imag-=negativeImag;
    }
    const isSub=source.type==='subwoofer';
    const extension=isSub?22:speakerExtension(source);
    const rolloff=1/Math.sqrt(1+(extension/f)**4);
    const crossover=crossoverGain(source,f,system,hasSub);
    const gain=4*Math.PI*rolloff*crossover*gainScale;
    const phase=2*Math.PI*f*offset/SOUND_SPEED,c=Math.cos(phase),s=Math.sin(phase);
    return [(real*c-imag*s)*gain,(imag*c+real*s)*gain];
}
export const diffusePower=(scene,i)=>16*Math.PI*scene.decay.bands[i]/(0.161*scene.geometry.volume*(1+i*0.25));
export const highBandWeight=(f,transition)=>clamp(Math.log2(f/transition)+0.5,0,1);
export const speakerExtension=source=>source.subtype==='floorstanding'?35:55;

function evaluateVariant(scene,table,project,sources,seats,paths,transition,variant,options) {
    const responses=[];
    const refDistances=sources.map(source=>distance(source.center,options.alignmentSeat||seats[0].center));
    // The stereo mains share a clock and keep their original phase difference.
    // Automatic alignment matches the mean direct arrival of the mains at the primary seat.
    const mainDistances=refDistances.filter((_,i)=>sources[i].type==='speaker');
    const reference=avg(mainDistances.length?mainDistances:refDistances);
    const subOffsets=sources.map((source,i)=>source.type!=='subwoofer'?0:
        source.delayMs==null?refDistances[i]-reference:-source.delayMs*SOUND_SPEED/1000);
    const gains=sources.map(sourceGain);
    const signedGains=gains.map((gain,i)=>gain*(sources[i].polarity??1));
    const hasSub=sources.some(o=>o.type==='subwoofer');
    const frequencies=options.frequencies||FREQUENCIES;
    const specular=paths.map(row=>row.map(({directPower,paths:reflections})=>OCTAVES.map((_,i)=>
        directPower[i]+reflections.reduce((s,r)=>s+r.power[i],0)+diffusePower(scene,i))));
    seats.forEach((seat,j)=>{
        const tracks=new Map();
        for(const key of [...new Set([...sources.map(s=>s.channel||'Sub'),'combined'])]) tracks.set(key,new Float32Array(frequencies.length));
        const pairs=sources.map((source,i)=>prepareRadiation(source,seat,table,variant,i,options));
        const matrices=pairs.map(pair=>{
            const matrix=receiverMatrix(table,scene.decay.rates,pair,variant,frequencies,transition);
            if(pair.negative)pair.negativeMatrix=receiverMatrix(table,scene.decay.rates,pair.negative,variant,frequencies,transition);
            return matrix;
        });
        frequencies.forEach((f,k)=>{
            const t=highBandWeight(f,transition);
            const sum=new Map();
            sources.forEach((source,i)=>{
                const key=source.channel||'Sub';
                const pair=pairs[i];
                const [r,im]=t<1?lowTransfer(f,pair,matrices[i][k],source,project.system,hasSub,subOffsets[i],signedGains[i],pair.negativeMatrix?.[k]):[0,0];
                const high=(gains[i]*crossoverGain(source,f,project.system,hasSub))**2*interpolateBand(specular[j][i],f);
                for(const name of [key,'combined']) {
                    const acc=sum.get(name)||[0,0,0]; acc[0]+=r;acc[1]+=im;acc[2]+=high;sum.set(name,acc);
                }
            });
            for(const [name,[r,im,power]] of sum) tracks.get(name)[k]=db((1-t)*(r*r+im*im)+t*power);
        });
        for(const [source,levels] of tracks) responses.push({seatId:seat.id,source,levels});
    });
    return responses;
}
// Simonsen (1984), as plotted in Linkwitz, "Stereo recording angles":
// either 1.1 ms or 15 dB shifts the image to one speaker. Approximate their trade-off linearly.
const IMAGE_DELAY_SECONDS=0.0011,IMAGE_LEVEL_DB=15;
const IMAGE_PATH=IMAGE_DELAY_SECONDS*SOUND_SPEED;
const GOOD_CM=100*IMAGE_PATH; // Full width at half shift for distant speakers at ±30°.
function sweetSpotWidth(main,left,right) {
    const leftGain=sourceDirectionality(left),rightGain=sourceDirectionality(right);
    function imageAt(cm) {
        const point=add(main.center,scale(main.pose.axes[0],cm/100));
        const l=sub(point,left.center),r=sub(point,right.center);
        const dl=norm(l),dr=norm(r);
        const levelL=db(leftGain(l,3)/Math.max(dl,0.05)**2);
        const levelR=db(rightGain(r,3)/Math.max(dr,0.05)**2);
        return (dr-dl)/IMAGE_PATH+(levelL-levelR)/IMAGE_LEVEL_DB;
    }
    const center=imageAt(0);
    function extent(sign) {
        let previous=0;
        for(let cm=1;cm<=60;cm++) {
            const shift=Math.abs(imageAt(sign*cm)-center);
            if(shift>0.5) return cm-1+(0.5-previous)/(shift-previous);
            previous=shift;
        }
        return 60;
    }
    return extent(-1)+extent(1);
}
function stereoGeometry(main,sources) {
    const left=sources.find(o=>o.channel==='L'),right=sources.find(o=>o.channel==='R');
    if(!left||!right) return {distanceCm:null,angleDegrees:null,sweetSpotCm:null,sweetSpot:null};
    const dl=distance(main.center,left.center),dr=distance(main.center,right.center);
    const base=unit(sub(right.center,left.center));
    const opening=o=>Math.asin(clamp(Math.abs(dot(unit(sub(o.center,main.center)),base)),0,1));
    const angleDegrees=Math.abs(opening(left)-opening(right))*180/Math.PI;
    const sweetSpotCm=sweetSpotWidth(main,left,right);
    // Narrower angles can widen the listening area, but should not earn an extra score.
    const radius=(dl+dr)/2;
    const front=add(main.center,scale(main.pose.axes[1],radius*Math.cos(Math.PI/6)));
    const side=scale(main.pose.axes[0],radius/2);
    const reference=sweetSpotWidth(main,{center:sub(front,side),radiation:'omni'},{center:add(front,side),radiation:'omni'});
    return {distanceCm:Math.abs(dl-dr)*100,angleDegrees,sweetSpotCm,sweetSpot:score(Math.min(sweetSpotCm,reference),GOOD_CM,10)};
}

const smoothingCache=new WeakMap();
function assess(frequencies,responses,scene,sources,seats,paths,stereo,system,weights) {
    const main=seats[0];
    const track=(id,source)=>responses.find(r=>r.seatId===id&&r.source===source)?.levels;
    let bands=smoothingCache.get(frequencies);
    if(!bands) {
        const bass=frequencies.map((f,i)=>f<=300?i:-1).filter(i=>i>=0);
        bands={bass,windows:bass.map(i=>[0.1,0.65].map(radius=>bass.filter(j=>Math.abs(Math.log2(frequencies[j]/frequencies[i]))<=radius)))};
        smoothingCache.set(frequencies,bands);
    }
    const {bass,windows}=bands,mainLevels=track(main.id,'combined');
    const smooth=indices=>indices.reduce((sum,j)=>sum+mainLevels[j],0)/indices.length;
    const deviations=windows.map(([narrow,wide])=>smooth(narrow)-smooth(wide));
    const deepest=Math.min(...deviations),dipHz=frequencies[bass[deviations.indexOf(deepest)]];
    const l=track(main.id,'L'),r=track(main.id,'R');
    const channelBalance=l&&r?Math.sqrt(avg(bass.map(i=>(l[i]-r[i])**2))):0;
    const penalty=Math.sqrt(avg(deviations.map(v=>(v<0?1.7:0.7)*v*v)))+0.12*channelBalance;
    const spread=seats.length<2?null:Math.sqrt(avg(bass.map(i=>{
        const a=seats.map(s=>track(s.id,'combined')[i]);
        return ((Math.max(...a)-Math.min(...a))/2)**2;
    })));
    const hasSub=sources.some(s=>s.type==='subwoofer');
    const powerGains=sources.map(o=>sourcePower(o,1000,system,hasSub));
    const first=paths[0].flatMap((s,i)=>s.paths.filter(p=>p.order===1 && p.delayMs<=20).map(p=>({p,power:p.power[3]*powerGains[i]})));
    const direct=paths[0].reduce((s,p,i)=>s+p.directPower[3]*powerGains[i],0);
    const refRatio=first.reduce((s,r)=>s+r.power,0)/Math.max(1e-10,direct);
    const strongest=first.reduce((a,r)=>!a||a.power<r.power?r:a,null)?.p;
    const channelRatios=paths[0].map(channel=>channel.paths.filter(p=>p.delayMs<=20).reduce((s,p)=>
        s+p.power[3],0)/Math.max(1e-10,channel.directPower[3]));
    const early=channelRatios.reduce((sum,v,i)=>sum+v*powerGains[i],0)/powerGains.reduce((sum,v)=>sum+v,0);
    const audibleRatios=channelRatios.filter((_,i)=>powerGains[i]>=0.0001);
    const imbalance=audibleRatios.length?Math.max(...audibleRatios)-Math.min(...audibleRatios):0;
    const {distanceCm,angleDegrees,sweetSpotCm,sweetSpot}=stereo;
    // IEC TR 60268-13 §2.1.2 for domestic rooms. ITU-R BS.1116-3 §8.2.3.1
    // and EBU Tech 3276 §2.3 for a dedicated room's nominal midband target.
    const target=clamp(0.25*Math.cbrt(scene.geometry.volume/100),0.20,0.40);
    const targetMin=scene.room.type==='dedicated'?target-0.05:0.30;
    const targetMax=scene.room.type==='dedicated'?target+0.05:0.60;
    const rt60=(scene.decay.bands[2]+scene.decay.bands[3])/2;
    const reverbPenalty=avg(scene.decay.bands.map(v=>Math.max(0,Math.log2(v/targetMax),Math.log2(targetMin/v))))+
        0.1*Math.abs(Math.log2(scene.decay.bands[1]/scene.decay.bands[4]));
    const metrics={bass:score(penalty,0,11),seats:spread===null?null:score(spread,0,8),
        reflections:score(db(early)+0.2*imbalance,-8,10),
        symmetry:distanceCm===null?null:score(Math.max(0,distanceCm-2)/60+Math.max(0,angleDegrees-1)/35,0,1),
        reverb:score(reverbPenalty,0,2.6),sweetSpot};
    return {...totalScore(metrics,weights),metrics,bassDips:deviations,physical:{dipDb:deepest,dipHz,seatSpreadDb:spread,reflectionDb:db(refRatio),
        strongestFace:strongest?.faceId??null,rt60,targetMin,targetMax,distanceCm,angleDegrees,sweetSpotCm}};
}

export function prepareRoom(project,layout,table) {
    const objects=sceneObjects(project,layout),sources=objects.filter(o=>['speaker','subwoofer'].includes(o.type));
    const seats=objects.filter(o=>o.type==='seat');
    const solids=acousticSolids(project,layout);
    const invalidReason=table.grid.components>1?'disconnectedRoom':!seats.length?'noSeat':!sources.length?'noSpeaker':
        sources.some(o=>!containsAir(solids,o.center))?'sourceOutside':seats.some(o=>!containsAir(solids,o.center))?'seatOutside':null;
    if(invalidReason) return {invalidReason};
    const scene=environment(project,layout,table,objects);
    const mid=(scene.decay.bands[2]+scene.decay.bands[3])/2;
    const transition=Math.min(table.cutoff*0.64,2000*Math.sqrt(mid/scene.geometry.volume));
    return {scene,sources,seats,transition};
}

export function predictRoom(project,layout,table,options={}) {
    const {invalidReason,scene,sources,seats,transition}=prepareRoom(project,layout,table);
    if(invalidReason) return {invalidReason,score:null,physical:{},metrics:{},responses:[],reflections:[],
        frequencies:options.frequencies||FREQUENCIES,reverb:[],modes:[],variantScores:[]};
    const paths=seats.map(seat=>sources.map(source=>reflectedPaths(scene,source,seat)));
    const hasSub=sources.some(o=>o.type==='subwoofer');
    const common={frequencies:options.frequencies||FREQUENCIES,transitionHz:transition,
        calibrationReference:{volume:scene.geometry.volume,area:scene.geometry.area,absorbers:scene.decay.absorbers,previous:project.calibration},
        reverb:OCTAVES.map((frequency,i)=>({frequency,seconds:scene.decay.bands[i]})),
        modes:table.frequencies.map((frequency,index)=>({index,frequency,seconds:scene.decay.seconds[index]})).filter(m=>m.frequency>1),
        reflections:paths[0].flatMap((p,i)=>sourcePower(sources[i],1000,project.system,hasSub)<0.0001?[]:
            p.paths.filter(path=>path.order===1)),limited:scene.decay.limited};
    const stereo=stereoGeometry(seats[0],sources);
    const variants=options.dragging?VARIANTS.slice(0,1):VARIANTS;
    let nominal,nominalScores;
    const variantScores=[];
    for(const variant of variants) {
        const responses=evaluateVariant(scene,table,project,sources,seats,paths,transition,variant,options);
        const scores=assess(common.frequencies,responses,scene,sources,seats,paths,stereo,project.system,project.optimization.weights);
        variantScores.push(scores.score);
        if(!nominal) {
            nominal=responses.map(r=>({...r,low:r.levels.slice(),high:r.levels.slice()}));
            nominalScores=scores;
        } else responses.forEach((r,i)=>r.levels.forEach((v,j)=>{
            nominal[i].low[j]=Math.min(nominal[i].low[j],v);
            nominal[i].high[j]=Math.max(nominal[i].high[j],v);
        }));
    }
    return {...common,...nominalScores,responses:nominal,variantScores};
}


export function seatMapSampler(project,layout,table,objects,mainSeat,transition) {
    const scene=environment(project,layout,table,objects);
    const sources=objects.filter(o=>o.type==='speaker'||o.type==='subwoofer');
    const options={alignmentSeat:mainSeat.center,reciprocal:true,frequencies:BASS_FREQUENCIES};
    return center=>{
        const receiver={...mainSeat,center};
        const paths=[sources.map(source=>reflectedPaths(scene,source,receiver))];
        return evaluateVariant(scene,table,project,sources,[receiver],paths,transition,VARIANTS[0],options)
            .find(r=>r.source==='combined').levels;
    };
}
