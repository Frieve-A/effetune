import { vec,add,sub,scale,dot,distance,containsAir,containsPointOnFace,surfaceFrame,volumeInAir } from './geometry.js';
import { sceneObjects,baseGeometry,modeKey,acousticSolids,absorptionShortfall } from './acoustics.js';
import { displacesAir,faceMaterial,materialBands,MATERIALS } from './materials.js';
import { solveModes,modeSample } from './modal.js';
import { predictRoom,robustChange,BASS_FREQUENCIES,seatMapSampler } from './prediction.js';
import { mirrorSpeaker,moveObjects,objectDimensions,seatsOnSofa } from './model.js';
import { activeObjects,attachPlacement,attachmentTargets,axesFor,collides,edgeFragment,edgeStartRange,deg,isActive,LIMITED_TRAVEL,mobilityOrigin,nearestEdgeU,objectFaces,scenePlacement,supportFrame,translatePlacement,worldPose,wrapYaw } from './placement.js';
import { displayDelta } from './display-values.js';

const MIN_STEREO_ANGLE=30;

const cm=v=>Math.round(v*100)/100;
const equal=(a,b)=>JSON.stringify(a)===JSON.stringify(b);
const moved=(a,b)=>Object.fromEntries([...new Set([...Object.keys(a),...Object.keys(b)])].filter(k=>!equal(a[k],b[k])).map(k=>[k,b[k]??null]));
const layoutProject=(project,plan)=>({...project,plan:{...plan}});

export function meaningfulPlacement(original,suggested) {
    if(!original || original.kind!==suggested?.kind || !equal(original.faces,suggested.faces))return suggested;
    const relative=suggested.kind==='free',next={...suggested};
    for(const key of relative?['x','y','z']:['u','v','gap'])
        if(Math.abs(suggested[key]-original[key])<0.01-1e-7)next[key]=original[key];
    for(const key of relative?['yaw','pitch','roll']:['angle'])
        if(Math.abs(wrapYaw(suggested[key]-original[key]))<2)next[key]=original[key];
    return next;
}

function trimSuggestion(project,baseline,ids) {
    for(const id of ids)project.plan[id]=meaningfulPlacement(baseline[id],project.plan[id]);
    return project;
}
function groups(project,layout) {
    const objects=activeObjects(project,layout);
    const seen=new Set(),result=[];
    for(const o of [...objects].sort((a,b)=>Number(b.subtype==='sofa')-Number(a.subtype==='sofa'))) {
        if(seen.has(o.id)) continue;
        const ids=[o.id];
        if(project.optimization.symmetry && o.pairId) ids.push(...objects.filter(p=>p.pairId===o.pairId&&p.id!==o.id).map(p=>p.id));
        if(o.subtype==='sofa') ids.push(...seatsOnSofa(project,layout,o).filter(s=>isActive(project[layout][s.id])).map(s=>s.id));
        ids.forEach(id=>seen.add(id));result.push({object:o,ids});
    }
    return result;
}
function withinMobility(object,placement,current,start) {
    start=scenePlacement(start);
    if(!placement || !start) return true;
    if(object.mobility==='fixed') return equal(start,placement);
    if(placement.kind==='free') {
        if(!object.varyHeight && Math.abs(placement.z-start.z)>0.001) return false;
        if(object.varyHeight && (placement.z<(object.minHeight??0)-0.001 || placement.z>(object.maxHeight??Infinity)+0.001)) return false;
    }
    if(object.mobility!=='limited') return true;
    const anchor=mobilityOrigin(current,start);
    if(placement.kind!==anchor.kind || !equal(placement.faces,anchor.faces)) return false;
    return (placement.kind==='free'?['x','y','z']:['u','v']).every(k=>Math.abs((placement[k]||0)-(anchor[k]||0))<=LIMITED_TRAVEL+0.00001);
}
function stereoGeometry(objects) {
    const seat=objects.find(o=>o.type==='seat'),left=objects.find(o=>o.channel==='L'),right=objects.find(o=>o.channel==='R');
    if(!seat||!left||!right) return null;
    const l=sub(left.center,seat.center),r=sub(right.center,seat.center);
    const angle=deg(Math.atan2(Math.abs(l.x*r.y-l.y*r.x),l.x*r.x+l.y*r.y));
    return {ids:[seat.id,left.id,right.id],ordered:dot(sub(r,l),axesFor(seat.placement.yaw)[0])>0,angle};
}
function frontWallDistance(geometry, object, anchor) {
    let wall, nearest=Infinity;
    for(const face of geometry.faces) {
        if(Math.abs(face.normal.z)>=0.5 || dot(face.normal,object.pose.axes[1])>=-0.6) continue;
        const distance=dot(sub(face.vertices[0],anchor),face.normal);
        if(distance>=0 && distance<nearest) {
            wall=face;
            nearest=distance;
        }
    }
    return wall ? dot(sub(wall.vertices[0],object.center),wall.normal) : undefined;
}
function blockedReason(project,ids,strict=true,startPlan=project.plan) {
    const room=project.room,geometry=baseGeometry(project),objects=sceneObjects(project,'plan');
    if(ids.some(id=>isActive(project.plan[id]) && !objects.some(o=>o.id===id))) return 'unknown';
    const stereo=stereoGeometry(objects);
    if(stereo?.ids.some(id=>ids.includes(id))) {
        if(!stereo.ordered) return 'mapBlockedStereo';
        if(stereo.angle<MIN_STEREO_ANGLE) {
            const start=stereoGeometry(sceneObjects(layoutProject(project,startPlan),'plan'));
            if(stereo.angle+1e-6<Math.min(MIN_STEREO_ANGLE,start?.angle??MIN_STEREO_ANGLE)) return 'mapBlockedStereo';
        }
    }
    for(const o of objects.filter(o=>ids.includes(o.id))) {
        if(strict && !withinMobility(o,o.placement,project.current[o.id],startPlan[o.id])) return 'unknown';
        const faces=objectFaces(o,o.placement,o.pose,geometry),corners=faces.flatMap(f=>f.vertices);
        if(!volumeInAir(room.solids,geometry,faces)) return 'mapBlockedOutside';
        if(objects.some(other=>collides(o,other,geometry))) return 'mapBlockedOverlap';
        if(o.type==='speaker'||o.type==='subwoofer') {
            if(objects.some(s=>s.type==='seat' && distance(o.center,s.center)<(project.optimization.minSeatDistance??0.5))) return 'mapBlockedSeat';
            for(const face of geometry.faces.filter(f=>Math.abs(f.normal.z)<0.65)) {
                const d=dot(sub(face.vertices[0],o.center),face.normal);
                if(!containsPointOnFace(face,add(o.center,scale(face.normal,d)))) continue;
                if(d>=0 && d<(project.optimization.minWall??0.1)) return 'mapBlockedWall';
            }
            if(strict && o.type==='speaker' && room.type==='living') {
                const anchor=mobilityOrigin(project.current[o.id],startPlan[o.id])??o.pose;
                const frontDistance=frontWallDistance(geometry,o,anchor);
                if(frontDistance>(project.optimization.frontWallMax??0.6)+0.001) return 'mapBlockedWall';
            }
        }
        const placement=o.placement;
        for(const id of placement.faces||[]) {
            const faces=geometry.faces.filter(f=>id===f.id);
            if(!faces.length) return 'mapBlockedOutside';
            const face=faces[0], frame=surfaceFrame(face);
            const footprint=corners.map(p=>sub(p,scale(face.normal,dot(sub(p,face.vertices[0]),face.normal))));
            if(placement.kind==='face' && footprint.some(p=>!faces.some(f=>containsPointOnFace(f,p)))) return 'mapBlockedOutside';
            const uv=footprint.map(p=>({x:dot(sub(p,frame.origin),frame.u),y:dot(sub(p,frame.origin),frame.v)}));
            const [x0,x1,y0,y1]=[Math.min(...uv.map(p=>p.x)),Math.max(...uv.map(p=>p.x)),Math.min(...uv.map(p=>p.y)),Math.max(...uv.map(p=>p.y))];
            if(room.openings.some(a=>id===a.faceId && !(o.type==='curtain'&&a.type==='window') &&
                x0<a.u+a.width/2 && x1>a.u-a.width/2 && y0<a.v+a.height/2 && y1>a.v-a.height/2)) return 'mapBlockedOverlap';
        }
    }
    return null;
}
const allowed=(project,ids,strict,startPlan)=>!blockedReason(project,ids,strict,startPlan);
function translated(project,group,target) {
    const copy=layoutProject(project,project.plan),o=group.object,p=project.plan[o.id];
    if(target.kind==='free'){
        const delta=vec(cm(target.x)-p.x,cm(target.y)-p.y,target.z===p.z?0:cm(target.z)-p.z);
        const geometry=baseGeometry(project);
        if(o.subtype==='sofa'){
            for(const id of group.ids)copy.plan[id]=translatePlacement(copy.plan[id],delta,geometry);
        }else {
            moveObjects(copy,'plan',[o.id],delta,geometry);
            if(o.pairId && group.ids.length===2)mirrorSpeaker(copy,'plan',o);
        }
    }else copy.plan[o.id]=target;
    return copy;
}
function possible(project,group,localStep,startPlan=project.plan) {
    const o=group.object,p=project.plan[o.id],origin=mobilityOrigin(project.current[o.id],startPlan[o.id])??p;
    const geometry=baseGeometry(project);
    const limited=o.mobility==='limited';
    if(p.kind!=='free') {
        const original=geometry.faces.find(f=>f.id===p.faces[0]);
        const targets=attachmentTargets(geometry,p.kind).filter(t=>{
            if(limited) return equal(t.faces,origin.faces);
            if(p.kind!=='face' || !original) return true;
            const target=geometry.faces.find(f=>f.id===t.faces[0]);
            return Math.abs(target.normal.z-original.normal.z)<0.35;
        });
        const out=[];
        for(const t of targets) {
            const attached=attachPlacement(geometry,p.kind,t.faces,t.point,p,o.height);
            if(!attached) continue;
            const ranges=p.kind==='edge'?supportFrame(geometry,p.kind,t.faces).ranges:null;
            const same=equal(t.faces,p.faces) && (p.kind!=='edge' ||
                edgeFragment(geometry,t.faces,attached.u)===edgeFragment(geometry,p.faces,p.u));
            const mount=same?p:attached;
            const delta=localStep||LIMITED_TRAVEL;
            for(const du of (p.kind==='corner'?[0]:[-delta,0,delta])) for(const dv of (p.kind==='face'?[-delta,0,delta]:[0])) {
                const requested=cm(mount.u+du),u=ranges?nearestEdgeU(ranges,requested,o.height):requested,v=cm(mount.v+dv);
                if(u===null)continue;
                if(!limited || Math.max(Math.abs(u-origin.u),Math.abs(v-origin.v))<=LIMITED_TRAVEL+0.001) out.push({...mount,u,v});
            }
        }
        return out;
    }
    const {min,max}=geometry.bounds;
    const coords=(k,lo,hi)=>{
        if(localStep) return [p[k]-localStep,p[k],p[k]+localStep].filter(v=>v>=lo-1e-6 && v<=hi+1e-6);
        const divisions=k==='z'?3:6;
        return [...Array.from({length:divisions+1},(_,i)=>lo+(hi-lo)*i/divisions),p[k]].filter(v=>v>=lo-1e-6 && v<=hi+1e-6);
    };
    const range=k=>limited?[Math.max(min[k],origin[k]-LIMITED_TRAVEL),Math.min(max[k],origin[k]+LIMITED_TRAVEL)]:
        [min[k]+0.15,max[k]-0.15];
    const out=[];
    for(const x of coords('x',...range('x'))) for(const y of coords('y',...range('y'))) {
        const zMin=Math.max(o.minHeight??0,limited?origin.z-LIMITED_TRAVEL:0),zMax=Math.min(o.maxHeight??max.z,limited?origin.z+LIMITED_TRAVEL:max.z);
        for(const z of (o.varyHeight?coords('z',zMin,zMax):[p.z])) out.push({...p,x:cm(x),y:cm(y),z:cm(z)});
    }
    return [...new Map(out.map(v=>[JSON.stringify(v),v])).values()];
}

function evaluator(installed) {
    const shapes=new Map();
    return (project,options)=>{
        const key=modeKey(project,'plan',options.mobile);
        let table=installed.get(key)??shapes.get(key);
        if(!table) {
            if(shapes.size && shapes.size+installed.size>=4) shapes.delete(shapes.keys().next().value);
            table=solveModes(acousticSolids(project,'plan'),{mobile:options.mobile});
            shapes.set(key,table);
        }
        return predictRoom(project,'plan',table,options);
    };
}
const changes=(before,after)=>after.variantScores.map((v,i)=>v-before.variantScores[i]);
function physicalChanges(before,after,sweetSpotDelta) {
    const a=before.physical,b=after.physical;
    const outsideTarget=(v,p)=>Math.max(0,p.targetMin-v,v-p.targetMax);
    const values=[['dipDb',6,a.dipDb,b.dipDb,b.dipDb-a.dipDb],['seatSpreadDb',3,a.seatSpreadDb,b.seatSpreadDb,a.seatSpreadDb-b.seatSpreadDb],
        ['reflectionDb',5,a.reflectionDb,b.reflectionDb,a.reflectionDb-b.reflectionDb],
        ['rt60',0.2,a.rt60,b.rt60,outsideTarget(a.rt60,a)-outsideTarget(b.rt60,b)],
        ['distanceCm',15,a.distanceCm,b.distanceCm,a.distanceCm-b.distanceCm]];
    // The 60° reference can lower the score even when the actual width increases.
    const widthChange=b.sweetSpotCm-a.sweetSpotCm;
    if(sweetSpotDelta*widthChange>0)values.push(['sweetSpotCm',10,a.sweetSpotCm,b.sweetSpotCm,widthChange]);
    return values.filter(([metric,,from,to])=>displayDelta(metric,from,to));
}
function principalEffect(values) {
    if(!values.length) return null;
    const improves=values.some(v=>v[4]>0);
    values.sort((x,y)=>improves?y[4]/y[1]-x[4]/x[1]:Math.abs(y[4])/y[1]-Math.abs(x[4])/x[1]);
    const [metric,,from,to]=values[0];
    return {metric,before:from,after:to};
}
function comparison(before,after) {
    const sweetSpot=displayDelta('score',before.metrics?.sweetSpot,after.metrics?.sweetSpot);
    const gain=after.score-before.score,values=physicalChanges(before,after,sweetSpot);
    const symmetry=displayDelta('score',before.metrics?.symmetry,after.metrics?.symmetry);
    const losses=values.flatMap(([metric,scale,,,difference])=>difference<0 && metric!=='sweetSpotCm' && (metric!=='distanceCm'||symmetry===null)
        ?[{metric,loss:-difference/scale}]:[]);
    // The symmetry score includes distance and angle. A 15 cm error contributes 25 score points.
    if(symmetry<0)losses.push({metric:'symmetry',loss:-symmetry/25});
    if(sweetSpot<0)losses.push({metric:'sweetSpot',loss:-sweetSpot/25});
    const worse=losses.sort((a,b)=>b.loss-a.loss)[0]?.metric;
    return {beforeScore:before.score,score:after.score,beforePhysical:before.physical,physical:after.physical,
        effect:principalEffect(values),worse,robust:robustChange(gain,changes(before,after)),gain};
}
const visibleImprovement=r=>r.gain>0 && (r.effect || displayDelta('score',r.beforeScore,r.score));
const rank=(before,after)=>after.score+0.3*Math.min(...changes(before,after));
const nearPlacements=(a,b)=>Object.keys(a).every(id=>{
    const first=a[id],second=b[id];
    return first?.kind==='free'&&second?.kind==='free'?distance(first,second)<.09:equal(first,second);
});
const tick=()=>new Promise(resolve=>setTimeout(resolve,0));
export async function optimizeRoom(project,tables,options={}) {
    const evaluate=evaluator(tables);
    const exact=p=>options.exactPrediction && tables.get(modeKey(p,'plan',options.mobile))?.indices
        ?options.exactPrediction(p):evaluate(p,options);
    const units=groups(project,'plan').filter(g=>g.object.mobility!=='fixed');
    const quick={mobile:options.mobile,frequencies:BASS_FREQUENCIES,dragging:true,fixedSeats:Object.fromEntries(sceneObjects(project,'plan')
        .filter(o=>o.type==='seat').map(o=>[o.id,o.center]))};
    const quickBaseline=evaluate(project,quick);
    if(quickBaseline.invalidReason) return {candidates:[],relaxations:[],...treatmentResult(quickBaseline)};
    let leaders=[{p:project,r:quickBaseline}],completed=0;
    const attempted=new Set(),seenSolids=new Set([modeKey(project,'plan',options.mobile)]);
    for(const step of [0,0.09,0.03,0.01]) for(const g of units) {
        if(options.cancelled?.()) break;
        const pool=leaders.slice();
        for(const {p} of leaders) for(const target of possible(p,g,step,project.plan)) {
            if(options.cancelled?.()) break;
            const next=trimSuggestion(translated(p,g,target),project.plan,g.ids),key=JSON.stringify(next.plan);
            if(attempted.has(key) || !allowed(next,g.ids,true,project.plan)) continue;
            attempted.add(key);
            if(displacesAir(g.object,next.plan[g.object.id])) {
                const shape=modeKey(next,'plan',options.mobile);
                if(!seenSolids.has(shape)&&seenSolids.size>=4) continue;
                seenSolids.add(shape);
            }
            const r=evaluate(next,quick);
            if(r.score>quickBaseline.score) pool.push({p:next,r});
            if(attempted.size%15===0) await tick();
        }
        pool.sort((a,b)=>b.r.score-a.r.score);
        leaders=[];
        for(const candidate of pool) {
            if(leaders.some(old=>nearPlacements(candidate.p.plan,old.p.plan))) continue;
            leaders.push(candidate);
            if(leaders.length===3) break;
        }
        completed++;
        options.onProgress?.(completed/(4*units.length+1));
    }
    const baseline=await exact(project),candidates=[];
    for(const {p} of leaders) {
        if(p===project) continue;
        if(units.some(g=>!allowed(p,g.ids,true,project.plan))) continue;
        const pred=await exact(p);
        if(pred.invalidReason) continue;
        const candidate={...comparison(baseline,pred),placements:moved(project.plan,p.plan),rank:rank(baseline,pred)};
        if(visibleImprovement(candidate)) candidates.push({project:p,prediction:pred,candidate});
    }
    candidates.sort((a,b)=>b.candidate.rank-a.candidate.rank);
    const relaxations=[];
    const best=candidates[0]?.candidate;
    if(best && !options.cancelled?.()) {
        const bestObjects=sceneObjects(candidates[0].project,'plan');
        const geometry=baseGeometry(project);
        for(const g of units) {
            const o=g.object,p=best.placements[o.id],initial=mobilityOrigin(project.current[o.id],project.plan[o.id]);
            if(p?.kind!=='free' || !initial) continue;
            const atLimit=o.mobility==='limited' && ['x','y','z'].some(k=>Math.abs(p[k]-initial[k])>=LIMITED_TRAVEL-0.005);
            const atWall=o.type==='speaker' && project.room.type==='living' &&
                Math.abs(frontWallDistance(geometry,bestObjects.find(item=>item.id===o.id),initial)-
                    (project.optimization.frontWallMax??0.6))<=0.02;
            if(!atLimit && !atWall) continue;
            const relaxed=layoutProject(project,{...project.plan,...best.placements});
            const setting=atWall?'frontWallMax':'mobility',value=atWall?(project.optimization.frontWallMax??0.6)+0.3:'free';
            relaxed.optimization={...project.optimization,...(atWall?{frontWallMax:value}:{})};
            if(atLimit && !atWall) relaxed.objects=relaxed.objects.map(obj=>g.ids.includes(obj.id)?{...obj,mobility:'free'}:obj);
            const trial={...g,object:relaxed.objects.find(obj=>obj.id===o.id)};
            const trials=[];
            for(const target of possible(relaxed,trial,0.22,project.plan)) {
                const next=trimSuggestion(translated(relaxed,trial,target),relaxed.plan,g.ids);
                if(!allowed(next,g.ids,true,project.plan) || displacesAir(o,next.plan[o.id])) continue;
                const pred=evaluate(next,quick);
                if(!pred.invalidReason) trials.push({next,score:pred.score});
            }
            for(const {next} of trials.sort((a,b)=>b.score-a.score)) {
                if(options.cancelled?.()) break;
                const pred=await exact(next);
                if(pred.invalidReason) continue;
                const effect=comparison(candidates[0].prediction,pred);
                if(visibleImprovement(effect)) {
                    relaxations.push({...effect,id:o.id,setting,value,placements:moved(relaxed.plan,next.plan)});
                    break;
                }
            }
        }
    }
    const selected=options.recommendation?candidates[0]:null;
    const treatmentBase=selected?.prediction??baseline;
    const treatmentTrial=(p,opts)=>evaluate(p,tables.get(modeKey(p,'plan',options.mobile))?.indices?
        {...opts,fixedSeats:quick.fixedSeats}:opts);
    const treatment=project.optimization.moveOnly || options.cancelled?.()?treatmentResult(treatmentBase):
        await treat(selected?.project??project,treatmentTrial,exact,treatmentBase,options);
    return {...treatment,candidates:candidates.map(item=>item.candidate),relaxations:relaxations.sort((a,b)=>b.score-a.score).slice(0,2)};
}

function treatmentResult(prediction,treatments=[],returns=prediction.invalidReason?[]:[prediction.score]) {
    return {treatments,returns,absorptionShortfall:absorptionShortfall(prediction)};
}
export function treatmentSearch(project,tables,options={}) {
    const evaluate=evaluator(tables);
    const baseline=evaluate(project,options);
    if(project.optimization.moveOnly || baseline.invalidReason)
        return treatmentResult(baseline);
    return treat(project,evaluate,p=>evaluate(p,options),baseline,options);
}
async function treat(project,evaluate,exact,baseline,options) {
    const geometry=baseGeometry(project),proposals=[],ids=new Set(project.objects.map(o=>o.id));
    for(const object of activeObjects(project,'plan')) {
        if(object.mobility==='fixed' || !['panel','diffuser','trap','curtain','rug'].includes(object.type)) continue;
        proposals.push({object,placement:{...project.plan[object.id],off:true},effort:'move'});
    }
    function propose(type,subtype,kind,faces,point,width,depth,height,household=false) {
        let n=proposals.length,id;
        do { id='treatment-'+type+'-'+n++; } while(ids.has(id));
        ids.add(id);
        const placement=attachPlacement(geometry,kind,faces,point,{gap:subtype==='panel'?0.05:0},height);
        if(!placement) return;
        if(kind==='face') placement.v-=height/2;
        const object={id,type,subtype,width,depth,height,mobility:'limited',varyHeight:false,minHeight:0,maxHeight:geometry.bounds.max.z};
        proposals.push({object,placement,effort:household?'household':'purchase'});
    }
    for(const opening of project.room.openings.filter(o=>o.type==='window')) {
        const face=geometry.faces.find(f=>f.id===opening.faceId);
        if(!face) continue;
        const {origin,u,v}=surfaceFrame(face);
        const center=add(origin,add(scale(u,opening.u),scale(v,opening.v)));
        propose('curtain','thick','face',[face.id],center,opening.width,0.04,opening.height,true);
    }
    function wallTreatments(face,point) {
        for(const [type,subtype] of [['panel','panel'],['panel','hybrid'],['diffuser','diffuser']])
            propose(type,subtype,'face',[face.id],point,...objectDimensions(type,subtype));
    }
    for(const r of baseline.reflections) {
        const f=geometry.faces.find(face=>face.id===r.faceId && containsPointOnFace(face,r.point));
        if(!f) continue;
        if(f.normal.z< -0.65) propose('rug','rug','face',[f.id],r.point,1.2,0.015,1.6,true);
        else {
            // Limit expensive room geometry changes from new furniture.
            if(Math.abs(f.normal.z)<0.5 && !proposals.some(p=>p.object.subtype==='bookshelf' && equal(p.placement.faces,[f.id])) &&
                proposals.filter(p=>p.object.subtype==='bookshelf').length<2)
                propose('furniture','bookshelf','face',[f.id],r.point,0.7,0.25,1.0,true);
            wallTreatments(f,r.point);
        }
    }
    const scene=sceneObjects(project,'plan'),seat=scene.find(o=>o.type==='seat'),speaker=scene.find(o=>o.type==='speaker');
    if(seat && speaker) {
        const forward=sub(seat.center,speaker.center);
        const rear=geometry.faces.filter(f=>Math.abs(f.normal.z)<0.5 && dot(f.normal,forward)>0)
            .map(f=>({f,d:dot(sub(f.vertices[0],seat.center),f.normal)}))
            .filter(({f,d})=>d>0 && containsPointOnFace(f,add(seat.center,scale(f.normal,d))))
            .sort((a,b)=>a.d-b.d)[0];
        if(rear) wallTreatments(rear.f,add(seat.center,scale(rear.f.normal,rear.d)));
    }
    if(baseline.physical.rt60<baseline.physical.targetMin) {
        const reflector=materialBands({type:'panel',subtype:'reflector'});
        for(const face of geometry.faces) {
            const bands=MATERIALS[faceMaterial(project.room,face)];
            if(Math.abs(face.normal.z)>=0.5 || bands[2]+bands[3]<=reflector[2]+reflector[3]) continue;
            const size=objectDimensions('panel','reflector'),{u}=surfaceFrame(face);
            for(const offset of [0,-size[0],size[0]])
                propose('panel','reflector','face',[face.id],add(face.center,scale(u,offset)),...size);
        }
    }
    for(const e of geometry.edges.filter(e=>e.concave!==false)) {
        const p=add(e.a,scale(sub(e.b,e.a),0.2));
        propose('trap','triangular','edge',e.faces,p,0.6,0.45,1.2);
    }
    for(const c of geometry.corners.filter(c=>c.concave))
        propose('trap','trihedral','corner',c.faces,c.point,0.6,0.6,0.6);
    const treatments=[],returns=[baseline.score];
    let current=project,prev=baseline;
    for(let j=0;j<4;j++) {
        const trials=[];
        const quick={...options,dragging:true},quickBaseline=evaluate(current,quick);
        // Avoid progressively drying out the room for small gains in other metrics.
        const floor=Math.min(prev.physical.rt60,prev.physical.targetMin);
        for(const [i,proposal] of proposals.entries()) {
            if(i%5===0) {
                await tick();
                if(options.cancelled?.()) return treatmentResult(prev,treatments,returns);
            }
            const {object,placement}=proposal;
            if(placement.off ? !isActive(current.plan[object.id]) : current.plan[object.id]) continue;
            const objects=placement.off?current.objects:[...current.objects,object];
            const next={...current,objects,plan:{...current.plan,[object.id]:placement}};
            if(!placement.off && !allowed(next,[object.id])) continue;
            const pred=evaluate(next,quick);
            if(prev.weights.reverb && displayDelta('rt60',floor,pred.physical.rt60)<0) continue;
            const practical=pred.score+(proposal.effort==='purchase'?0:0.15);
            if(pred.score>quickBaseline.score) trials.push({proposal,next,practical});
        }
        let accepted=false;
        for(const {proposal,next} of trials.sort((a,b)=>b.practical-a.practical)) {
            if(options.cancelled?.()) return treatmentResult(prev,treatments,returns);
            const pred=await exact(next);
            if(pred.invalidReason) continue;
            const result=comparison(prev,pred);
            if(!visibleImprovement(result)) continue;
            treatments.push({...proposal,...result,optional:result.gain<0.5});
            current=next;prev=pred;returns.push(pred.score);
            accepted=true;
            break;
        }
        if(!accepted) break;
    }
    return treatmentResult(prev,treatments,returns);
}

export function rescoreCandidates(project,candidates,tables,options={}) {
    const evaluate=evaluator(tables);
    const baseline=evaluate(project,options);
    if(baseline.invalidReason) return [];
    const rescored=candidates.flatMap(candidate=>{
        const ids=Object.keys(candidate.placements);
        if(ids.some(id=>!isActive(project.plan[id]))) return [];
        const next=trimSuggestion(layoutProject(project,{...project.plan,...candidate.placements}),project.plan,ids);
        if(ids.every(id=>equal(next.plan[id],project.plan[id])))return [];
        if(!allowed(next,ids,true,project.plan)) return [];
        const pred=evaluate(next,options);
        if(pred.invalidReason) return [];
        const updated=comparison(baseline,pred);
        if(!visibleImprovement(updated)) return [];
        return [{...candidate,...updated,placements:moved(project.plan,next.plan),rank:rank(baseline,pred)}];
    }).sort((a,b)=>b.score-a.score);
    const distinct=[];
    for(const candidate of rescored){
        const placement={...project.plan,...candidate.placements};
        if(!distinct.some(old=>nearPlacements(placement,{...project.plan,...old.placements})))distinct.push(candidate);
    }
    return distinct.sort((a,b)=>b.rank-a.rank);
}

function actionGroups(project) {
    const remaining=[];
    for(const group of [...groups(project,'plan'),...groups(project,'current')]) {
        const ids=new Set(group.ids);
        for(let i=remaining.length-1;i>=0;i--) if(remaining[i].some(id=>ids.has(id))) {
            remaining.splice(i,1)[0].forEach(id=>ids.add(id));
        }
        remaining.push([...ids]);
    }
    const changed=id=>!equal(scenePlacement(project.current[id]),scenePlacement(project.plan[id]));
    return remaining.map(ids=>ids.filter(changed)).filter(ids=>ids.length);
}

function stepReach(groups,targets,occupied,geometry) {
    // A target cannot be occupied until its present occupant has moved.
    const blocking=groups.map(ids=>groups.filter(other=>other!==ids&&targets.some(target=>ids.includes(target.id)&&
        occupied.some(obj=>other.includes(obj.id)&&collides(target,obj,geometry)))));
    return groups.map(unit=>{
        const pending=new Set([unit]);
        for(const ids of pending) for(const dependency of blocking[groups.indexOf(ids)]) pending.add(dependency);
        return [...pending];
    });
}

export function countSteps(project) {
    const groups=actionGroups(project);
    if(!groups.length)return 0;
    const reach=stepReach(groups,sceneObjects(project,'plan'),sceneObjects(project,'current'),baseGeometry(project));
    return reach.filter((edges,index)=>!edges.some(unit=>{
        const other=groups.indexOf(unit);
        return other<index&&reach[other].includes(groups[index]);
    })).length;
}

export function rankActions(project,tables,options={}) {
    const evaluate=evaluator(tables);
    let current=layoutProject(project,project.current);
    let prev=evaluate(current,options);
    const remaining=actionGroups(project);
    const actions=[],targets=sceneObjects(project,'plan'),geometry=baseGeometry(project);
    const changed=id=>!equal(scenePlacement(current.plan[id]),scenePlacement(project.plan[id]));
    const costs={move:1,household:1.5,heavy:3,purchase:4};
    function trial(ids) {
        const next=layoutProject(current,current.plan);
        for(const id of ids) {
            if(project.plan[id]) next.plan[id]=project.plan[id]; else delete next.plan[id];
        }
        const pred=evaluate(next,options);
        if(pred.score===null) return null;
        const efforts=project.objects.filter(o=>ids.includes(o.id)).map(o=>isActive(project.current[o.id])?
            (o.type==='furniture'?'heavy':'move'):['curtain','rug','bookshelf'].includes(o.subtype)?'household':'purchase');
        const effort=efforts.sort((a,b)=>costs[b]-costs[a])[0];
        const gain=pred.score-prev.score;
        return {ids,next,pred,effort,utility:gain/costs[effort],optional:gain<0.5};
    }
    while(true) {
        const groups=remaining.map(ids=>ids.filter(changed)).filter(ids=>ids.length);
        if(!groups.length) return actions;
        const reach=stepReach(groups,targets,sceneObjects(current,'plan'),geometry);
        let best=null;
        for(const [i,unit] of groups.entries()) {
            // Leave an acyclic prerequisite as its own step. Only a closed
            // cycle requires the user to carry out several moves together.
            if(reach[i].some(g=>!reach[groups.indexOf(g)].includes(unit))) continue;
            const item=trial(reach[i].flat());
            if(item && (!best || Number(item.optional)<Number(best.optional) || (item.optional===best.optional && item.utility>best.utility))) best=item;
        }
        best??=trial(groups.flat());
        if(!best) return actions;
        const {ids,next,pred,effort,optional}=best;
        actions.push({ids,...comparison(prev,pred),effort,optional});
        current=next;prev=pred;
    }
}

export async function placementMap(project,layout,table,options) {
    const {origin,u,v,width,height}=options;
    const objects=sceneObjects(project,layout);
    const seat=objects.find(o=>o.type==='seat'),o=objects.find(o=>o.id===options.id);
    const solidMap=options.kind==='placement' && o && displacesAir(o);
    // Each occupied cell of a solid-furniture map needs a new wave solution.
    // Use a coarser plane in its own cancellable worker.
    const fine=options.kind==='placement' && options.fine && !solidMap;
    const limit=solidMap?5:fine?160:100;
    // Space samples in metres so plan, elevation and section maps have comparable detail.
    // A placement or seat score costs more than sampling one pressure mode.
    const pressure=options.kind==='pressure';
    const cell=pressure?0.05:(options.mobile?0.09:0.07)*(fine?0.5:1);
    const intervals=pressure?96:(options.mobile?64:80)*(fine?2:1);
    const spacing=Math.max(cell,Math.max(width,height)/intervals);
    const count=(length,requested)=>Math.max(2,Math.min(limit,requested||Math.round(length/spacing)+1));
    const columns=count(width,options.columns),rows=count(height,options.rows);
    const values=new Float32Array(columns*rows).fill(NaN);
    const work=layoutProject(project,project[layout]),group=groups(work,'plan').find(g=>g.ids.includes(o?.id));
    const outside=group?new Uint8Array(Math.ceil(values.length/8)):null;
    const symmetric=Boolean(o?.pairId && o.placement.kind==='free' && group?.ids.length===2);
    const movementOrigin=options.kind==='placement' && o?.mobility==='limited' && o.placement.kind==='free'
        ?mobilityOrigin(work.current[o.id],work.plan[o.id]):undefined;
    const placementOptions={outside,symmetric,movementOrigin,solidMap:Boolean(solidMap)};
    const reasons=new Map();
    const blocked=reason=>reasons.set(reason,(reasons.get(reason)||0)+1);
    const mainReason=()=>[...reasons].filter(([reason])=>reason!=='unknown').sort((a,b)=>b[1]-a[1])[0]?.[0];
    const movable=next=>group.ids.every(id=>withinMobility(work.objects.find(obj=>obj.id===id),next.plan[id],
        work.current[id],work.plan[id]));
    const nominal=predictRoom(work,'plan',table,{dragging:true,frequencies:BASS_FREQUENCIES});
    const solids=acousticSolids(project,layout);
    if(nominal.invalidReason) return {origin,u,v,width,height,columns,rows,values,best:null,min:0,max:0,invalidReason:nominal.invalidReason};
    const sample=options.kind==='seats'?seatMapSampler(work,'plan',table,objects,seat,nominal.transitionHz):null;
    const main=sample?.(seat.center);
    let min=Infinity,max=-Infinity,best=null,bestAllowed=-Infinity;
    if(options.kind==='placement' && group && ['edge','corner'].includes(o.placement.kind)) {
        const geometry=baseGeometry(project),markers=[],strip=[];
        const sample=(target,faces)=>{
            const place=attachPlacement(geometry,o.placement.kind,faces,target,o.placement,o.height);
            if(!place) {blocked('unknown');return null;}
            const next=translated(work,{...group,object:o},place);
            const reason=blockedReason(next,group.ids,false,work.plan);
            if(reason) {blocked(reason);return null;}
            const result=predictRoom(next,'plan',table,{dragging:true,frequencies:BASS_FREQUENCIES});
            if(result.invalidReason) {blocked('unknown');return null;}
            const value=result.score-nominal.score, within=movable(next);
            const frame=supportFrame(geometry,place.kind,faces);
            const point=add(frame.origin,scale(frame.v,place.u));
            if(within && value>bestAllowed) {bestAllowed=value;best=point;}
            max=Math.max(max,value);
            min=Math.min(min,value);
            return {point,value,faces,within};
        };
        await tick();
        if(options.cancelled?.()) return null;
        let deadline=performance.now()+7;
        for(const target of attachmentTargets(geometry,o.placement.kind)) {
            if(performance.now()>=deadline) {await tick();if(options.cancelled?.()) return null;deadline=performance.now()+7;}
            const marker=sample(target.point,target.faces);
            if(marker) markers.push(marker);
        }
        if(o.placement.kind==='edge') {
            const {faces,u}=o.placement,frame=supportFrame(geometry,'edge',faces);
            const range=edgeStartRange(frame.ranges,u,o.height);
            const count=range.max>range.min?21:1;
            for(let i=0;i<count;i++) {
                if(performance.now()>=deadline) {await tick();if(options.cancelled?.()) return null;deadline=performance.now()+7;}
                const start=count===1?range.min:range.min+(range.max-range.min)*i/(count-1);
                const marker=sample(add(frame.origin,scale(frame.v,start)),faces);
                if(marker) strip.push(marker);
            }
        }
        const current=sample(o.pose,o.placement.faces);
        return {origin,u,v,width,height,columns,rows,values,best:best||(current?.within?current.point:null),markers,strip,
            ...placementOptions,reason:mainReason(),min:isFinite(min)?min:0,max:isFinite(max)?max:0};
    }
    let nextYield=performance.now();
    for(let j=0;j<rows;j++) for(let i=0;i<columns;i++) {
        if(performance.now()>=nextYield) {
            await tick();
            if(options.cancelled?.()) return null;
            nextYield=performance.now()+7;
        }
        const p=add(origin,add(scale(u,width*i/(columns-1)),scale(v,height*j/(rows-1))));
        let value,within=true;
        if(options.kind==='pressure') {
            if(!containsAir(solids,p)) continue;
            value=Math.abs(modeSample(table,p)[options.modeIndex??1]);
        } else if(sample) {
            if(!containsAir(solids,p)) continue;
            const levels=sample(p);
            value=Math.sqrt(levels.reduce((sum,v,k)=>sum+(v-main[k])**2,0)/levels.length);
        } else {
            const target=o;
            if(!target) continue;
            const original=target.placement;
            const pose=target.pose||worldPose(work,target,original,baseGeometry(work),'plan');
            const replacement=original.kind==='free'?{...original,x:p.x,y:p.y,z:original.z+p.z-pose.z}:
                attachPlacement(baseGeometry(work),original.kind,original.faces,p,original,target.height);
            if(!replacement) {blocked('unknown');continue;}
            const g=group;
            if(!g) continue;
            const next=translated(work,{...g,object:target},replacement);
            const reason=blockedReason(next,g.ids,false,work.plan);
            if(reason) {blocked(reason);continue;}
            const candidateTable=solidMap?solveModes(acousticSolids(next,'plan'),{mobile:options.mobile}):table;
            const result=predictRoom(next,'plan',candidateTable,{dragging:true,frequencies:BASS_FREQUENCIES,reciprocal:target.type==='seat'||target.subtype==='sofa'});
            if(result.invalidReason) {blocked('unknown');continue;}
            value=result.score-nominal.score;
            within=movable(next);
        }
        const index=j*columns+i;
        values[index]=value;
        if(!within) outside[index>>3]|=1<<(index&7);
        if(within && value>bestAllowed && options.kind!=='seats') {bestAllowed=value;best=p;}
        if(value>max) max=value;
        if(value<min) {min=value;if(options.kind==='seats') best=p;}
    }
    if(!best && group && movable(work) && allowed(work,group.ids,false,work.plan)) best=o.pose;
    const seatPressure=pressure&&seat&&max>0
        ?20*Math.log10(Math.max(1e-6,Math.abs(modeSample(table,seat.center)[options.modeIndex??1])/max))
        :null;
    return {origin,u,v,width,height,columns,rows,values,best,...placementOptions,reason:mainReason(),seatPressure,
        min:Number.isFinite(min)?min:0,max:Number.isFinite(max)?max:0};
}
