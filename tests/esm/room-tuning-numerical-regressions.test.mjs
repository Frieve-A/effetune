import assert from 'node:assert/strict';
import test from 'node:test';
import { createProject,addObject } from '../../features/room-tuning/model.js';
import { vec,sub,dot,resolveGeometry } from '../../features/room-tuning/geometry.js';
import { boxSolid,makeRoom } from '../../features/room-tuning/templates.js';
import { solveModes,makeGrid,modeSample,SOUND_SPEED } from '../../features/room-tuning/modal.js';
import { modeKey,sceneObjects,acousticSolids,surfaceRegions,eyring,AIR_LOSS } from '../../features/room-tuning/acoustics.js';
import { attachmentTargets,attachPlacement } from '../../features/room-tuning/placement.js';
import { calibrateImpulse } from '../../features/room-tuning/calibration.js';
import { predictRoom,BASS_FREQUENCIES } from '../../features/room-tuning/prediction.js';
import { placementMap,optimizeRoom,rankActions,rescoreCandidates,treatmentSearch } from '../../features/room-tuning/search.js';
import { optimizationKey } from '../../features/room-tuning/engine.js';
import { optimizerTable } from '../../features/room-tuning/optimizer-table.js';
import { installWorker } from '../../features/room-tuning/calculation-worker.js';

const starter=createProject(),options={mobile:true},table=solveModes(starter.room.solids,options);
const tables=p=>new Map([[modeKey(p,'plan',true),table]]);
const plane={origin:vec(),u:vec(1),v:vec(0,1),width:4,height:5,columns:22,rows:18,mobile:true};
const near=(a,b,tolerance)=>assert.ok(Math.abs(a-b)<=tolerance,`${a} differs from ${b}`);

test('default map density follows the physical plane and each new sample evaluates that location',async()=>{
    const p=createProject(),speaker=p.objects.find(o=>o.channel==='L');
    const surface={origin:vec(0,0,p.current[speaker.id].z),u:vec(1),v:vec(0,1),width:4,height:5};
    const map=await placementMap(p,'current',table,{...surface,kind:'placement',id:speaker.id,mobile:true});
    assert.ok(map.columns>=44 && map.rows>=55);
    const dx=surface.width/(map.columns-1),dy=surface.height/(map.rows-1);
    near(dx,dy,0.003);
    const i=map.values.findIndex((v,j)=>j>map.columns*3 && Number.isFinite(v));
    assert.ok(i>=0);
    const origin=vec((i%map.columns)*dx,Math.floor(i/map.columns)*dy,surface.origin.z);
    const check=await placementMap(p,'current',table,{...surface,kind:'placement',id:speaker.id,mobile:true,
        origin,width:dx,height:dy,columns:2,rows:2});
    near(map.values[i],check.values[0],1e-5);

    const section={...surface,origin:vec(0,2.5,0),v:vec(0,0,1),height:2.5};
    const pressure=await placementMap(p,'current',table,{...section,kind:'pressure',modeIndex:4});
    assert.ok(pressure.columns>=80 && pressure.rows>=50);
    near(pressure.values[pressure.columns*10+12],Math.abs(modeSample(table,vec(
        12*section.width/(pressure.columns-1),2.5,10*section.height/(pressure.rows-1)))[4]),1e-6);
});

test('a small solid or enclosed air box preserves the cut-cell air volume under a pitched roof',()=>{
    const tiny=boxSolid('corner','solid',0.05,0.05,0.05,vec(3.9,4.9,0));
    const contained=boxSolid('inside','air',0.1,0.1,0.1,vec(1,1,1));
    for(const roof of ['shed','gable']) {
        const room=makeRoom({roof,width:4,depth:5,lowHeight:2.2,highHeight:3.4});
        for(const solids of [room.solids,[...room.solids,tiny],[...room.solids,contained]]) {
            const g=resolveGeometry(solids),step=SOUND_SPEED/(9.5*250*Math.cbrt(50/g.volume));
            const grid=makeGrid(solids,g,step,48000);
            assert.equal(grid.components,1);
            near(grid.mass.reduce((v,m)=>v+m*m,0)/g.volume,1,0.003);
        }
    }
});

test('bookshelf proposals retain the installed compact table after movable cabinet search fills the cache',async()=>{
    const p=createProject(),[id]=addObject(p,'current','furniture','cabinet');
    p.objects.forEach(o=>o.mobility=o.id===id?'limited':'fixed');
    Object.assign(p.current[id],{x:0.8,y:2.2});
    p.plan[id]={...p.current[id]};
    const full=solveModes(acousticSolids(p,'plan'),options),compact=optimizerTable(p,'plan',full);
    const key=modeKey(p,'plan',true),installed=new Map([[key,compact]]);
    const result=await optimizeRoom(p,installed,{...options,exactPrediction:next=>predictRoom(next,'plan',full)});
    assert.ok(result.treatments.length);
    assert.equal(installed.get(key),compact);
    assert.equal(installed.size,1);
});

test('a background shape solve retries a failed allocation once and the worker reports exhausted memory',async t=>{
    const grow=WebAssembly.Memory.prototype.grow;
    let failures=0,limit=1;
    t.mock.method(WebAssembly.Memory.prototype,'grow',function(pages) {
        if(failures<limit) {failures++;throw new RangeError('Maximum memory size exceeded');}
        return grow.call(this,pages);
    });
    const result=await treatmentSearch(starter,new Map(),{...options,cancelled:()=>true});
    assert.equal(failures,1);
    assert.ok(Number.isFinite(result.returns[0]));

    failures=0;limit=Infinity;
    const messages=[],port={postMessage:message=>messages.push(message)};
    installWorker(port);
    await port.onmessage({data:{id:1,type:'solve',project:starter,options}});
    assert.equal(failures,2);
    assert.equal(messages.at(-1).code,'roomMemory');
});

test('source and ear validity use the complete acoustic air volume, including furniture',async()=>{
    const p=createProject(),seat=p.objects.find(o=>o.type==='seat'),speaker=p.objects.find(o=>o.channel==='L');
    for(const x of [5,500]) {
        p.plan[seat.id].x=x;
        const r=predictRoom(p,'plan',table);
        assert.equal(r.invalidReason,'seatOutside');assert.equal(r.score,null);assert.equal(r.responses.length,0);
    }
    p.plan[seat.id].x=p.current[seat.id].x;
    p.plan[speaker.id].x=-1;
    assert.equal(predictRoom(p,'plan',table).invalidReason,'sourceOutside');
    p.plan[speaker.id].x=p.current[speaker.id].x;
    const [id]=addObject(p,'plan','furniture','cabinet'),cabinet=p.objects.find(o=>o.id===id);
    cabinet.height=2;
    const volumeTable=solveModes(acousticSolids(p,'plan'),options);
    const {x,y}=p.plan[id];Object.assign(p.plan[seat.id],{x,y});
    assert.equal(predictRoom(p,'plan',volumeTable).invalidReason,'seatOutside');
    Object.assign(p.plan[seat.id],p.current[seat.id]);
    const map=await placementMap(p,'plan',volumeTable,{...plane,kind:'pressure',origin:vec(x,y,1),width:1,height:1,columns:2,rows:2});
    assert.ok(Number.isNaN(map.values[0]));assert.ok(Number.isFinite(map.values[3]));
});

test('an oblique sub-grid partition blocks flux and disconnected air volumes receive a geometry status',()=>{
    const p=createProject(),wall=boxSolid('wall','solid',7,0.02,2.5,vec(-1,3.3,0));
    wall.rotation.z=-15;
    for(const part of [wall,boxSolid('annex','air',2,2,2,vec(5,0,0))]) {
        p.room.solids=[starter.room.solids[0],part];
        const t=solveModes(p.room.solids,{step:0.24,cutoff:120});
        assert.equal(t.grid.components,2);assert.ok(t.frequencies[1]<1);
        assert.equal(predictRoom(p,'current',t).invalidReason,'disconnectedRoom');
    }
});

test('mixed 50/53/56 Hz resonances with unequal decays identify a shared multiplier and leave unexcited octaves intact',()=>{
    const fs=16000,f=[50,53,56],times=[0.2,0.8,0.2],previous={absorption:[0.8,1.2,1.3,0.7,1.1,1.6],damping:1.2};
    const ir=Float32Array.from({length:fs},(_,i)=>f.reduce((s,h,k)=>
        s+Math.sin(2*Math.PI*h*i/fs+0.12*k)*Math.exp(-Math.log(1000)*i/(fs*times[k])),0));
    for(const ratio of [1,2]) {
        const prediction={modes:f.map((frequency,i)=>({frequency,seconds:ratio*times[i]})),
            reverb:f.concat(f).map(()=>({seconds:0.3})),calibrationReference:{volume:50,area:85,previous}};
        const cal=calibrateImpulse(ir,fs,prediction);
        assert.deepEqual(cal.absorption,previous.absorption);near(cal.damping,ratio*previous.damping,0.06);
        const unsupported={...prediction,modes:[{frequency:140,seconds:0.5}]};
        assert.deepEqual(calibrateImpulse(ir,fs,unsupported),previous);
    }
});

test('partial windows and overlapping curtains contribute only their visible area on the resolved wall',()=>{
    const p=createProject(),geometry=resolveGeometry(p.room.solids),wall=geometry.faces.find(f=>f.id==='room/wall0');
    const frame=wall.frame,corner=wall.vertices[0],u=dot(sub(corner,frame.origin),frame.u),v=dot(sub(corner,frame.origin),frame.v);
    p.room.openings.push({id:'window',faceId:wall.id,type:'window',u,v,width:2,height:2});
    const [id]=addObject(p,'plan','curtain','curtain'),curtain=p.objects.find(o=>o.id===id);
    Object.assign(curtain,{width:2,height:2});
    const center=wall.center;
    const start=attachPlacement(geometry,'face',[wall.id],center);
    const inwardU=Math.sign(start.u-u),inwardV=Math.sign(start.v-v);
    Object.assign(p.plan[id],start,{u:u+inwardU*0.5,v:v+(inwardV<0?-2:0)});
    const regions=surfaceRegions({room:p.room,objects:sceneObjects(p,'plan'),geometry},wall);
    near(regions.reduce((s,r)=>s+r.area,0),wall.area,1e-7);
    near(regions.filter(r=>r.object?.id==='window').reduce((s,r)=>s+r.area,0),0,1e-7);
    near(regions.filter(r=>r.object?.id===id).reduce((s,r)=>s+r.area,0),3,1e-7);
    // A window entirely under the curtain has no incremental acoustic effect.
    const withWindow=predictRoom(p,'plan',table);
    p.room.openings=[];
    const covered=predictRoom(p,'plan',table);
    assert.deepEqual(withWindow.reverb,covered.reverb);
    assert.deepEqual(withWindow.modes,covered.modes);
    assert.deepEqual(withWindow.reflections,covered.reflections);
});

test('search respects Current-relative limits when the manual Plan and a linked member are already outside the search box',async()=>{
    const p=createProject(),[left,right]=p.objects.filter(o=>o.type==='speaker');
    p.objects.filter(o=>o.type!=='speaker').forEach(o=>o.mobility='fixed');
    p.plan[left.id].x=1.79;
    p.current[right.id].x+=0.3;
    p.current[right.id].z=0.68;
    const {candidates}=await optimizeRoom(p,tables(p),options);
    assert.ok(candidates.length);
    for(const c of candidates) for(const o of [left,right]) {
        const pos=c.placements[o.id]||p.plan[o.id];
        for(const k of ['x','y','z']) assert.ok(Math.abs(pos[k]-p.current[o.id][k])<=0.30001);
        assert.equal(pos.z,p.plan[o.id].z);
    }
    right.mobility='fixed';
    const fixed=await optimizeRoom(p,tables(p),options);
    assert.ok(fixed.candidates.every(c=>!c.placements[right.id]));
});

test('the placement plane evaluates the full footprint and yields for cancellation',async()=>{
    const p=createProject(),left=p.objects.find(o=>o.channel==='L');
    const [zone]=addObject(p,'plan','exclusion','exclusion'),g=resolveGeometry(p.room.solids);
    const point=vec(p.plan[left.id].x,0,p.plan[left.id].z);
    p.plan[zone]=attachPlacement(g,'face',['room/wall0'],point);
    const result=await placementMap(p,'plan',table,{...plane,kind:'placement',id:left.id,origin:vec(point.x,.5,point.z),width:3,height:1,columns:2,rows:2});
    assert.ok(Number.isFinite(result.values[0]));assert.ok(Number.isNaN(result.values[1]));
    p.plan[zone]=attachPlacement(g,'face',['room/floor'],vec(point.x,.5,0));
    const floor=await placementMap(p,'plan',table,{...plane,kind:'placement',id:left.id,origin:vec(point.x,.6,point.z),width:3,height:1,columns:2,rows:2});
    assert.ok(Number.isNaN(floor.values[0]));
    let stopped=false;setTimeout(()=>{stopped=true;},1);
    assert.equal(await placementMap(p,'plan',table,{...plane,kind:'placement',id:left.id,cancelled:()=>stopped}),null);
});

test('height and corner placement search match exhaustive feasible centimetres and all candidate corners',async()=>{
    for(const type of ['subwoofer','trap']) {
        const p=createProject(),[id]=addObject(p,'current',type,type==='trap'?'trihedral':type);
        p.objects.forEach(o=>o.mobility='fixed');
        const o=p.objects.find(o=>o.id===id),g=resolveGeometry(p.room.solids);
        let choices;
        if(type==='subwoofer') {
            // This full-width shallow enclosure fits at one horizontal cm-grid position.
            Object.assign(o,{width:3.999,depth:4.999,height:0.09,mobility:'limited',varyHeight:true,minHeight:1.9,maxHeight:2.3});
            Object.assign(p.plan[id],{x:2,y:2.5,z:2.1});Object.assign(p.current[id],p.plan[id]);
            choices=Array.from({length:41},(_,i)=>({...p.plan[id],z:(190+i)/100}));
        } else {
            Object.assign(o,{mobility:'free',width:0.6,depth:0.54,height:0.72});
            choices=attachmentTargets(g,'corner').map(t=>attachPlacement(g,'corner',t.faces,t.point));
        }
        const exhaustive=choices.map(placement=>{
            p.plan[id]=placement;
            return {placement,score:predictRoom(p,'plan',table,{dragging:true}).score};
        }).sort((a,b)=>b.score-a.score);
        assert.ok(exhaustive[0].score-exhaustive.at(-1).score>0.07);
        p.plan[id]=exhaustive.at(-1).placement;
        const {candidates}=await optimizeRoom(p,tables(p),options);
        const best=candidates[0]?.score??exhaustive.at(-1).score;
        near(best,exhaustive[0].score,type==='trap'?0.005:0.07);
    }
});

test('actions rank sequential gain per effort and flag negligible gains',()=>{
    const p=createProject(),speakers=p.objects.filter(o=>o.type==='speaker'),sofa=p.objects.find(o=>o.subtype==='sofa');
    const seat=p.objects.find(o=>o.type==='seat'),base=predictRoom(p,'plan',table).score;
    for(const o of speakers) p.plan[o.id].y+=0.2;
    const first=predictRoom(p,'plan',table);
    for(const o of speakers) p.plan[o.id].y-=0.2;
    for(const o of [sofa,seat]) p.plan[o.id].y+=0.1;
    const heavy=predictRoom(p,'plan',table).score;
    assert.ok(heavy>first.score && (heavy-base)/3<first.score-base);
    for(const o of speakers) p.plan[o.id].y+=0.2;
    const steps=rankActions(p,tables(p),options);
    assert.deepEqual(steps.map(s=>s.effort),['move','heavy']);
    near(steps[0].score,first.score,1e-6);
    const last=predictRoom(p,'plan',table);
    near(steps[1].score,last.score,1e-6);
    for(const [i,step] of steps.entries()) {
        assert.equal(step.optional,false);
        const pred=[first,last][i],effect=step.effect;
        const expected=effect.metric==='dipDb'?pred.bassDips[pred.frequencies.indexOf(effect.frequency)]:pred.physical[effect.metric];
        near(expected,effect.after,1e-6);
    }
    p.plan=structuredClone(p.current);
    for(const o of speakers) p.plan[o.id].y+=0.01;
    assert.equal(rankActions(p,tables(p),options)[0].optional,true);
});

test('placements cannot surround a column even with all corners in air',async()=>{
    const p=createProject(),sofa=p.objects.find(o=>o.subtype==='sofa'),seat=p.objects.find(o=>o.type==='seat');
    const {x,y}=p.plan[sofa.id];
    p.room.solids.push(boxSolid('column','solid',0.1,0.1,2.5,vec(x-1.075,y-0.05,0)));
    const t=solveModes(p.room.solids,options),pool=new Map([[modeKey(p,'plan',true),t]]);
    const placements=Object.fromEntries([sofa,seat].map(o=>[o.id,{...p.plan[o.id],x:p.plan[o.id].x-0.25}]));
    assert.deepEqual(rescoreCandidates(p,[{placements}],pool,options),[]);
    const map=await placementMap(p,'plan',t,{...plane,kind:'placement',id:sofa.id,origin:vec(x-.25,y,0),width:.25,height:.1,columns:2,rows:2});
    assert.ok(Number.isNaN(map.values[0]));assert.ok(Number.isFinite(map.values[1]));
});

test('a speaker and cabinet exchanging positions form one coordinated action',()=>{
    const p=createProject(),l=p.objects.find(o=>o.channel==='L'),[cab]=addObject(p,'current','furniture','cabinet');
    p.optimization.symmetry=false;
    const start=p.current[cab],speaker=p.current[l.id];
    Object.assign(p.plan[cab],{x:speaker.x,y:speaker.y});
    Object.assign(p.plan[l.id],{x:start.x,y:start.y});
    const pool=new Map(),score=layout=>{
        const trial={...p,plan:layout},key=modeKey(trial,'plan',true);
        if(!pool.has(key))pool.set(key,solveModes(acousticSolids(trial,'plan'),options));
        return predictRoom(trial,'plan',pool.get(key));
    };
    assert.ok(score(p.current).score>0);
    for(const id of [cab,l.id]) assert.equal(score({...p.current,[id]:p.plan[id]}).invalidReason,'sourceOutside');
    const endpoint=score(p.plan);
    const steps=rankActions(p,pool,options);
    assert.equal(steps.length,1);assert.deepEqual(new Set(steps[0].ids),new Set([cab,l.id]));
    near(steps[0].score,endpoint.score,1e-6);assert.equal(steps[0].effort,'heavy');
});

test('calibration does not mistake downsample aliases for a 50 Hz room mode',()=>{
    const fs=48000,previous={damping:1.3,absorption:[1,1,1,1,1,1]};
    const pred={modes:[{frequency:50,seconds:0.2}],reverb:Array.from({length:6},()=>({seconds:.3})),
        calibrationReference:{volume:50,area:85,previous}};
    for(const f of [700,800,1450]) {
        const ir=Float32Array.from({length:fs},(_,i)=>Math.sin(i*2*Math.PI*f/fs)*Math.exp(-i*Math.log(1000)/(.5*fs)));
        assert.equal(calibrateImpulse(ir,fs,pred).damping,previous.damping);
    }
});

test('seat map probes the occupied receivers of a fixed room including source aim and subwoofer time alignment',async()=>{
    const p=createProject(),[sub]=addObject(p,'current','subwoofer'),[other]=addObject(p,'current','seat');
    Object.assign(p.current[sub],{x:0.43,y:0.24});
    Object.assign(p.current[other],{x:2.73,y:2.15});
    const main=p.objects.find(o=>o.type==='seat'),a=p.current[main.id],b=p.current[other];
    const prediction=predictRoom(p,'current',table,{dragging:true,frequencies:BASS_FREQUENCIES});
    const levels=id=>prediction.responses.find(r=>r.seatId===id&&r.source==='combined').levels;
    const expected=Math.sqrt(levels(other).reduce((sum,v,i)=>sum+(v-levels(main.id)[i])**2,0)/BASS_FREQUENCIES.length);
    const map=await placementMap(p,'current',table,{...plane,origin:vec(a.x,a.y,a.z),u:vec(b.x-a.x,b.y-a.y,0),
        width:1,height:.1,columns:2,rows:2,kind:'seats'});
    near(map.values[0],0,1e-6);near(map.values[1],expected,.015);
});

test('a crossed-over subwoofer cannot dominate 1 kHz imaging or generate treatment rays',()=>{
    const p=createProject(),base=predictRoom(p,'current',table);
    const [id]=addObject(p,'current','subwoofer'),seat=p.current[p.objects.find(o=>o.type==='seat').id];
    Object.assign(p.current[id],{x:seat.x+.06,y:seat.y,z:seat.z-.225});
    const withSub=predictRoom(p,'current',table);
    near(withSub.physical.reflectionDb,base.physical.reflectionDb,.001);
    near(withSub.metrics.reflections,base.metrics.reflections,.001);
    assert.equal(withSub.physical.strongestFace,base.physical.strongestFace);
    assert.ok(withSub.reflections.every(r=>r.source!=='Sub'));
    const i=withSub.frequencies.findIndex(f=>f>=1000),f=withSub.frequencies[i];
    const levels=r=>r.responses.find(track=>track.source==='L').levels[i];
    near(levels(withSub)-levels(base),-20*Math.log10(1+(p.system.crossover/f)**4),.00001);
});

test('calibrated material coefficients saturate consistently for rays and reverb while modal damping stays separate',()=>{
    const p=createProject();p.room.materials['room/floor']='carpet';
    const base=predictRoom(p,'current',table);
    p.calibration={absorption:[5,5,5,5,5,5],damping:1};
    const calibrated=predictRoom(p,'current',table);
    const floor=r=>r.reflections.find(ray=>ray.faceId==='room/floor').power[3];
    assert.ok(floor(base)>0);assert.equal(floor(calibrated),0);
    const {volume,area,absorbers}=calibrated.calibrationReference,i=3;
    const effective=absorbers[i].reduce((sum,[alpha,surface])=>sum+surface*Math.min(1,alpha*5),0);
    near(calibrated.reverb[i].seconds,eyring(volume,area,effective,AIR_LOSS[i]),1e-8);
    assert.deepEqual(calibrated.modes,base.modes);
});

test('Plan-only additions keep the search identity and exact reevaluation rejects obstructed saved candidates',()=>{
    const p=createProject(),l=p.objects.find(o=>o.channel==='L'),ids=p.objects.map(o=>o.id);
    p.optimization.symmetry=false;
    const original=optimizationKey(p,ids),placements={[l.id]:{...p.plan[l.id],x:p.plan[l.id].x+.18}};
    const [rug]=addObject(p,'plan','rug');
    assert.equal(optimizationKey(p,ids),original);
    const pool=tables(p),[res]=rescoreCandidates(p,[{placements}],pool,options);
    assert.ok(res);near(res.score,predictRoom({...p,plan:{...p.plan,...placements}},'plan',table).score,1e-6);
    p.objects.find(o=>o.id===rug).width+=.4;
    assert.equal(optimizationKey(p,ids),original);
    const [column]=addObject(p,'plan','furniture','cabinet'),furniture=p.objects.find(o=>o.id===column);
    Object.assign(furniture,{width:.1,depth:.1,height:1.5});
    Object.assign(p.plan[column],{x:placements[l.id].x+.1,y:placements[l.id].y});
    assert.deepEqual(rescoreCandidates(p,[{placements}],pool,options),[]);
    l.width+=.05;assert.notEqual(optimizationKey(p,ids),original);
});
