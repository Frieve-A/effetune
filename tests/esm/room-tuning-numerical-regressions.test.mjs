import assert from 'node:assert/strict';
import test from 'node:test';
import { createProject,addObject,moveObjects,setActive,setObjectPlacement } from '../../features/room-tuning/model.js';
import { vec,add,sub,dot,resolveGeometry,scale } from '../../features/room-tuning/geometry.js';
import { boxSolid,makeRoom } from '../../features/room-tuning/templates.js';
import { solveModes,makeGrid,modeSample,SOUND_SPEED } from '../../features/room-tuning/modal.js';
import { modeKey,sceneObjects,acousticSolids,surfaceRegions,eyring,AIR_LOSS } from '../../features/room-tuning/acoustics.js';
import { attachmentTargets,attachPlacement,supportFrame } from '../../features/room-tuning/placement.js';
import { calibrateImpulse } from '../../features/room-tuning/calibration.js';
import { predictRoom,BASS_FREQUENCIES } from '../../features/room-tuning/prediction.js';
import { placementMap,optimizeRoom,rankActions,rescoreCandidates,treatmentSearch } from '../../features/room-tuning/search.js';
import { optimizationKey } from '../../features/room-tuning/engine.js';
import { optimizerTable } from '../../features/room-tuning/optimizer-table.js';
import { installWorker } from '../../features/room-tuning/calculation-worker.js';
import { displayDelta,displayText } from '../../features/room-tuning/display-values.js';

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

test('The placement map and optimizer use the active Plan position when Current is off',async()=>{
    const project=createProject({type:'dedicated',width:6,depth:5});
    const [id]=addObject(project,'current','subwoofer','subwoofer');
    setObjectPlacement(project,'current',id,{...project.current[id],x:1,y:3.2});
    setActive(project,'current',id,false);
    setObjectPlacement(project,'plan',id,{...project.plan[id],x:3});
    setActive(project,'plan',id,true);
    for(const object of project.objects) object.mobility=object.id===id?'limited':'fixed';
    const modes=solveModes(project.room.solids,options);
    const installed=new Map([[modeKey(project,'plan',true),modes]]);
    const mapOptions={...options,kind:'placement',id,origin:vec(2.7,2.9,project.plan[id].z),
        u:vec(1),v:vec(0,1),width:.65,height:.3,columns:3,rows:2};
    const map=await placementMap(project,'plan',modes,mapOptions);
    const outside=(map,index)=>Boolean(map.outside[index>>3] & (1<<(index&7)));
    assert.equal(map.movementOrigin.x,3);
    assert.ok(Number.isFinite(map.values[0]) && !outside(map,0));
    assert.ok(Number.isFinite(map.values[2]) && outside(map,2));
    assert.ok(map.best.x>=2.7 && map.best.x<=3.3);
    const result=await optimizeRoom(project,installed,options);
    assert.ok(result.candidates.length);
    for(const candidate of result.candidates){
        const placement=candidate.placements[id],start=project.plan[id];
        assert.ok(Math.abs(placement.x-start.x)<=.30001 && Math.abs(placement.y-start.y)<=.30001);
    }
    setActive(project,'current',id,true);
    const reactivated=await placementMap(project,'plan',modes,mapOptions);
    assert.equal(reactivated.movementOrigin.x,1);
    assert.ok(Number.isFinite(reactivated.values[0]) && outside(reactivated,0));
});

test('Speaker maps score mirrored placements and exclude out-of-range cells from the best position',async()=>{
    const project=createProject(),left=project.objects.find(o=>o.channel==='L'),right=project.objects.find(o=>o.channel==='R');
    const start=project.current[left.id];
    const options={origin:start,u:vec(-1),v:vec(0,-1),width:.4,height:.44,columns:3,rows:3,
        kind:'placement',id:left.id,mobile:true};
    const map=await placementMap(project,'current',table,options);
    const outside=index=>Boolean(map.outside[index>>3] & (1<<(index&7)));
    assert.equal(map.symmetric,true);
    assert.ok(Number.isFinite(map.values[6]) && outside(6));
    assert.ok(Number.isFinite(map.values[3]) && !outside(3));
    assert.ok(map.values[6]>map.values[3]);
    near(map.best.x,start.x,1e-6);
    near(map.best.y,start.y-.22,1e-6);

    const predictionOptions={dragging:true,frequencies:BASS_FREQUENCIES};
    const score=p=>predictRoom(p,'plan',table,predictionOptions).score;
    const mirrored=structuredClone(project);
    moveObjects(mirrored,'plan',[left.id],vec(-.2));
    moveObjects(mirrored,'plan',[right.id],vec(.2));
    near(mirrored.plan[right.id].x,project.plan[right.id].x+.2,1e-6);
    near(map.values[1],score(mirrored)-score(project),1e-6);
    project.optimization.symmetry=false;
    const independent=await placementMap(project,'current',table,options);
    assert.equal(independent.symmetric,false);
    const moved=structuredClone(project);
    moveObjects(moved,'plan',[left.id],vec(-.2));
    near(moved.plan[right.id].x,project.plan[right.id].x,1e-6);
    near(independent.values[1],score(moved)-score(project),1e-6);

    const grid={...options,columns:undefined,rows:undefined};
    const fine=await placementMap(project,'current',table,{...grid,fine:true});
    const standard=await placementMap(project,'current',table,grid);
    assert.ok(fine.columns>standard.columns && fine.rows>standard.rows);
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

test('thin solid layers retain the lowest resonance of an L-shaped room',()=>{
    const solids=[boxSolid('room','air',2,3,2),boxSolid('wing','air',1,1.5,2,vec(2,0,0)),
        boxSolid('lower','solid',.1,.1,.01,vec(.5,.5,.7)),boxSolid('upper','solid',.1,.1,.01,vec(.5,.5,.72))];
    const modes=solveModes(solids,{step:.16,cutoff:135});
    // Independent sparse eigensolve of the same finite-volume matrix (SciPy eigsh).
    near(modes.frequencies[1],48.52681,.01);
});

test('a narrow gap behind a shelf stays connected to the air above and below it',()=>{
    const shelf=boxSolid('shelf','solid',1,.5,.05,vec(.5,.03,.7));
    shelf.rotation.z=.1;
    const solids=[boxSolid('room','air',2,2,2),shelf];
    const grid=makeGrid(solids,resolveGeometry(solids),.2);
    assert.equal(grid.components,1);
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
        assert.equal(calibrateImpulse(ir,fs,unsupported),null);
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

test('Optimizer proposals move the sofa with its active seat and leave an inactive seat alone',async()=>{
    const project=createProject({type:'dedicated'});
    const sofa=project.objects.find(object=>object.subtype==='sofa');
    const main=project.objects.find(object=>object.type==='seat');
    const [inactive]=addObject(project,'current','seat','seat');
    setActive(project,'current',inactive,false);
    for(const object of project.objects) object.mobility=object.type==='speaker'?'fixed':'limited';
    const {candidates}=await optimizeRoom(project,tables(project),options);
    assert.ok(candidates.some(candidate=>candidate.placements[sofa.id] && candidate.placements[main.id]));
    assert.ok(candidates.every(candidate=>!Object.hasOwn(candidate.placements,inactive)));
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

test('An edge trap fits on its mounting fragment after placement, dragging, and search',async()=>{
    const project=createProject(),geometry=resolveGeometry(project.room.solids);
    const [id]=addObject(project,'current','trap','triangular');
    const trap=project.objects.find(o=>o.id===id);
    Object.assign(trap,{height:1.95,width:.6,depth:.45,mobility:'free'});
    for(const object of project.objects) if(object!==trap) object.mobility='fixed';
    const target=attachmentTargets(geometry,'edge').find(t=>t.faces.every(id=>id.includes('wall')));
    const frame=supportFrame(geometry,'edge',target.faces);
    const {min,max}=frame.ranges[0];
    const end=add(frame.origin,scale(frame.v,max));
    const mounted=attachPlacement(geometry,'edge',target.faces,end,{},trap.height);
    near(mounted.u,max-trap.height,1e-6);
    assert.equal(attachPlacement(geometry,'edge',target.faces,end,{},max-min+.01),null);
    setObjectPlacement(project,'current',id,{...mounted,u:max});
    near(project.current[id].u,mounted.u,1e-6);
    moveObjects(project,'current',[id],scale(frame.v,-.2));
    near(project.current[id].u,mounted.u-.2,1e-6);
    moveObjects(project,'current',[id],scale(frame.v,2));
    near(project.current[id].u,mounted.u,1e-6);
    setObjectPlacement(project,'current',id,{...mounted,u:min+.1});
    const map=await placementMap(project,'current',table,{...plane,kind:'placement',id});
    const starts=map.strip.map(({point})=>dot(sub(point,frame.origin),frame.v));
    assert.equal(starts.length,21);
    for(const [index,u] of starts.entries())near(u,min+(max-trap.height-min)*index/20,1e-6);
    for(const {point,faces} of map.markers){
        const span=supportFrame(geometry,'edge',faces);
        const u=dot(sub(point,span.origin),span.v);
        assert.ok(span.ranges.some(range=>u>=range.min-1e-6 && u+trap.height<=range.max+1e-6));
    }
    const result=await optimizeRoom(project,tables(project),options);
    const proposals=result.candidates.map(c=>c.placements[id]).filter(Boolean);
    assert.ok(proposals.length);
    const fits=(placement,height)=>{
        const span=supportFrame(geometry,'edge',placement.faces);
        return span.ranges.some(range=>placement.u>=range.min-1e-6 && placement.u+height<=range.max+1e-6);
    };
    assert.ok(proposals.every(placement=>fits(placement,trap.height)));
    const empty=createProject(),treatment=await treatmentSearch(empty,tables(empty),options);
    const edgeTraps=treatment.treatments.filter(item=>item.placement.kind==='edge');
    assert.ok(edgeTraps.length && edgeTraps.every(({object,placement})=>fits(placement,object.height)));
});

test('actions rank sequential gain per effort and flag negligible gains',()=>{
    const p=createProject(),speakers=p.objects.filter(o=>o.type==='speaker'),sofa=p.objects.find(o=>o.subtype==='sofa');
    const seat=p.objects.find(o=>o.type==='seat'),current=predictRoom(p,'current',table),base=current.score;
    // The default layout was reflected across the room; inward movements now decrease Y.
    for(const o of speakers) p.plan[o.id].y-=0.2;
    const first=predictRoom(p,'plan',table);
    for(const o of speakers) p.plan[o.id].y+=0.2;
    for(const o of [sofa,seat]) p.plan[o.id].y-=0.1;
    const heavy=predictRoom(p,'plan',table).score;
    assert.ok(heavy>first.score && (heavy-base)/3<first.score-base);
    for(const o of speakers) p.plan[o.id].y-=0.2;
    const steps=rankActions(p,tables(p),options);
    assert.deepEqual(steps.map(s=>s.effort),['move','heavy']);
    near(steps[0].score,first.score,1e-6);
    const last=predictRoom(p,'plan',table);
    near(steps[1].score,last.score,1e-6);
    assert.ok(steps.some(step=>step.effect.metric==='dipDb'));
    assert.equal(steps[0].worse,undefined);
    assert.equal(steps[1].worse,'reflectionDb');
    assert.ok(steps[1].physical.reflectionDb>steps[1].beforePhysical.reflectionDb);
    for(const [i,step] of steps.entries()) {
        assert.equal(step.optional,false);
        const pred=[first,last][i],previous=[current,first][i],effect=step.effect;
        near(previous.physical[effect.metric],effect.before,1e-6);
        near(pred.physical[effect.metric],effect.after,1e-6);
    }
    p.plan=structuredClone(p.current);
    for(const o of speakers) p.plan[o.id].y-=0.01;
    assert.equal(rankActions(p,tables(p),options)[0].optional,true);
});

test('a wider sweet spot with a lower capped score appears only as a loss',()=>{
    const p=createProject(),seat=p.current[p.objects.find(o=>o.type==='seat').id];
    for(const speaker of p.objects.filter(o=>o.type==='speaker')){
        const side=speaker.channel==='L'?-1:1;
        for(const [layout,radius,angle] of [['current',3,60],['plan',1,35]]){
            const half=angle*Math.PI/360;
            Object.assign(p[layout][speaker.id],{x:seat.x+side*radius*Math.sin(half),
                y:seat.y+radius*Math.cos(half),z:seat.z-speaker.height/2});
        }
    }
    const [step]=rankActions(p,tables(p),options);
    assert.ok(step.gain>0 && step.physical.sweetSpotCm>step.beforePhysical.sweetSpotCm);
    assert.equal(step.worse,'sweetSpot');
    assert.notEqual(step.effect?.metric,'sweetSpotCm');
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
    const original=optimizationKey(p,ids),placements={[l.id]:{...p.plan[l.id]}};
    p.plan[l.id].x+=.18;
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

test('rescored candidates list only the moves still needed from the current Plan',()=>{
    const p=createProject(),l=p.objects.find(o=>o.channel==='L'),r=p.objects.find(o=>o.channel==='R');
    p.optimization.symmetry=false;
    const placements=Object.freeze({[l.id]:{...p.plan[l.id]},[r.id]:{...p.plan[r.id]}});
    const pool=tables(p);
    p.plan[l.id].x+=.18;
    const [leftMove]=rescoreCandidates(p,[{placements}],pool,options);
    assert.deepEqual(leftMove?.placements,{[l.id]:placements[l.id]});

    p.plan[l.id]={...placements[l.id]};
    assert.deepEqual(rescoreCandidates(p,[{placements}],pool,options),[]);
    p.plan[r.id].x+=.18;
    const [rightMove]=rescoreCandidates(p,[{placements}],pool,options);
    assert.deepEqual(rightMove?.placements,{[r.id]:placements[r.id]});
});

test('Suggestions trim insignificant position and angle changes without modifying manual Plan edits',()=>{
    const project=createProject({type:'dedicated'}),speakers=project.objects.filter(o=>o.type==='speaker');
    const [left]=speakers;
    project.plan[left.id].x+=.004;
    const manualPosition=project.plan[left.id].x;
    const candidate=distance=>({placements:Object.fromEntries(speakers.map((speaker,index)=>{
        const original=project.plan[speaker.id],sign=index?-1:1;
        return [speaker.id,{...original,x:original.x+.004*sign,y:original.y-distance,yaw:original.yaw+sign}];
    }))});
    assert.deepEqual(rescoreCandidates(project,[candidate(.005)],tables(project),options),[]);
    const [kept]=rescoreCandidates(project,[candidate(.2)],tables(project),options);
    assert.ok(kept);
    for(const {id} of speakers){
        assert.equal(kept.placements[id].x,project.plan[id].x);
        assert.equal(kept.placements[id].yaw,project.plan[id].yaw);
        near(kept.placements[id].y,project.plan[id].y-.2,1e-6);
    }
    assert.notEqual(manualPosition,project.current[left.id].x);
    assert.equal(project.plan[left.id].x,manualPosition);
});

test('placement maps enforce the same stereo geometry for seat-only and independent speaker moves',async()=>{
    const p=createProject(),seat=p.objects.find(o=>o.type==='seat');
    const left=p.objects.find(o=>o.channel==='L'),right=p.objects.find(o=>o.channel==='R');
    const s=p.plan[seat.id],l=p.plan[left.id],r=p.plan[right.id];
    const sample=async(id,placement,direction,width)=>{
        const result=await placementMap(p,'plan',table,{kind:'placement',id,origin:placement,u:direction,v:vec(0,0,1),
            width,height:0.01,columns:2,rows:2,mobile:true});
        return result.values;
    };
    const crossedSeat=await sample(seat.id,s,vec(1),r.x-s.x+.05);
    assert.ok(Number.isFinite(crossedSeat[0]));assert.ok(Number.isFinite(crossedSeat[1]),'An offset seat can face both speakers on the same side of the room');
    const narrowedSeat=await sample(seat.id,s,vec(0,-1),1.05);
    assert.ok(Number.isFinite(narrowedSeat[0]));assert.ok(Number.isNaN(narrowedSeat[1]));
    p.optimization.symmetry=false;
    const crossedLeft=await sample(left.id,l,vec(1),s.x-l.x+.05);
    assert.ok(Number.isFinite(crossedLeft[0]));assert.ok(Number.isNaN(crossedLeft[1]));
    l.x=s.x-.55;r.x=s.x+.55;
    const initiallyNarrow=await sample(left.id,{...l,x:l.x-.1},vec(1),.2);
    assert.ok(Number.isFinite(initiallyNarrow[0]));assert.ok(Number.isNaN(initiallyNarrow[1]));
});

test('display deltas follow the displayed endpoints',()=>{
    assert.equal(displayText('score',62.4),'62');
    assert.equal(displayText('score',64.6),'65');
    assert.equal(displayDelta('score',62.4,64.6),3);
    assert.equal(displayDelta('dipDb',-5.83,-5.77),0);
});
