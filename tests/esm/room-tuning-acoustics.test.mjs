import assert from 'node:assert/strict';
import test from 'node:test';
import { Worker } from 'node:worker_threads';
import { checkRoomWasm } from '../../scripts/build-room-wasm.mjs';
import { makeRoom,boxSolid,appendSolid } from '../../features/room-tuning/templates.js';
import { createProject,addObject } from '../../features/room-tuning/model.js';
import { vec,resolveGeometry,containsAir,add,distance,dot,sub,scale,surfaceFrame } from '../../features/room-tuning/geometry.js';
import { solveModes,modeSample,residualField,interpolation,SOUND_SPEED } from '../../features/room-tuning/modal.js';
import { decay,eyring,reflectedPaths,modeKey,acousticSolids,sceneObjects } from '../../features/room-tuning/acoustics.js';
import { predictRoom,robustChange,modalGreen } from '../../features/room-tuning/prediction.js';
import { calibrateImpulse,estimateDecay } from '../../features/room-tuning/calibration.js';
import { optimizeRoom,rankActions,placementMap } from '../../features/room-tuning/search.js';
import { RoomEngine,optimizationKey } from '../../features/room-tuning/engine.js';
import { optimizerTable } from '../../features/room-tuning/optimizer-table.js';

const near=(actual,expected,tolerance=1e-6)=>assert.ok(Math.abs(actual-expected)<=tolerance,
    `${actual} should be within ${tolerance} of ${expected}`);
const quick={cutoff:145,cycles:3};
const box=makeRoom(),table=solveModes(box.solids);

test('templates share the same clipped 3D air surfaces, area and volume',()=>{
    const expected={flat:50,shed:60,gable:60,hip:50+20*(1/2-4/(6*5)),attic:65,stage:50-2.8*1.5*0.25,beam:50-4*0.26*0.3};
    for(const [roof,volume] of Object.entries(expected)) {
        const g=resolveGeometry(makeRoom({roof}).solids);
        near(g.volume,volume);
        for(const f of g.faces) near(dot(f.normal,f.normal),1);
    }
    const base=boxSolid('a','air',4,5,2.5),same=boxSolid('b','air',2,5,2.5,vec(2,0,0));
    const union=resolveGeometry([base,same]);
    near(union.volume,50);near(union.area,85);
    assert.ok(union.faces.every(f=>f.solidId==='a'));
    const cut=resolveGeometry([base,{...same,role:'solid'}]);
    near(cut.volume,25);near(cut.area,2*(2*5+2*2.5+5*2.5));
    const g=resolveGeometry([base]);
    assert.equal(g.edges.filter(e=>e.concave).length,12);
    assert.equal(g.corners.length,8);
});

test('WASM block solve reproduces rectangular Neumann eigenvalues, including degenerate pairs and vertical modes',()=>{
    checkRoomWasm();
    const expected=[];
    for(let x=0;x<6;x++)for(let y=0;y<7;y++)for(let z=0;z<5;z++)
        expected.push(SOUND_SPEED/2*Math.hypot(x/4,y/5,z/2.5));
    expected.sort((a,b)=>a-b);
    expected.slice(0,24).forEach((f,i)=>near(table.frequencies[i],f,Math.max(0.2,f*0.015)));
    const a=modeSample(table,vec(0.4,0.4,1.25)),b=modeSample(table,vec(0.4,4.6,1.25));
    near(a[0],1/Math.sqrt(50),1e-4);
    near(a[1]+b[1],0,0.005);
    const rotated=makeRoom();rotated.solids[0].rotation=vec(12,15,22);
    const t=solveModes(rotated.solids,quick);
    expected.slice(1,9).forEach((f,i)=>near(t.frequencies[i+1],f,0.05*f));
    assert.ok(t.grid.mass.some(v=>v===0));
});

test('the triangular prism and its tipped orientation converge to the same first Neumann modes',()=>{
    const solid=boxSolid('prism','air',4,4,2);
    solid.vertices.splice(2,1);
    const expected=[];
    for(let x=0;x<=4;x++)for(let y=0;y<=x;y++)for(let z=0;z<3;z++)
        expected.push(SOUND_SPEED/2*Math.hypot(x/4,y/4,z/2));
    expected.sort((a,b)=>a-b);
    for(const tilt of [0,90]) {
        solid.rotation=vec(tilt,0,0);
        const t=solveModes([solid],{cutoff:150,step:0.18});
        expected.slice(1,8).forEach((f,i)=>near(t.frequencies[i+1],f,f*0.045));
    }
});

test('static high-mode remainder and modal residue obey source/receiver reciprocity',()=>{
    const room=makeRoom({roof:'gable'});appendSolid(room,'beam');
    const t=solveModes(room.solids,quick),a=vec(0.8,1,0.9),b=vec(2.3,3,1.2);
    const residual=(s,r)=>{
        const field=residualField(t,s),w=interpolation(t.grid,r);
        return w.indices.reduce((sum,i,j)=>sum+field[i]*w.weights[j],0);
    };
    near(residual(a,b),residual(b,a),5e-4);
    assert.ok(Math.abs(residual(a,b))>1e-5);
    const nearSource=residual(a,add(a,vec(0.04)));
    assert.ok(nearSource>residual(a,b));
});

test('corrected complex pressure matches an independent damped image lattice in a rectangular room',()=>{
    const source=vec(0.75,1.25,0.95),receiver=vec(2.5,3.15,1.15);
    const a=modeSample(table,source),b=modeSample(table,receiver),m=a.length;
    const field=residualField(table,receiver),w=interpolation(table.grid,source);
    const residual=w.indices.reduce((s,id,j)=>s+w.weights[j]*field[id],0);
    const image=(i,length,p)=>i*length+(i%2?length-p:p);
    const radii=[];
    for(let x=-32;x<=32;x++) for(let y=-32;y<=32;y++) for(let z=-32;z<=32;z++)
        radii.push(distance(receiver,vec(image(x,4,source.x),image(y,5,source.y),image(z,2.5,source.z))));
    for(const f of [25,45,60,75,95]) {
        const k=2*Math.PI*f/SOUND_SPEED,loss=2*k*18/SOUND_SPEED;
        const coeffs=new Float32Array(2*m),h=Math.hypot(k*k,loss);
        const wave=Math.sqrt((h+k*k)/2),attenuation=Math.sqrt((h-k*k)/2);
        let real=0,imag=0;
        for(const d of radii) {
            const gain=Math.exp(-attenuation*d)/(4*Math.PI*d);
            real+=gain*Math.cos(wave*d);imag-=gain*Math.sin(wave*d);
        }
        table.frequencies.forEach((fm,i)=>{
            const u=(2*Math.PI*fm/SOUND_SPEED)**2-k*k;
            coeffs[i]=b[i]*u/(u*u+loss*loss);coeffs[i+m]=-b[i]*loss/(u*u+loss*loss);
        });
        const [r,i]=modalGreen({moving:a,residual},coeffs);
        assert.ok(Math.hypot(r-real,i-imag)<0.09*Math.hypot(real,imag),String(f));
    }
});

test('thin aligned solid dividers retain both boundary planes and block air exchange',()=>{
    const divider=boxSolid('divider','solid',0.02,5,2.5,vec(2,0,0));
    const t=solveModes([...box.solids,divider],quick);
    assert.ok(t.grid.axes[0].lines.some(v=>Math.abs(v-2.02)<1e-6));
    assert.ok(t.frequencies[1]<1);
});

test('coherent summation preserves asymmetric stereo phase and aligns only the subs to the primary seat',async()=>{
    const p=createProject(),[left,right]=p.objects.filter(o=>o.type==='speaker'),f=20*2**(28/12);
    p.optimization.symmetry=false;p.system.crossover=40;
    Object.assign(p.plan[left.id],{x:.75,y:.45});Object.assign(p.plan[right.id],{x:2.95,y:1.45});
    const options={dragging:true,frequencies:[f]};
    const level=(r,source)=>r.responses.find(track=>track.source===source).levels[0];
    const main=predictRoom(p,'plan',table,options),ratio=(f/40)**4,highpass=ratio/(1+ratio);
    const [first]=addObject(p,'plan','subwoofer');Object.assign(p.plan[first],{x:.6,y:.55});
    const mixed=predictRoom(p,'plan',table,options);
    const bound=20*Math.log10(highpass*10**(level(main,'combined')/20)+10**(level(mixed,'Sub')/20));
    assert.ok(level(mixed,'combined')<=bound+.0001,'combined pressure must obey the triangle inequality');
    assert.ok(f<main.transitionHz/Math.SQRT2);
    const [second]=addObject(p,'plan','subwoofer');Object.assign(p.plan[second],{x:3.3,y:3.85});
    const placements={...p.plan},k=2*Math.PI*f/SOUND_SPEED;
    const objects=sceneObjects(p,'plan'),seat=objects.find(o=>o.type==='seat');
    const geometry=resolveGeometry(p.room.solids),rates=decay({objects,geometry,room:p.room},table).rates;
    const receiver=modeSample(table,seat.center),field=residualField(table,seat.center);
    const reference=new Map();
    for(const o of objects.filter(o=>o.type==='speaker'||o.type==='subwoofer')) {
        const phi=modeSample(table,o.center),w=interpolation(table.grid,o.center);
        let real=w.indices.reduce((s,n,j)=>s+field[n]*w.weights[j],0),imag=0;
        table.frequencies.forEach((hz,i)=>{
            const a=(2*Math.PI*hz/SOUND_SPEED)**2-k*k,b=2*k*rates[i]/SOUND_SPEED;
            const residue=phi[i]*receiver[i]/(a*a+b*b);real+=a*residue;imag-=b*residue;
        });
        const isSub=o.type==='subwoofer',gain=4*Math.PI/Math.sqrt(1+((isSub?22:55)/f)**4);
        reference.set(o.id,{real:real*gain,imag:imag*gain,d:distance(o.center,seat.center),isSub});
    }
    for(const ids of [[left.id,right.id],[left.id,first],[left.id,right.id,first],[left.id,right.id,first,second],[first,second]]) {
        for(const id of reference.keys()){if(ids.includes(id))p.plan[id]=placements[id];else delete p.plan[id];}
        const terms=ids.map(id=>reference.get(id)),mains=terms.filter(o=>!o.isSub);
        const anchors=mains.length?mains:terms,arrival=anchors.reduce((sum,o)=>sum+o.d,0)/anchors.length;
        let real=0,imag=0;
        for(const o of terms) {
            const phase=o.isSub?k*(o.d-arrival):0,gain=o.isSub?1/(1+ratio):terms.length===mains.length?1:highpass;
            real+=gain*(Math.cos(phase)*o.real-Math.sin(phase)*o.imag);
            imag+=gain*(Math.sin(phase)*o.real+Math.cos(phase)*o.imag);
        }
        near(level(predictRoom(p,'plan',table,options),'combined'),20*Math.log10(Math.hypot(real,imag)),.001);
    }
    Object.assign(p.plan,placements);
    const baseline=predictRoom(p,'plan',table,{dragging:true}),pos=p.plan[left.id];
    const map=await placementMap(p,'plan',table,{kind:'placement',id:left.id,origin:vec(pos.x,pos.y,pos.z),
        u:vec(1),v:vec(0,1),width:.1,height:.1,columns:2,rows:2});
    p.plan[left.id]={...pos,x:pos.x+.1};
    near(map.values[1],predictRoom(p,'plan',table,{dragging:true}).score-baseline.score,1e-5);
});

test('displacing furniture produces the same volume as a solid and defines independent layout keys',()=>{
    const p=createProject();
    const original=modeKey(p,'current'),sofa=p.objects.find(o=>o.subtype==='sofa');
    p.current[sofa.id].x+=0.2;p.room.materials['room/wall0']='carpet';
    assert.equal(modeKey(p,'current'),original);
    const [id]=addObject(p,'current','furniture','bookshelf');
    const object=p.objects.find(o=>o.id===id);
    near(resolveGeometry(acousticSolids(p,'current')).volume,50-object.width*object.height*object.depth);
    assert.notEqual(modeKey(p,'current'),original);
    p.plan[id].y+=0.4;assert.notEqual(modeKey(p,'current'),modeKey(p,'plan'));
});

test('image geometry, occlusion and Eyring time agree with independent constructions',()=>{
    const p=createProject(),objects=sceneObjects(p,'current'),g=resolveGeometry(p.room.solids);
    const s=objects.find(o=>o.channel==='L'),seat=objects.find(o=>o.type==='seat');
    const scene={room:p.room,geometry:g,objects};
    const paths=reflectedPaths(scene,s,seat);
    const reflection=paths.paths.find(r=>r.order===1&&r.faceId==='room/floor');
    const image={...s.center,z:-s.center.z},d=distance(image,seat.center);
    near(reflection.point.z,0);
    near(reflection.delayMs,1000*(d-distance(s.center,seat.center))/SOUND_SPEED);
    assert.ok(paths.paths.some(r=>r.order===2));
    const f=g.faces.find(f=>f.id===reflection.faceId),fr=surfaceFrame(f),delta=sub(reflection.point,fr.origin);
    p.room.openings.push({faceId:f.id,type:'open',u:dot(delta,fr.u),v:dot(delta,fr.v),width:1,height:1});
    const treated=reflectedPaths(scene,s,seat,1).paths.find(r=>r.faceId===f.id);
    assert.ok(treated.levelDb<reflection.levelDb-10);
    const barrier=boxSolid('barrier','solid',4,0.12,2.5,vec(0,1.8,0));
    const blocked=reflectedPaths({...scene,geometry:resolveGeometry([...p.room.solids,barrier])},s,seat);
    assert.equal(blocked.directPower[2],0);
    assert.equal(blocked.paths.length,0);
    near(eyring(50,85,17),0.161*50/(-85*Math.log(0.8)));
});

test('paired deterministic variations bound the nominal response, and geometric symmetry ignores the shape of the room',()=>{
    const p=createProject({connected:true}),t=solveModes(p.room.solids,quick);
    const result=predictRoom(p,'current',t);
    near(result.metrics.symmetry,100);assert.equal(result.metrics.seats,null);
    assert.equal(result.physical.distanceCm,0);assert.ok(result.physical.dipDb<0);
    assert.equal(result.responses.length,3);
    for(const r of result.responses) r.levels.forEach((v,i)=>assert.ok(v>=r.low[i]&&v<=r.high[i]));
    assert.deepEqual(result.variantScores,predictRoom(p,'current',t).variantScores);
    assert.equal(robustChange(2,[2,1.01,1.2]),true);assert.equal(robustChange(2,[2,-1]),false);
});

test('the same metric endpoints rank a treated stereo layout above a living room and an asymmetric bare room',()=>{
    const p=createProject(),[l,r]=p.objects.filter(o=>o.type==='speaker');
    const typical=predictRoom(p,'current',table).score;
    const bare=structuredClone(p);
    bare.plan[l.id].x=0.2;bare.plan[l.id].y=0.2;
    bare.plan[r.id].x=0.55;bare.plan[r.id].y=2.6;
    bare.room.construction='masonry';bare.room.clutter='low';
    for(const face of resolveGeometry(bare.room.solids).faces) bare.room.materials[face.id]='concrete';
    const poor=predictRoom(bare,'plan',table);
    const treated=structuredClone(p);
    treated.plan[l.id].y=0.7;treated.plan[r.id].y=0.7;
    treated.room.materials={'room/floor':'carpet','room/wall0':'curtain'};
    treated.room.clutter='high';
    const good=predictRoom(treated,'plan',table);
    assert.ok(good.score>typical && typical>poor.score);
    assert.ok(good.metrics.reflections>poor.metrics.reflections);
    assert.equal(good.metrics.symmetry,100);
});

test('the IR estimator recovers broadband absorption and keeps modal damping when no resonance is identifiable',()=>{
    const fs=16000,time=0.46;
    let seed=8127;
    const impulse=Float32Array.from({length:fs*2},(_,i)=>{
        seed=(Math.imul(seed,1664525)+1013904223)>>>0;
        return (seed/2**31-1)*Math.exp(-Math.log(1000)*i/(fs*time));
    });
    near(estimateDecay(impulse,fs,1000),time,0.035);
    const prediction={reverb:Array.from({length:6},()=>({seconds:2*time})),modes:[{frequency:100,seconds:2*time}]};
    const result=calibrateImpulse(impulse,fs,prediction);
    result.absorption.forEach(r=>near(r,2,0.4));assert.equal(result.damping,1);
    assert.equal(calibrateImpulse(null,fs,prediction),null);
    assert.equal(estimateDecay(new Float32Array(4000),fs,1000),null);
});

test('deterministic search respects fixed units and current-relative move limits; maps and actions use the same physical prediction',async()=>{
    const p=createProject();
    const [left,right]=p.objects.filter(o=>o.type==='speaker'),fixed=p.objects.filter(o=>o.type!=='speaker');
    fixed.forEach(o=>o.mobility='fixed');
    const tables=new Map([[modeKey(p,'plan'),table]]);
    const a=await optimizeRoom(p,tables),b=await optimizeRoom(p,tables);
    assert.deepEqual(a.candidates,b.candidates);assert.ok(a.candidates.length);
    for(const candidate of a.candidates) {
        assert.ok(candidate.gain>0);
        for(const o of fixed) assert.equal(candidate.placements[o.id],undefined);
        for(const o of [left,right]) {
            const pos=candidate.placements[o.id];
            assert.ok(Math.abs(pos.x-p.current[o.id].x)<=0.301);
            assert.ok(Math.abs(pos.y-p.current[o.id].y)<=0.301 && pos.y<=0.601);
            assert.equal(pos.z,p.current[o.id].z);
        }
    }
    Object.assign(p.plan,a.candidates[0].placements);
    const steps=rankActions(p,tables);
    assert.equal(steps.length,1);assert.deepEqual(new Set(steps[0].ids),new Set([left.id,right.id]));
    near(steps[0].score,a.candidates[0].score);
    const map=await placementMap(p,'current',table,{kind:'pressure',modeIndex:1,origin:vec(0.1,0.1,1),u:vec(1),v:vec(0,1),
        width:3.8,height:4.8,columns:9,rows:9});
    assert.ok(map.max-map.min>0.1);assert.ok(containsAir(p.room.solids,map.best));
});

function nodeWorker() {
    const worker=new Worker(new URL('../helpers/room-tuning-node-worker.mjs',import.meta.url));
    const adapter={postMessage:(m,t)=>worker.postMessage(m,t),terminate:()=>worker.terminate()};
    worker.on('message',data=>adapter.onmessage?.({data}));
    worker.on('error',error=>adapter.onerror?.(error));
    return adapter;
}
test('separate worker solves return latest results and share equal current/plan geometry',async t=>{
    const engine=new RoomEngine(nodeWorker);t.after(()=>engine.dispose());
    const p=createProject();
    const first=engine.predict(p,'current',{mobile:true});
    const latest=engine.predict(p,'current',{mobile:true});
    assert.equal(await first,null);const initial=await latest;
    assert.ok(initial.score>0);assert.equal(engine.ready.size,1);
    assert.ok(await engine.predict(p,'plan',{mobile:true}));assert.equal(engine.ready.size,1);
    const originalKey=optimizationKey(p);
    p.plan[p.objects[0].id].x+=0.2;
    assert.equal(optimizationKey(p),originalKey);
    p.current[p.objects[0].id].x+=0.2;
    assert.notEqual(optimizationKey(p),originalKey);
    const [id]=addObject(p,'plan','furniture','cabinet');
    p.plan[id].y=2;
    const oldResult=await engine.predict(p,'plan',{mobile:true,dragging:true});
    assert.ok(oldResult.responses.length);assert.equal(engine.ready.size,1);
    const updated=await engine.predict(p,'plan',{mobile:true});assert.equal(engine.ready.size,2);
    assert.notDeepEqual(updated.modes,initial.modes);
});

test('Plan-only treatment refresh starts from the applied prefix and preserves its object identities',{timeout:10000},async t=>{
    const p=createProject(),engine=new RoomEngine(nodeWorker);t.after(()=>engine.dispose());
    const first=await engine.treatments(p,{mobile:true});
    assert.ok(first.treatments.length>0);
    const {object,placement}=first.treatments[0];
    p.objects.push(object);p.plan[object.id]=placement;
    const next=await engine.treatments(p,{mobile:true});
    near(next.returns[0],first.returns[1],0.00001);
    assert.ok(next.treatments.every(t=>t.object.id!==object.id));
    assert.equal(engine.keys.has('current'),false);
});

test('a full placement map yields to drag prediction and is cancelled when a new plane arrives',{timeout:10000},async t=>{
    let started;
    const firstRequest=new Promise(resolve=>{started=resolve;});
    const engine=new RoomEngine((...args)=>{
        const worker=nodeWorker(...args),post=worker.postMessage;
        worker.postMessage=(message,transfers)=>{
            post(message,transfers);
            if(message.type==='map') started();
        };
        return worker;
    });
    t.after(()=>engine.dispose());
    const p=createProject(),o=p.objects.find(o=>o.channel==='L');
    await engine.predict(p,'current',{mobile:true});
    const options={kind:'placement',id:o.id,origin:vec(0,0,p.current[o.id].z),u:vec(1),v:vec(0,1),
        width:4,height:5,mobile:true,columns:100,rows:100};
    let done=false;
    const large=engine.map(p,'current',options).then(value=>{done=true;return value;});
    await firstRequest;
    const drag=await engine.predict(p,'current',{dragging:true,mobile:true});
    assert.ok(drag.score>0);assert.equal(done,false);
    const latest=engine.map(p,'current',{...options,columns:9,rows:8});
    assert.equal(await large,null);
    const small=await latest;
    assert.equal(small.values.length,72);assert.ok(small.values.some(Number.isFinite));
});

test('the independent optimizer receives a compact table and refines finalists with the full static correction',async t=>{
    const project=createProject(),packed=optimizerTable(project,'plan',table);
    assert.equal(packed.grid.matrix,undefined);
    assert.ok(packed.packedLength<=table.grid.n);
    near(predictRoom(project,'plan',packed).score,predictRoom(project,'plan',table).score,1e-5);
    const engine=new RoomEngine(nodeWorker);t.after(()=>engine.dispose());
    const result=await engine.optimize(project,{mobile:true});
    assert.ok(result.candidates.length);
    const best=result.candidates[0];Object.assign(project.plan,best.placements);
    near((await engine.predict(project,'plan',{mobile:true})).score,best.score,1e-5);
    let started=false;
    const partial=await engine.optimize(project,{mobile:true,onProgress:value=>{
        if(value>0){started=true;engine.cancelOptimization();}
    }});
    assert.ok(started);assert.ok(Array.isArray(partial.candidates));
});

for(const cancel of [false,true]) test('an optimizer '+(cancel?'cancelled after':'finishing after')+' heavy-object moves releases its pinned Plan table',{timeout:15000},async t=>{
    let started,resume;
    const exactRequest=new Promise(resolve=>{started=resolve;});
    const gate=new Promise(resolve=>{resume=resolve;});
    const engine=new RoomEngine(()=>{
        const worker=nodeWorker();
        return {
            postMessage:worker.postMessage,terminate:worker.terminate,
            set onmessage(handle){worker.onmessage=async event=>{
                if(event.data.type==='exact'){started();await gate;}
                handle(event);
            };},
            set onerror(handle){worker.onerror=handle;}
        };
    });
    t.after(()=>{resume();engine.dispose();});
    const p=createProject(),[cab]=addObject(p,'plan','furniture','cabinet');
    Object.assign(p.plan[cab],{x:3.4,y:4});
    await engine.predict(p,'current',{mobile:true});
    await engine.predict(p,'plan',{mobile:true});
    const original=structuredClone(p),key=modeKey(p,'plan',true);
    const result=engine.optimize(original,{mobile:true});
    await exactRequest;
    for(const y of [3.7,4.3]){
        p.plan[cab].y=y;await engine.predict(p,'plan',{mobile:true});
    }
    assert.ok(engine.ready.has(key));
    if(cancel)engine.cancelOptimization();
    resume();
    const {candidates}=await result;
    assert.ok(candidates.length);assert.equal(engine.ready.has(key),false);
    Object.assign(original.plan,candidates[0].placements);
    near((await engine.predict(original,'plan',{mobile:true})).score,candidates[0].score,1e-5);
});
