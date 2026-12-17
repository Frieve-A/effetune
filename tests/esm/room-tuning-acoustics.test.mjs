import assert from 'node:assert/strict';
import test from 'node:test';
import { Worker } from 'node:worker_threads';
import { checkRoomWasm } from '../../scripts/build-room-wasm.mjs';
import { collides } from '../../features/room-tuning/placement.js';
import { makeRoom,boxSolid,appendSolid } from '../../features/room-tuning/templates.js';
import { createProject,addObject,updateObject } from '../../features/room-tuning/model.js';
import { vec,resolveGeometry,containsAir,add,distance,dot,sub,scale,surfaceFrame } from '../../features/room-tuning/geometry.js';
import { solveModes,modeSample,residualField,interpolation,SOUND_SPEED } from '../../features/room-tuning/modal.js';
import { absorptionShortfall,decay,eyring,reflectedPaths,modeKey,acousticSolids,sceneObjects } from '../../features/room-tuning/acoustics.js';
import { predictRoom,robustChange,modalGreen,totalScore } from '../../features/room-tuning/prediction.js';
import { calibrateImpulse,estimateDecay,measuredDecay } from '../../features/room-tuning/calibration.js';
import { optimizeRoom,rankActions,placementMap,treatmentSearch } from '../../features/room-tuning/search.js';
import { RoomEngine,optimizationKey } from '../../features/room-tuning/engine.js';
import { optimizerTable } from '../../features/room-tuning/optimizer-table.js';
import { displayDelta } from '../../features/room-tuning/display-values.js';
import { graphData } from '../../features/room-tuning/graphs.js';
import { overlaySeries } from '../../features/room-tuning/measurement.js';
import { ProjectStore } from '../../features/room-tuning/storage.js';

const near=(actual,expected,tolerance=1e-6)=>assert.ok(Math.abs(actual-expected)<=tolerance,
    `${actual} should be within ${tolerance} of ${expected}`);
const quick={cutoff:145,cycles:3};
const box=makeRoom(),table=solveModes(box.solids);

test('templates share the same clipped 3D air surfaces, area and volume',()=>{
    const expected={flat:50,shed:60,gable:60,hip:50+20*(1/2-4/(6*5)),attic:65,stage:50-2.8*1.5*0.25,beam:50-4*0.26*0.3};
    for(const [roof,volume] of Object.entries(expected)) {
        const isSolid=roof==='stage'||roof==='beam';
        const room=makeRoom({roof:isSolid?'flat':roof});
        if(isSolid) appendSolid(room,roof);
        const g=resolveGeometry(room.solids);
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

test('measurement overlays retain response levels and estimate supported decay and reflection data',()=>{
    const sampleRate=8000,onsetIndex=20,frequency=20*2**(5/3),seconds=1;
    const tone=Float32Array.from({length:sampleRate*2},(_,i)=>
        Math.cos(2*Math.PI*frequency*i/sampleRate)*Math.exp(-Math.log(1000)*i/(sampleRate*seconds)));
    const decay=measuredDecay(tone,sampleRate,true);
    near(decay.find(([hz])=>hz===frequency)[1],seconds,.05);
    assert.ok(decay.every(([hz,value])=>hz<125||value===null));
    assert.ok(measuredDecay(new Float32Array(sampleRate),sampleRate,true).every(([,value])=>value===null));
    const data=new Float32Array(1200);
    data[onsetIndex]=1;data[onsetIndex+sampleRate*.012]=.1;data[onsetIndex+sampleRate*.07]=.2;
    const saved={name:'Test',averageFrequencyResponse:[[50,-17],[75,-12]]};
    const bass=overlaySeries('decay',saved,{data:tone,onsetIndex:0,sampleRate});
    assert.equal(bass.connectPoints,true);
    assert.equal(bass.xs.length,13);
    assert.ok(bass.ys.includes(null));
    const response=overlaySeries('response',saved);
    assert.deepEqual(response.ys,[-17,-12]);
    const reflection=overlaySeries('reflectionGraph',saved,{data,onsetIndex,sampleRate});
    assert.equal(reflection.points,false);
    assert.equal(reflection.connectPoints,false);
    near(reflection.ys[reflection.xs.indexOf(12)],-20,.001);
    assert.ok(reflection.xs.includes(70));
    const datasets=[{name:'Current',prediction:{reflections:[{source:'L',delayMs:27,levelDb:-10}]}}];
    const chart=graphData('reflectionGraph',datasets,{measured:reflection});
    assert.deepEqual(chart.domain,graphData('reflectionGraph',datasets).domain);
    assert.deepEqual(chart.domain,[0,27]);
    assert.equal(chart.independentMeasuredAxis,false);
    assert.ok(chart.lines.includes(reflection));
    const closeRate=48000,closeOnset=24,close=new Float32Array(240);
    close[closeOnset]=1;
    close[closeOnset+48]=.1;
    close[closeOnset+64]=.2;
    const fine=overlaySeries('reflectionGraph',saved,{data:close,onsetIndex:closeOnset,sampleRate:closeRate});
    near(fine.ys[fine.xs.indexOf(1)],-20,.001);
    near(fine.ys[fine.xs.indexOf(64*1000/closeRate)],20*Math.log10(.2),.001);
    assert.equal(fine.ys[fine.xs.indexOf(56*1000/closeRate)],null);
    near(fine.xs[1]-fine.xs[0],2*1000/closeRate,1e-9);
    assert.equal(graphData('response',[],{measured:response}).independentMeasuredAxis,true);
    assert.equal(overlaySeries('reverb',saved),null);
    const midband=Float32Array.from({length:sampleRate*2},(_,i)=>
        Math.cos(2*Math.PI*500*i/sampleRate)*Math.exp(-Math.log(1000)*i/(sampleRate*seconds)));
    const reverb=overlaySeries('reverb',saved,{data:midband,onsetIndex:0,sampleRate});
    assert.equal(reverb.connectPoints,true);
    assert.deepEqual(reverb.xs,[125,250,500,1000,2000,4000]);
    near(reverb.ys[2],seconds,.05);
    assert.equal(reverb.ys[3],null);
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
    const adjusted=p.objects.find(o=>o.id===first);
    Object.assign(adjusted,{delayMs:3.5,gainDb:6,polarity:-1});
    const mainArrival=(reference.get(left.id).d+reference.get(right.id).d)/2;
    let real=0,imag=0;
    for(const [id,o] of reference){
        const phase=id===first?-2*Math.PI*f*.0035:o.isSub?k*(o.d-mainArrival):0;
        const gain=id===first?-(10**(6/20))/(1+ratio):o.isSub?1/(1+ratio):highpass;
        real+=gain*(Math.cos(phase)*o.real-Math.sin(phase)*o.imag);
        imag+=gain*(Math.sin(phase)*o.real+Math.cos(phase)*o.imag);
    }
    near(level(predictRoom(p,'plan',table,options),'combined'),20*Math.log10(Math.hypot(real,imag)),.001);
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

test('a table blocks rays and objects at the top and legs but leaves the space underneath open',()=>{
    const p=createProject(),[id]=addObject(p,'current','furniture','table');
    const item=sceneObjects(p,'current').find(o=>o.id===id);
    const {x,y}=item.pose;
    const solids=acousticSolids(p,'current'),geometry=resolveGeometry(solids);
    near(geometry.volume,50-1.2*.65*.04-4*.055**2*.41);
    const scene={geometry,room:p.room,objects:[item]};
    const audible=(dx,z)=>reflectedPaths(scene,{center:vec(x+dx,y-1,z),radiation:'omni'},
        {center:vec(x+dx,y+1,z)},1).directPower[0]>0;
    assert.ok(audible(0,.22));
    assert.ok(!audible(0,.43));
    assert.ok(!audible(.43*item.width,.22));
    const probe={...item,id:'probe',width:.1,depth:.1,height:.12};
    assert.equal(collides(item,probe,geometry),false);
    probe.pose={...item.pose,z:.35};
    assert.equal(collides(item,probe,geometry),true);
    const key=modeKey(p,'current');
    updateObject(p,'current',id,{subtype:'cabinet'});
    assert.notEqual(modeKey(p,'current'),key);
    assert.ok(!containsAir(acousticSolids(p,'current'),vec(x,y,.22)));
});

test('a freestanding reflector redirects first reflections as it turns',()=>{
    const p=createProject(),[id]=addObject(p,'current','panel','reflector');
    const paths=yaw=>{
        const placement=p.current[id];
        assert.equal(placement.kind,'free');
        Object.assign(placement,{x:2,y:2.5,yaw});
        const {x,y}=placement;
        const scene={geometry:resolveGeometry(acousticSolids(p,'current')),room:p.room,objects:sceneObjects(p,'current')};
        return reflectedPaths(scene,{center:vec(x-.5,y-1,.8),radiation:'omni'},
            {center:vec(x+.5,y-1,.8)},1).paths.filter(path=>path.faceId.startsWith(id+'/'));
    };
    assert.equal(paths(0).length,1);
    assert.equal(paths(45).length,0);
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

test('Sweet spot width follows the direct sound and the score caps at the same-distance 60° layout',()=>{
    const project=createProject(),speakers=project.objects.filter(o=>o.type==='speaker');
    const seat=project.current[project.objects.find(o=>o.type==='seat').id];
    const predict=()=>predictRoom(project,'current',table,{dragging:true});
    function stereo(angle,radius=3) {
        const half=angle*Math.PI/360;
        for(const speaker of speakers) {
            speaker.radiation='omni';
            const sign=speaker.channel==='L'?-1:1;
            Object.assign(project.current[speaker.id],{x:seat.x+sign*radius*Math.sin(half),
                y:seat.y+radius*Math.cos(half),z:seat.z-speaker.height/2});
        }
        return predict();
    }
    const narrow=stereo(45),wide=stereo(75),close=stereo(60,1),reference=stereo(60);
    const linearWidth=100/(1/(SOUND_SPEED*0.0011)+8.686/(3*15));
    near(reference.physical.sweetSpotCm,linearWidth,0.1);
    assert.ok(narrow.physical.sweetSpotCm>reference.physical.sweetSpotCm);
    near(narrow.metrics.sweetSpot,reference.metrics.sweetSpot);
    assert.ok(wide.metrics.sweetSpot<reference.metrics.sweetSpot);
    assert.ok(close.metrics.sweetSpot<reference.metrics.sweetSpot);
    seat.x+=0.2;
    near(predict().physical.sweetSpotCm,reference.physical.sweetSpotCm,0.3);
    delete project.current[speakers[0].id];
    const mono=predict();
    assert.equal(mono.metrics.sweetSpot,null);
    assert.equal(mono.physical.sweetSpotCm,null);
    assert.ok(!Object.hasOwn(mono.weights,'sweetSpot'));
});

test('Only applicable metrics contribute to the score, equally when all their weights are zero',()=>{
    const metrics={bass:20,seats:null,reflections:60,symmetry:null,reverb:80,sweetSpot:null};
    const weights={bass:30,seats:100,reflections:10,symmetry:0,reverb:0,sweetSpot:0};
    assert.deepEqual(totalScore(metrics,weights),{score:30,weights:{bass:30,reflections:10,reverb:0}});
    assert.deepEqual(totalScore(metrics,{...weights,bass:0,reflections:0}),
        {score:160/3,weights:{bass:1,reflections:1,reverb:1}});
});

test('Speaker radiation keeps the default response and shares the selected model across the saved pair',()=>{
    const project=createProject(),left=project.objects.find(object=>object.channel==='L');
    const predict=()=>predictRoom(project,'current',table);
    const defaultPrediction=predict();
    updateObject(project,'current',left.id,{radiation:'box'});
    assert.deepEqual(predict(),defaultPrediction);
    updateObject(project,'current',left.id,{radiation:'omni'});
    const omni=predict();
    assert.notDeepEqual(omni.reflections.map(r=>r.levelDb),defaultPrediction.reflections.map(r=>r.levelDb));
    updateObject(project,'current',left.id,{radiation:'dipole'});
    const dipole=predict(),limit=dipole.frequencies.findIndex(hz=>hz>=100);
    const low=p=>p.responses.find(response=>response.source==='L').levels.slice(0,limit);
    assert.notDeepEqual(low(dipole),low(defaultPrediction));
    assert.notDeepEqual(dipole.reflections.map(r=>r.levelDb),omni.reflections.map(r=>r.levelDb));
    const data=new Map(),store=new ProjectStore({getItem:k=>data.get(k),setItem:(k,v)=>data.set(k,v)});
    store.save(project);
    assert.deepEqual(store.load(project.id).objects.filter(o=>o.type==='speaker').map(o=>o.radiation),['dipole','dipole']);
});

test('Room use sets one reverberation target for prediction, graph shading, and absorption guidance',()=>{
    const project=createProject(),living=predictRoom(project,'current',table);
    project.room.type='dedicated';
    const dedicated=predictRoom(project,'current',table);
    assert.deepEqual(dedicated.reverb,living.reverb);
    assert.ok(dedicated.physical.targetMax<living.physical.targetMax);
    assert.ok(absorptionShortfall(dedicated)>absorptionShortfall(living));
    for(const prediction of [living,dedicated]){
        const target=graphData('reverb',[{name:'Current',prediction}]).lines.find(series=>series.low);
        assert.ok(target.low.every(value=>value===prediction.physical.targetMin));
        assert.ok(target.high.every(value=>value===prediction.physical.targetMax));
    }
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
    assert.deepEqual(result.before,prediction.reverb.map(band=>band.seconds));
    result.measured.forEach(seconds=>near(seconds,time,.09));
    assert.equal(calibrateImpulse(null,fs,prediction),null);
    assert.equal(estimateDecay(new Float32Array(4000),fs,1000),null);
    const short=new Float32Array(4000);short[0]=1;
    const previous={absorption:result.absorption,damping:result.damping};
    assert.equal(calibrateImpulse(short,fs,{...prediction,calibrationReference:{previous}}),null);
});

test('deterministic search respects fixed units and current-relative move limits; maps and actions use the same physical prediction',async()=>{
    const p=createProject();
    const [left,right]=p.objects.filter(o=>o.type==='speaker'),fixed=p.objects.filter(o=>o.type!=='speaker');
    fixed.forEach(o=>o.mobility='fixed');
    const tables=new Map([[modeKey(p,'plan'),table]]);
    const a=await optimizeRoom(p,tables),b=await optimizeRoom(p,tables);
    assert.deepEqual(a.candidates,b.candidates);assert.ok(a.candidates.length);
    const frontY=resolveGeometry(p.room.solids).bounds.max.y;
    for(const candidate of a.candidates) {
        assert.ok(candidate.gain>0);
        for(const o of fixed) assert.equal(candidate.placements[o.id],undefined);
        for(const o of [left,right]) {
            const pos=candidate.placements[o.id];
            assert.ok(Math.abs(pos.x-p.current[o.id].x)<=0.301);
            assert.ok(Math.abs(pos.y-p.current[o.id].y)<=0.301 && frontY-pos.y<=0.601);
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

test('a dedicated gable room gets feasible stereo candidates and a cumulative treatment recommendation',async()=>{
    const p=createProject({type:'dedicated',roof:'gable',width:4.5,depth:6}),options={mobile:true,recommendation:true};
    const full=solveModes(p.room.solids,options),key=modeKey(p,'plan',true);
    const exactPrediction=project=>predictRoom(project,'plan',full);
    const result=await optimizeRoom(p,new Map([[key,optimizerTable(p,'plan',full)]]),{...options,exactPrediction});
    const baseline=exactPrediction(p);
    assert.ok(result.candidates.length);
    const changesVisibly=item=>assert.ok(item.effect?displayDelta(item.effect.metric,item.effect.before,item.effect.after):
        displayDelta('score',item.beforeScore,item.score));
    for(const c of result.candidates) {
        const moved={...p,plan:{...p.plan,...c.placements}};
        const objects=sceneObjects(moved,'plan'),seat=objects.find(o=>o.type==='seat');
        const left=sub(objects.find(o=>o.channel==='L').center,seat.center),right=sub(objects.find(o=>o.channel==='R').center,seat.center);
        assert.ok(left.x<0 && right.x>0);
        const angle=Math.atan2(Math.abs(left.x*right.y-left.y*right.x),left.x*right.x+left.y*right.y)*180/Math.PI;
        assert.ok(angle>=30-1e-6);
        assert.deepEqual(c.beforePhysical,baseline.physical);
        assert.deepEqual(c.physical,exactPrediction(moved).physical);
        changesVisibly(c);
    }
    const best=result.candidates[0];
    assert.ok(result.treatments.length>0 && result.treatments.length<=4);
    assert.deepEqual(result.treatments[0].beforePhysical,best.physical);
    assert.ok(result.absorptionShortfall>0);
    Object.assign(p.plan,best.placements);
    for(const [index,treatment] of result.treatments.entries()) {
        const before=index?result.treatments[index-1]:best;
        assert.deepEqual(treatment.beforePhysical,before.physical);
        assert.equal(treatment.beforeScore,before.score);
        changesVisibly(treatment);
        p.objects.push(treatment.object);
        p.plan[treatment.object.id]=treatment.placement;
    }
    const steps=rankActions(p,new Map([[key,full]]),options);
    assert.ok(steps.some(s=>s.effort==='purchase'));
    assert.deepEqual(steps[0].beforePhysical,baseline.physical);
    for(let i=1;i<steps.length;i++) assert.deepEqual(steps[i].beforePhysical,steps[i-1].physical);
    assert.deepEqual(steps.at(-1).physical,exactPrediction(p).physical);
});

test('recommendations consider treatments even within the reverb target unless additions are disabled',async()=>{
    const p=createProject(),options={mobile:true,recommendation:true},full=solveModes(p.room.solids,options);
    const tables=new Map([[modeKey(p,'plan',true),full]]);
    for(const object of p.objects) object.mobility='fixed';
    const initialShortfall=absorptionShortfall(predictRoom(p,'plan',full));
    const high=await optimizeRoom(p,tables,options);
    assert.equal(high.candidates.length,0);
    assert.ok(high.treatments.length>0);
    // Treatments can fully meet the revised living-room reverberation target.
    assert.ok(initialShortfall>0 && high.absorptionShortfall<initialShortfall);
    p.optimization.moveOnly=true;
    const moveOnly=await optimizeRoom(p,tables,options);
    assert.deepEqual(moveOnly.candidates,high.candidates);
    assert.deepEqual(moveOnly.treatments,[]);
    near(moveOnly.absorptionShortfall,initialShortfall);
    assert.deepEqual((await treatmentSearch(p,tables,options)).treatments,[]);
    p.optimization.moveOnly=false;
    p.calibration={absorption:Array(6).fill(2)};
    const {rt60,targetMin,targetMax}=predictRoom(p,'plan',full).physical;
    assert.ok(rt60>=targetMin && rt60<=targetMax,`RT60 ${rt60} should be within ${targetMin}–${targetMax}`);
    const fixed=await optimizeRoom(p,tables,options);
    assert.equal(fixed.candidates.length,0);
    assert.ok(fixed.treatments.some(t=>t.object.type==='panel' && t.physical.reflectionDb<t.beforePhysical.reflectionDb));
    assert.ok(fixed.treatments.some(t=>t.object.type==='trap'));
    assert.ok(fixed.treatments.every(t=>t.gain>0));
    for(const object of p.objects.filter(o=>o.type==='speaker')) object.mobility='limited';
    const normal=await optimizeRoom(p,tables,options);
    assert.ok(normal.candidates.length>0);
    assert.ok(normal.treatments.length>0);
    assert.equal(normal.treatments[0].beforeScore,normal.candidates[0].score);
    assert.equal(normal.absorptionShortfall,0);
});

test('a short decay favors reflectors and diffusers without worsening the displayed shortfall',async()=>{
    const p=createProject(),options={mobile:true};
    const tables=new Map([[modeKey(p,'plan',true),solveModes(p.room.solids,options)]]);
    const [id]=addObject(p,'current','panel');
    p.objects.find(o=>o.id===id).mobility='fixed';
    p.room.materials['room/wall1']='carpet';
    p.calibration={absorption:Array(6).fill(2),damping:1};
    const {treatments}=await treatmentSearch(p,tables,options);
    assert.ok(treatments.some(t=>t.object.subtype==='reflector' && t.placement.faces[0]==='room/wall1' &&
        t.beforePhysical.rt60<t.beforePhysical.targetMin && t.physical.rt60>t.beforePhysical.rt60));
    assert.ok(treatments.some(t=>t.object.type==='diffuser' && t.physical.reflectionDb<t.beforePhysical.reflectionDb));
    for(const t of treatments) {
        assert.notEqual(t.object.id,id);
        assert.ok(t.gain>0 && displayDelta('rt60',t.beforePhysical.rt60,t.physical.rt60)>=0);
    }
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
    const baseline=await engine.predict(project,'plan',{mobile:true});
    for(const candidate of result.candidates) assert.deepEqual(candidate.beforePhysical,baseline.physical);
    const best=result.candidates[0];Object.assign(project.plan,best.placements);
    near((await engine.predict(project,'plan',{mobile:true})).score,best.score,1e-5);
    assert.ok(result.relaxations.length);
    for(const relaxation of result.relaxations) {
        assert.deepEqual(relaxation.beforePhysical,best.physical);
        const next={...project,plan:{...project.plan,...relaxation.placements}};
        assert.deepEqual(relaxation.physical,(await engine.predict(next,'plan',{mobile:true})).physical);
        assert.ok(relaxation.effect?displayDelta(relaxation.effect.metric,relaxation.effect.before,relaxation.effect.after):
            displayDelta('score',relaxation.beforeScore,relaxation.score));
    }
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
