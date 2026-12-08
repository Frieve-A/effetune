import { vec,add,sub,scale,dot,distance,mix,containsAir,containsPointOnFace,surfaceFrame,volumeInAir } from './geometry.js';
import { sceneObjects,baseGeometry,openingAt,modeKey,acousticSolids } from './acoustics.js';
import { displacesAir } from './materials.js';
import { solveModes,modeSample } from './modal.js';
import { predictRoom,robustChange,BASS_FREQUENCIES,seatMapSampler } from './prediction.js';
import { moveObjects,seatsOnSofa } from './model.js';
import { attachPlacement,attachmentTargets,edgeFragment,boxesOverlap,objectFaces,worldPose } from './placement.js';

export const MIN_PLACEMENT_GAIN=0.01;

const cm=v=>Math.round(v*100)/100;
const equal=(a,b)=>JSON.stringify(a)===JSON.stringify(b);
const moved=(a,b)=>Object.fromEntries([...new Set([...Object.keys(a),...Object.keys(b)])].filter(k=>!equal(a[k],b[k])).map(k=>[k,b[k]??null]));
const layoutProject=(project,plan)=>({...project,plan:{...plan}});
function groups(project,layout) {
    const objects=project.objects.filter(o=>project[layout][o.id]);
    const seen=new Set(),result=[];
    for(const o of [...objects].sort((a,b)=>Number(b.subtype==='sofa')-Number(a.subtype==='sofa'))) {
        if(seen.has(o.id)) continue;
        const ids=[o.id];
        if(project.optimization.symmetry && o.pairId) ids.push(...objects.filter(p=>p.pairId===o.pairId&&p.id!==o.id).map(p=>p.id));
        if(o.subtype==='sofa') ids.push(...seatsOnSofa(project,layout,o).map(s=>s.id));
        ids.forEach(id=>seen.add(id));result.push({object:o,ids});
    }
    return result;
}
function withinMobility(object,placement,origin,start) {
    if(!placement || !start) return true;
    if(object.mobility==='fixed') return equal(start,placement);
    if(placement.kind==='free') {
        if(!object.varyHeight && Math.abs(placement.z-start.z)>0.001) return false;
        if(object.varyHeight && (placement.z<(object.minHeight??0)-0.001 || placement.z>(object.maxHeight??Infinity)+0.001)) return false;
    }
    if(object.mobility!=='limited') return true;
    const anchor=origin||start;
    if(placement.kind!==anchor.kind || !equal(placement.faces,anchor.faces)) return false;
    return (placement.kind==='free'?['x','y','z']:['u','v']).every(k=>Math.abs((placement[k]||0)-(anchor[k]||0))<=0.30001);
}
function allowed(project,ids,strict=true,startPlan=project.plan) {
    const room=project.room,geometry=baseGeometry(project),objects=sceneObjects(project,'plan');
    if(ids.some(id=>project.plan[id] && !objects.some(o=>o.id===id))) return false;
    for(const o of objects.filter(o=>ids.includes(o.id))) {
        if(strict && !withinMobility(o,o.placement,project.current[o.id],startPlan[o.id])) return false;
        const faces=objectFaces(o,o.placement,o.pose,geometry),corners=faces.flatMap(f=>f.vertices);
        if(!volumeInAir(room.solids,geometry,faces)) return false;
        for(const other of objects) {
            if(o.id===other.id || (o.type==='seat'&&other.subtype==='sofa') || (other.type==='seat'&&o.subtype==='sofa')) continue;
            if(other.type==='exclusion') {
                const floor=geometry.faces.find(f=>f.id===other.placement.faces?.[0])?.normal.z< -0.65;
                const sameMount=o.placement.faces?.includes(other.placement.faces?.[0]);
                const depth=floor||sameMount?Math.max(geometry.bounds.max.z-geometry.bounds.min.z,other.depth):other.depth;
                const pose={...other.pose,...add(other.pose,scale(other.pose.axes[1],(depth-other.depth)/2))};
                if(boxesOverlap(o,{...other,pose,depth})) return false;
            } else if(boxesOverlap(o,other)) return false;
        }
        if(o.type==='speaker'||o.type==='subwoofer') {
            if(objects.some(s=>s.type==='seat' && distance(o.center,s.center)<(project.optimization.minSeatDistance??0.5))) return false;
            for(const face of geometry.faces.filter(f=>Math.abs(f.normal.z)<0.65)) {
                const d=dot(sub(face.vertices[0],o.center),face.normal);
                if(!containsPointOnFace(face,add(o.center,scale(face.normal,d)))) continue;
                if(d>=0 && d<(project.optimization.minWall??0.1)) return false;
            }
            if(strict && o.type==='speaker' && room.type==='living') {
                const current=project.current[o.id]||o.pose;
                const front=geometry.faces.filter(f=>dot(f.normal,o.pose.axes[1])< -0.6 && Math.abs(f.normal.z)<0.5)
                    .map(f=>({f,d:dot(sub(f.vertices[0],current),f.normal)})).filter(v=>v.d>=0).sort((a,b)=>a.d-b.d)[0];
                if(front && dot(sub(front.f.vertices[0],o.center),front.f.normal)>(project.optimization.frontWallMax??0.6)+0.001) return false;
            }
        }
        const placement=o.placement;
        for(const id of placement.faces||[]) {
            const faces=geometry.faces.filter(f=>id===f.id);
            if(!faces.length) return false;
            const face=faces[0], frame=surfaceFrame(face);
            const footprint=corners.map(p=>sub(p,scale(face.normal,dot(sub(p,face.vertices[0]),face.normal))));
            if(placement.kind==='face' && footprint.some(p=>!faces.some(f=>containsPointOnFace(f,p)))) return false;
            const uv=footprint.map(p=>({x:dot(sub(p,frame.origin),frame.u),y:dot(sub(p,frame.origin),frame.v)}));
            const [x0,x1,y0,y1]=[Math.min(...uv.map(p=>p.x)),Math.max(...uv.map(p=>p.x)),Math.min(...uv.map(p=>p.y)),Math.max(...uv.map(p=>p.y))];
            if(room.openings.some(a=>id===a.faceId && !(o.type==='curtain'&&a.type==='window') &&
                x0<a.u+a.width/2 && x1>a.u-a.width/2 && y0<a.v+a.height/2 && y1>a.v-a.height/2)) return false;
        }
    }
    return true;
}
function translated(project,group,target) {
    const copy=layoutProject(project,project.plan),o=group.object,p=project.plan[o.id];
    if(target.kind==='free') moveObjects(copy,'plan',[o.id],vec(cm(target.x)-p.x,cm(target.y)-p.y,target.z===p.z?0:cm(target.z)-p.z),baseGeometry(project));
    else copy.plan[o.id]=target;
    return copy;
}
function possible(project,group,localStep) {
    const o=group.object,p=project.plan[o.id],origin=project.current[o.id]||p;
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
            const attached=attachPlacement(geometry,p.kind,t.faces,t.point,p);
            if(!attached) continue;
            const same=equal(t.faces,p.faces) && (p.kind!=='edge' ||
                edgeFragment(geometry,t.faces,attached.u)===edgeFragment(geometry,p.faces,p.u));
            const mount=same?p:attached;
            const delta=localStep||0.3;
            for(const du of (p.kind==='corner'?[0]:[-delta,0,delta])) for(const dv of (p.kind==='face'?[-delta,0,delta]:[0])) {
                const u=cm(mount.u+du),v=cm(mount.v+dv);
                if(!limited || Math.max(Math.abs(u-origin.u),Math.abs(v-origin.v))<=0.301) out.push({...mount,u,v});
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
    const range=k=>limited?[Math.max(min[k],origin[k]-0.3),Math.min(max[k],origin[k]+0.3)]:
        [min[k]+0.15,max[k]-0.15];
    const out=[];
    for(const x of coords('x',...range('x'))) for(const y of coords('y',...range('y'))) {
        const zMin=Math.max(o.minHeight??0,limited?origin.z-0.3:0),zMax=Math.min(o.maxHeight??max.z,limited?origin.z+0.3:max.z);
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
function principalEffect(before,after) {
    const a=before.physical,b=after.physical;
    const dipIndex=after.frequencies?.indexOf(a.dipHz)??-1;
    const dipAfter=after.bassDips?.[dipIndex]??b.dipDb;
    const outsideTarget=(v,p)=>Math.max(0,p.targetMin-v,v-p.targetMax);
    const values=[['dipDb',6,a.dipDb,dipAfter,dipAfter-a.dipDb],['seatSpreadDb',3,a.seatSpreadDb,b.seatSpreadDb,a.seatSpreadDb-b.seatSpreadDb],
        ['reflectionDb',5,a.reflectionDb,b.reflectionDb,a.reflectionDb-b.reflectionDb],
        ['rt60',0.2,a.rt60,b.rt60,outsideTarget(a.rt60,a)-outsideTarget(b.rt60,b)],
        ['distanceCm',15,a.distanceCm,b.distanceCm,a.distanceCm-b.distanceCm]]
        .filter(([, ,from,to])=>Number.isFinite(from) && Number.isFinite(to));
    if(!values.length) return null;
    const improves=values.some(v=>v[4]>0);
    values.sort((x,y)=>improves?y[4]/y[1]-x[4]/x[1]:Math.abs(y[4])/y[1]-Math.abs(x[4])/x[1]);
    const [metric,,from,to]=values[0];
    return {metric,before:from,after:to,...(metric==='dipDb' && (dipIndex>=0||a.dipHz===b.dipHz)?{frequency:a.dipHz}:{})};
}
function result(project,start,pred,baseline) {
    return {placements:moved(start,project.plan),score:pred.score,physical:pred.physical,effect:principalEffect(baseline,pred),
        robust:robustChange(pred.score-baseline.score,changes(baseline,pred)),gain:pred.score-baseline.score};
}
const tick=()=>new Promise(resolve=>setTimeout(resolve,0));
export async function optimizeRoom(project,tables,options={}) {
    const evaluate=evaluator(tables);
    const baseline=evaluate(project,options),units=groups(project,'plan').filter(g=>g.object.mobility!=='fixed');
    if(baseline.invalidReason) return {candidates:[],relaxations:[],treatments:[],returns:[]};
    const quick={mobile:options.mobile,frequencies:BASS_FREQUENCIES,dragging:true,fixedSeats:Object.fromEntries(sceneObjects(project,'plan')
        .filter(o=>o.type==='seat').map(o=>[o.id,o.center]))};
    let leaders=[{p:project,r:baseline}],completed=0;
    const attempted=new Set(),seenSolids=new Set([modeKey(project,'plan',options.mobile)]);
    for(const step of [0,0.09,0.03,0.01]) for(const g of units) {
        if(options.cancelled?.()) break;
        const pool=leaders.slice();
        for(const {p} of leaders) for(const target of possible(p,g,step)) {
            if(options.cancelled?.()) break;
            const next=translated(p,g,target),key=JSON.stringify(next.plan);
            if(attempted.has(key) || !allowed(next,g.ids,true,project.plan)) continue;
            attempted.add(key);
            if(displacesAir(g.object)) {
                const shape=modeKey(next,'plan',options.mobile);
                if(!seenSolids.has(shape)&&seenSolids.size>=4) continue;
                seenSolids.add(shape);
            }
            const r=evaluate(next,quick);
            if(r.score>baseline.score+MIN_PLACEMENT_GAIN) pool.push({p:next,r});
            if(attempted.size%15===0) await tick();
        }
        pool.sort((a,b)=>b.r.score-a.r.score);
        leaders=[];
        for(const candidate of pool) {
            if(leaders.some(old=>Object.keys(candidate.p.plan).every(id=>{
                const a=candidate.p.plan[id],b=old.p.plan[id];
                return a.kind==='free'?distance(a,b)<0.09:equal(a,b);
            }))) continue;
            leaders.push(candidate);
            if(leaders.length===3) break;
        }
        completed++;
        options.onProgress?.(completed/(4*units.length+1));
    }
    const candidates=[];
    for(const {p} of leaders) {
        if(units.some(g=>!allowed(p,g.ids,true,project.plan))) continue;
        const table=tables.get(modeKey(p,'plan',options.mobile));
        const pred=table?.indices && options.exactPrediction?await options.exactPrediction(p):evaluate(p,options);
        const candidate={...result(p,project.plan,pred,baseline),rank:pred.score+0.3*Math.min(...changes(baseline,pred))};
        if(candidate.gain>MIN_PLACEMENT_GAIN) candidates.push(candidate);
    }
    candidates.sort((a,b)=>b.rank-a.rank);
    const relaxations=[];
    const best=candidates[0];
    if(best && !options.cancelled?.()) {
        for(const g of units) {
            const o=g.object,p=best.placements[o.id],initial=project.current[o.id];
            if(p?.kind!=='free' || !initial) continue;
            const atLimit=o.mobility==='limited' && ['x','y','z'].some(k=>Math.abs(p[k]-initial[k])>=0.295);
            const atWall=o.type==='speaker' && project.room.type==='living' &&
                Math.abs(p.y-baseGeometry(project).bounds.min.y-(project.optimization.frontWallMax??0.6))<=0.02;
            if(!atLimit && !atWall) continue;
            const relaxed=layoutProject(project,{...project.plan,...best.placements});
            const setting=atWall?'frontWallMax':'mobility',value=atWall?(project.optimization.frontWallMax??0.6)+0.3:'free';
            relaxed.optimization={...project.optimization,...(atWall?{frontWallMax:value}:{})};
            if(atLimit && !atWall) relaxed.objects=relaxed.objects.map(obj=>g.ids.includes(obj.id)?{...obj,mobility:'free'}:obj);
            const trial={...g,object:relaxed.objects.find(obj=>obj.id===o.id)};
            let improvement=null;
            for(const target of possible(relaxed,trial,0.22)) {
                const next=translated(relaxed,trial,target);
                if(!allowed(next,g.ids,true,project.plan) || displacesAir(o)) continue;
                const pred=evaluate(next,quick);
                if(pred.score>best.score+0.5 && (!improvement || pred.score>improvement.score))
                    improvement={id:o.id,setting,value,score:pred.score,physical:pred.physical,effect:principalEffect({physical:best.physical},pred),robust:false};
            }
            if(improvement) relaxations.push(improvement);
        }
    }
    const {treatments,returns}=options.cancelled?.()?{treatments:[],returns:[baseline.score]}:await treat(project,evaluate,baseline,options);
    return {candidates,relaxations:relaxations.sort((a,b)=>b.score-a.score).slice(0,2),treatments,returns};
}

export function treatmentSearch(project,tables,options={}) {
    const evaluate=evaluator(tables);
    const baseline=evaluate(project,options);
    return baseline.invalidReason?{treatments:[],returns:[]}:treat(project,evaluate,baseline,options);
}
async function treat(project,evaluate,baseline,options) {
    const geometry=baseGeometry(project),proposals=[],ids=new Set(project.objects.map(o=>o.id));
    function propose(type,subtype,kind,faces,point,width,depth,height,household=false) {
        let n=proposals.length,id;
        do { id='treatment-'+type+'-'+n++; } while(ids.has(id));
        ids.add(id);
        const placement=attachPlacement(geometry,kind,faces,point,{gap:type==='panel'?0.05:0});
        if(!placement) return;
        if(kind==='face') placement.v-=height/2;
        const object={id,type,subtype,width,depth,height,mobility:'limited',varyHeight:false,minHeight:0,maxHeight:geometry.bounds.max.z};
        proposals.push({object,placement,effort:household?'household':'purchase'});
    }
    for(const r of baseline.reflections) {
        const f=geometry.faces.find(face=>face.id===r.faceId && containsPointOnFace(face,r.point));
        if(!f) continue;
        if(f.normal.z< -0.65) propose('rug','rug','face',[f.id],r.point,1.2,0.015,1.6,true);
        else {
            if(openingAt(project.room,f,r.point)?.type==='window')
                propose('curtain','curtain','face',[f.id],r.point,1.0,0.05,1.5,true);
            // Two displacing proposals give at most four distinct shapes, including the baseline.
            if(Math.abs(f.normal.z)<0.5 && !proposals.some(p=>p.object.subtype==='bookshelf' && equal(p.placement.faces,[f.id])) &&
                proposals.filter(p=>p.object.subtype==='bookshelf').length<2)
                propose('furniture','bookshelf','face',[f.id],r.point,0.7,0.25,1.0,true);
            propose('panel','panel','face',[f.id],r.point,0.6,0.1,1.2);
        }
    }
    const scene=sceneObjects(project,'plan'),seat=scene.find(o=>o.type==='seat'),speaker=scene.find(o=>o.type==='speaker');
    if(seat && speaker) {
        const forward=sub(seat.center,speaker.center);
        const rear=geometry.faces.filter(f=>Math.abs(f.normal.z)<0.5 && dot(f.normal,forward)>0)
            .map(f=>({f,d:dot(sub(f.vertices[0],seat.center),f.normal)}))
            .filter(({f,d})=>d>0 && containsPointOnFace(f,add(seat.center,scale(f.normal,d))))
            .sort((a,b)=>a.d-b.d)[0];
        if(rear) propose('panel','panel','face',[rear.f.id],add(seat.center,scale(rear.f.normal,rear.d)),0.6,0.1,1.2);
    }
    for(const e of geometry.edges.filter(e=>e.concave!==false)) {
        const p=add(e.a,scale(sub(e.b,e.a),0.2));
        propose('trap','edge','edge',e.faces,p,0.6,0.45,1.2);
    }
    for(const c of geometry.corners.filter(c=>c.concave))
        propose('trap','trihedral','corner',c.faces,c.point,0.6,0.6,0.6);
    const treatments=[],returns=[baseline.score];
    let current=project,prev=baseline;
    for(let j=0;j<4;j++) {
        let greatest=null;
        for(const [i,proposal] of proposals.entries()) {
            if(i%5===0) {
                await tick();
                if(options.cancelled?.()) return {treatments,returns};
            }
            const {object,placement}=proposal;
            if(current.plan[object.id]) continue;
            const next={...current,objects:[...current.objects,object],plan:{...current.plan,[object.id]:placement}};
            if(!allowed(next,[object.id])) continue;
            const pred=evaluate(next,{...options,dragging:true});
            const practical=pred.score+(proposal.effort==='household'?0.15:0);
            if(pred.score>prev.score+0.02 && (!greatest||practical>greatest.practical)) greatest={proposal,next,practical};
        }
        if(!greatest) break;
        current=greatest.next;
        const pred=evaluate(current,options);
        treatments.push({...greatest.proposal,score:pred.score,physical:pred.physical,effect:principalEffect(prev,pred),optional:pred.score-prev.score<0.5,
            robust:robustChange(pred.score-prev.score,changes(prev,pred))});
        prev=pred;returns.push(pred.score);
    }
    return {treatments,returns};
}

export function rescoreCandidates(project,candidates,tables,options={}) {
    const evaluate=evaluator(tables);
    const baseline=evaluate(project,options);
    if(baseline.invalidReason) return [];
    return candidates.flatMap(candidate=>{
        const ids=Object.keys(candidate.placements);
        if(ids.some(id=>!project.plan[id])) return [];
        const next=layoutProject(project,{...project.plan,...candidate.placements});
        if(!allowed(next,ids,true,project.plan)) return [];
        const pred=evaluate(next,options);
        if(pred.invalidReason) return [];
        return [{...candidate,...result(next,project.plan,pred,baseline),placements:candidate.placements,
            rank:pred.score+0.3*Math.min(...changes(baseline,pred))}];
    }).sort((a,b)=>b.rank-a.rank);
}

export function rankActions(project,tables,options={}) {
    const evaluate=evaluator(tables);
    let current=layoutProject(project,project.current);
    let prev=evaluate(current,options);
    const remaining=[];
    for(const group of [...groups(project,'plan'),...groups(project,'current')]) {
        const ids=new Set(group.ids);
        for(let i=remaining.length-1;i>=0;i--) if(remaining[i].some(id=>ids.has(id))) {
            remaining.splice(i,1)[0].forEach(id=>ids.add(id));
        }
        remaining.push([...ids]);
    }
    const actions=[],targets=sceneObjects(project,'plan');
    const costs={move:1,household:1.5,heavy:3,purchase:4};
    function trial(ids) {
        const next=layoutProject(current,current.plan);
        for(const id of ids) {
            if(project.plan[id]) next.plan[id]=project.plan[id]; else delete next.plan[id];
        }
        const pred=evaluate(next,options);
        if(pred.score===null) return null;
        const efforts=project.objects.filter(o=>ids.includes(o.id)).map(o=>project.current[o.id]?
            (o.type==='furniture'?'heavy':'move'):['curtain','rug','bookshelf'].includes(o.subtype)?'household':'purchase');
        const effort=efforts.sort((a,b)=>costs[b]-costs[a])[0];
        const gain=pred.score-prev.score;
        return {ids,next,pred,effort,utility:gain/costs[effort],optional:gain<0.5};
    }
    while(true) {
        const groups=remaining.filter(ids=>ids.some(id=>!equal(current.plan[id],project.plan[id])));
        if(!groups.length) return actions;
        const occupied=sceneObjects(current,'plan');
        // A target cannot be occupied until its present occupant has moved.
        // Close over those dependencies so swaps and longer cycles are one step.
        const blocking=groups.map(ids=>groups.filter(other=>other!==ids && targets.some(target=>ids.includes(target.id) &&
            occupied.some(o=>other.includes(o.id) && !equal(current.plan[o.id],project.plan[o.id]) &&
                !(target.type==='seat'&&o.subtype==='sofa') && !(target.subtype==='sofa'&&o.type==='seat') && boxesOverlap(target,o)))));
        const reach=groups.map(unit=>{
            const pending=new Set([unit]);
            for(const ids of pending) for(const dependency of blocking[groups.indexOf(ids)]) pending.add(dependency);
            return [...pending];
        });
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
        actions.push({ids,score:pred.score,physical:pred.physical,beforePhysical:prev.physical,
            robust:robustChange(pred.score-prev.score,changes(prev,pred)),effort,optional,effect:principalEffect(prev,pred)});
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
    const limit=solidMap?5:100;
    // Space samples in metres so plan, elevation and section maps have comparable detail.
    // A placement or seat score costs more than sampling one pressure mode.
    const pressure=options.kind==='pressure';
    const cell=pressure?0.05:options.mobile?0.09:0.07;
    const intervals=pressure?96:options.mobile?64:80;
    const spacing=Math.max(cell,Math.max(width,height)/intervals);
    const count=(length,requested)=>Math.max(2,Math.min(limit,requested||Math.round(length/spacing)+1));
    const columns=count(width,options.columns),rows=count(height,options.rows);
    const values=new Float32Array(columns*rows).fill(NaN);
    const work=layoutProject(project,project[layout]),group=groups(work,'plan').find(g=>g.ids.includes(o?.id));
    const nominal=predictRoom(work,'plan',table,{dragging:true,frequencies:BASS_FREQUENCIES});
    const solids=acousticSolids(project,layout);
    if(nominal.invalidReason) return {origin,u,v,width,height,columns,rows,values,best:null,min:0,max:0,invalidReason:nominal.invalidReason};
    const sample=options.kind==='seats'?seatMapSampler(work,'plan',table,objects,seat,nominal.transitionHz):null;
    const main=sample?.(seat.center);
    let min=Infinity,max=-Infinity,best=null;
    if(options.kind==='placement' && group && ['edge','corner'].includes(o.placement.kind)) {
        const geometry=baseGeometry(project),markers=[],strip=[];
        const sample=(point,faces)=>{
            const place=attachPlacement(geometry,o.placement.kind,faces,point,o.placement);
            if(!place) return null;
            const next=translated(work,{...group,object:o},place);
            if(!allowed(next,group.ids,false)) return null;
            const value=predictRoom(next,'plan',table,{dragging:true,frequencies:BASS_FREQUENCIES}).score-nominal.score;
            if(value>max) {max=value;best=point;}
            min=Math.min(min,value);
            return {point,value,faces};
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
            const edge=edgeFragment(geometry,o.placement.faces,o.placement.u);
            if(edge) for(let i=0;i<=20;i++) {
                if(performance.now()>=deadline) {await tick();if(options.cancelled?.()) return null;deadline=performance.now()+7;}
                const marker=sample(mix(edge.a,edge.b,i/20),edge.faces);
                if(marker) strip.push(marker);
            }
        }
        return {origin,u,v,width,height,columns,rows,values,best,markers,strip,min:isFinite(min)?min:0,max:isFinite(max)?max:0};
    }
    let nextYield=performance.now();
    for(let j=0;j<rows;j++) for(let i=0;i<columns;i++) {
        if(performance.now()>=nextYield) {
            await tick();
            if(options.cancelled?.()) return null;
            nextYield=performance.now()+7;
        }
        const p=add(origin,add(scale(u,width*i/(columns-1)),scale(v,height*j/(rows-1))));
        let value;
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
                attachPlacement(baseGeometry(work),original.kind,original.faces,p,original);
            if(!replacement) continue;
            const g=group;
            if(!g) continue;
            const next=translated(work,{...g,object:target},replacement);
            if(!allowed(next,g.ids,false)) continue;
            const candidateTable=solidMap?solveModes(acousticSolids(next,'plan'),{mobile:options.mobile}):table;
            const result=predictRoom(next,'plan',candidateTable,{dragging:true,frequencies:BASS_FREQUENCIES,reciprocal:target.type==='seat'||target.subtype==='sofa'});
            if(result.invalidReason) continue;
            value=result.score-nominal.score;
        }
        values[j*columns+i]=value;
        if(value>max) {max=value;if(options.kind!=='seats') best=p;}
        if(value<min) {min=value;if(options.kind==='seats') best=p;}
    }
    return {origin,u,v,width,height,columns,rows,values,best,min:Number.isFinite(min)?min:0,max:Number.isFinite(max)?max:0};
}
