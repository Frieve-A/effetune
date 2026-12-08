import test from 'node:test';
import assert from 'node:assert/strict';
import { createProject, RoomSession, roomGeometry, setObjectPlacement, moveObjects, updateObject, setRoomGeometry,
    addObject, addSolid, rebuildRoom, roomCommand, changeRoomElement, solidDimensions, copyObjects, clipboardCopies, pasteObjects, removeObjects } from '../../features/room-tuning/model.js';
import { attachPlacement, attachmentTargets, worldPose, boxesOverlap, objectFaces, wallReferences, applyWallDistances,
    axesFor, boxCorners, axisZ } from '../../features/room-tuning/placement.js';
import { vec, add, sub, scale, distance, dot, mix, containsAir } from '../../features/room-tuning/geometry.js';
import { makeProjection, hitFaces, resizeBox, snapTranslation, snapAngle, cutPolygon, solidLocal } from '../../features/room-tuning/view-geometry.js';
import { ProjectStore, validateProject } from '../../features/room-tuning/storage.js';
import { sameLayouts } from '../../features/room-tuning/plan-panel.js';
import { mapGradient } from '../../features/room-tuning/view-drawing.js';
import { withGlobals } from '../helpers/global-test-utils.mjs';

const near = (a,b) => assert.ok(Math.abs(a-b) < 1e-6, a+' != '+b);
const nearPoint = (a,b) => near(distance(a,b),0);
const geometry = p => roomGeometry(p.room);
const layoutObject = (p,id) => p.objects.find(o => o.id===id);
const pose = (p,id,layout='current') => worldPose(p,layoutObject(p,id),p[layout][id],geometry(p),layout);

test('Room Tuning map legend uses valid color stops without palette colors', async () => {
    const fallback = 'linear-gradient(to right, rgba(0,0,0, 0.72) 0%, rgba(0,0,0, 0.72) 50%, rgba(0,0,0, 0.72) 100%)';
    for (const window of [{}, { ThemePalette: { get: () => '' } }]) {
        await withGlobals({ window }, () => assert.equal(mapGradient('placement', -1, 1), fallback));
    }
});

test('An interrupted edge stores its source coordinate across column edits and project export',()=>{
    const p=createProject(),column=addSolid(p,'column');
    const moveColumn=x=>changeRoomElement(p,{kind:'solid',solidId:column},{x,y:0});
    moveColumn(1.8);
    const g=geometry(p),faces=['room/floor','room/wall0'];
    const targets=attachmentTargets(g,'edge').filter(t=>faces.every(f=>t.faces.includes(f)));
    assert.deepEqual(targets.map(t=>Number(t.point.x.toFixed(2))).sort(),[.9,3.1]);
    const [id]=addObject(p,'current','trap','triangular');
    const mounts=targets.map(t=>attachPlacement(g,'edge',t.faces,t.point)).sort((a,b)=>a.u-b.u);
    for(const mount of mounts) {
        setObjectPlacement(p,'current',id,mount);
        near(objectFaces(layoutObject(p,id),p.current[id],pose(p,id),g)[0].vertices.at(-1).z,0);
        near(pose(p,id).x,mount.u);
    }
    near(pose(p,id).x,3.1);assert.ok(validateProject(JSON.parse(JSON.stringify(p))));
    const invalid=structuredClone(p);invalid.current[id].u=2;assert.equal(validateProject(invalid),false);
    moveColumn(0);near(pose(p,id).x,3.1);near(p.current[id].u,3.1);
    moveColumn(3);assert.equal(p.current[id].detached,true);near(pose(p,id).x,3.1);
});

test('Ridge height stays current over repeated nudges, undo, and redo',()=>{
    const s=new RoomSession(createProject({roof:'gable'}));
    const edge=geometry(s.project).edges.find(e=>e.faces.every(id=>id.includes('roof')));
    const [id,otherId]=edge.faces.map(f=>f.split('/')[1]);
    s.setRoomSelection({kind:'ridge',solidId:'room',id,otherId,point:mix(edge.a,edge.b,.5)});
    const z=s.roomSelection.point.z;
    for(let i=1;i<=2;i++) {
        s.edit(p=>changeRoomElement(p,s.roomSelection,{height:s.roomSelection.point.z+.1}),'preview');
        near(s.roomSelection.point.z,z+i*.1);
    }
    s.commit();s.undo();near(s.roomSelection.point.z,z);s.redo();near(s.roomSelection.point.z,z+.2);
});

test('Trap type changes preserve each layout’s choice of support and leave detached poses free',()=>{
    const p=createProject(),g=geometry(p),[id]=addObject(p,'current','trap','triangular');
    const targets=attachmentTargets(g,'edge').filter(t=>t.faces.includes('room/floor'));
    for(const [i,name] of ['current','plan'].entries()) {
        const target=targets[i*2];setObjectPlacement(p,name,id,attachPlacement(g,'edge',target.faces,target.point));
    }
    const supports=['current','plan'].map(l=>p[l][id].faces);
    updateObject(p,'plan',id,{subtype:'trihedral'});
    for(const [i,name] of ['current','plan'].entries()) {
        assert.equal(p[name][id].kind,'corner');
        assert.ok(supports[i].every(f=>p[name][id].faces.includes(f)));
        assert.equal(objectFaces(layoutObject(p,id),p[name][id],pose(p,id,name),g).length,4);
    }
    updateObject(p,'current',id,{subtype:'membrane'});
    assert.equal(p.current[id].kind,'face');assert.equal(p.plan[id].kind,'face');
    const seat=p.objects.find(o=>o.type==='seat');
    setObjectPlacement(p,'plan',id,{...p.plan[seat.id],detached:true});
    updateObject(p,'plan',id,{subtype:'triangular'});
    assert.equal(p.current[id].kind,'edge');assert.equal(p.plan[id].kind,'free');
    assert.ok(validateProject(p));
});

test('Edits and imports reject the same degenerate roof and crossing footprint without changing the room', () => {
    const project=createProject(),session=new RoomSession(project);
    for(const [select,patch] of [[{kind:'top',id:'roof0'},{x2:0,y2:0}],
        [{kind:'vertex',id:'v1'},{x:2,y:6}]]) {
        const selection={...select,solidId:'room'},original=structuredClone(project);
        assert.throws(()=>changeRoomElement(project,selection,patch),{code:'invalidShape'});
        assert.deepEqual(project,original);
        assert.throws(()=>session.edit(p=>changeRoomElement(p,selection,patch)),{code:'invalidShape'});
        assert.equal(session.canUndo,false);
        const invalid=structuredClone(project),solid=invalid.room.solids[0];
        Object.assign((select.kind==='top'?solid.tops:solid.vertices).find(e=>e.id===select.id),patch);
        assert.equal(validateProject(invalid),false);
    }
});

test('Floor-relative height follows a stage and stays below an overhead beam at the same point', () => {
    const project=createProject(),seat=project.objects.find(o=>o.type==='seat');
    const beam=addSolid(project,'beam'),stage=addSolid(project,'stage');
    changeRoomElement(project,{kind:'solid',solidId:beam},{z:1.8});
    Object.assign(project.current[seat.id],{x:2,y:2.6,z:1.05});
    near(pose(project,seat.id).z,1.05);
    changeRoomElement(project,{kind:'solid',solidId:stage},{y:2.5});
    near(pose(project,seat.id).z,1.3);
});

test('Adding a stereo pair restores either missing channel and preserves the surviving speaker', () => {
    for(const channel of ['L','R']) {
        const project=createProject(),other=project.objects.find(o=>o.channel && o.channel!==channel);
        const removed=project.objects.find(o=>o.channel===channel);
        removeObjects(project,'current',[removed.id]);
        const before=structuredClone(project.current[other.id]);
        const ids=addObject(project,'current','speaker','pair');
        assert.deepEqual(ids.map(id=>layoutObject(project,id).channel),['L','R']);
        assert.deepEqual(project.current[other.id],before);
        assert.deepEqual(project.current,project.plan);
        assert.equal(new Set(ids.map(id=>layoutObject(project,id).pairId)).size,1);
        assert.equal(validateProject(project),true);
    }
});

test('Undo clears a vanished room subelement and clipboard data uses the import validator', () => {
    const session=new RoomSession(createProject()),solid={kind:'solid',solidId:'room',id:'room'};
    let roof;
    session.edit(p=>{roof=roomCommand(p,solid,'addTop');});
    session.setRoomSelection(roof);
    assert.equal(session.roomSelection.id,roof.id);
    session.undo();
    assert.equal(session.roomSelection,null);
    const p=session.project,seat=p.objects.find(o=>o.type==='seat');
    const items=copyObjects(p,'current',[seat.id]);
    const payload=()=>JSON.stringify({format:'effetune-room-objects-1',items});
    assert.equal(clipboardCopies(payload(),p).length,1);
    delete items[0].object.minHeight;
    assert.deepEqual(clipboardCopies(payload(),p),[]);
    assert.deepEqual(pasteObjects(p,'plan',items),[]);
    delete seat.minHeight;
    assert.equal(validateProject(p),false);
});

test('Wizard generates deterministic solid faces, slopes, connected rooms and fitted starter objects', () => {
    const expected={flat:50,shed:60,gable:60,hip:57+1/3,attic:65,beam:49.688,stage:48.95};
    for (const [roof,volume] of Object.entries(expected)) {
        const p=createProject({roof});
        near(geometry(p).volume,volume);
        assert.equal(validateProject(p),true);
        assert.equal(p.objects.filter(o=>o.type==='speaker').length,2);
        assert.deepEqual(p.current,p.plan);
        for(const o of p.objects)assert.ok(containsAir(p.room.solids,add(pose(p,o.id),vec(0,0,o.height/2))));
    }
    const p=createProject({connected:true});
    near(geometry(p).volume,63.75);
    assert.equal(p.room.openings[0].type,'open');
    assert.ok(geometry(p).faces.some(f=>f.id===p.room.openings[0].faceId));
});

test('Current follows unchanged placements while Plan edits and shared dimensions keep their ownership', () => {
    const p=createProject(),[left,right]=p.objects.filter(o=>o.type==='speaker'),seat=p.objects.find(o=>o.type==='seat');
    const start=structuredClone(p.current);
    moveObjects(p,'plan',[left.id],vec(0.25,0.2,0.1));
    assert.deepEqual(p.current,start);
    near(p.plan[right.id].x,start[right.id].x-0.25);
    near(p.plan[right.id].z,start[right.id].z+0.1);
    const plan=structuredClone(p.plan);
    moveObjects(p,'current',[left.id],vec(0,0.05));
    assert.deepEqual(p.plan,plan);
    updateObject(p,'plan',left.id,{width:0.44});
    near(right.width,0.44);
    moveObjects(p,'current',[seat.id],vec(0.1,0,0));
    assert.deepEqual(p.current[seat.id],p.plan[seat.id]);
    const [id]=addObject(p,'plan','subwoofer');
    assert.equal(p.current[id],undefined);
    removeObjects(p,'plan',[id]);assert.equal(layoutObject(p,id),undefined);
});

test('Restoring automatic stereo aim removes the Plan step and both speakers follow the next Current move',()=>{
    const p=createProject(),[left,right]=p.objects.filter(o=>o.type==='speaker');
    const initialYaw=pose(p,left.id).yaw;
    updateObject(p,'plan',left.id,{aim:'fixed'});
    near(pose(p,left.id,'plan').yaw,initialYaw);
    assert.equal(sameLayouts(p),false,'A fixed heading still has different behavior from automatic aim');
    setObjectPlacement(p,'plan',left.id,{...p.plan[left.id],aim:'fixed',yaw:35});
    near(pose(p,left.id,'plan').yaw,35);near(pose(p,right.id,'plan').yaw,-35);
    updateObject(p,'plan',left.id,{aim:'seat'});
    assert.ok(sameLayouts(p));near(pose(p,left.id,'plan').yaw,initialYaw);
    moveObjects(p,'current',[left.id],vec(.1,.05));
    assert.deepEqual(p.plan,p.current);
    near(p.plan[left.id].y,.53);near(p.plan[right.id].y,.53);
    setObjectPlacement(p,'plan',left.id,{...p.plan[left.id],aim:'fixed',yaw:35,pitch:7});
    updateObject(p,'plan',left.id,{aim:'seat'});
    assert.equal(sameLayouts(p),false);
    near(p.plan[left.id].pitch,7);near(p.plan[right.id].pitch,7);
    near(p.current[left.id].pitch,0);
});

test('Loading or importing older automatic aims discards only the inactive angle',()=>{
    const p=createProject(),[left,right]=p.objects.filter(o=>o.type==='speaker');
    Object.assign(p.plan[left.id],{aim:'seat',yaw:35});
    Object.assign(p.plan[right.id],{aim:'seat',yaw:-35});
    const raw=JSON.stringify(p),data=new Map([['effetune_room_tuning_project_'+p.id,raw]]);
    const store=new ProjectStore({getItem:k=>data.get(k),setItem:(k,v)=>data.set(k,v)});
    for(const restored of [store.load(p.id),store.import(raw)]) {
        assert.ok(sameLayouts(restored));
        moveObjects(restored,'current',[left.id],vec(0,.1));assert.deepEqual(restored.current,restored.plan);
    }
    p.objects.find(o=>o.id===left.id).aim='fixed';p.current[left.id].yaw=35;
    const different=store.import(JSON.stringify(p));
    assert.equal(sameLayouts(different),false);
    near(pose(different,left.id).yaw,35);
    assert.equal(different.plan[left.id].aim,'seat');
    moveObjects(different,'current',[left.id],vec(0,.1));
    near(pose(different,right.id).yaw,-35);
    assert.equal(different.current[right.id].aim,'fixed');
});

test('Group moves close the selection over sofa occupants and stereo mates exactly once', () => {
    const p=createProject(),[left,right]=p.objects.filter(o=>o.type==='speaker'),seat=p.objects.find(o=>o.type==='seat'),
        sofa=p.objects.find(o=>o.subtype==='sofa');
    const before=structuredClone(p.plan);
    moveObjects(p,'plan',[sofa.id,seat.id],vec(0.13,0.2));
    near(p.plan[seat.id].x,before[seat.id].x+0.13);
    moveObjects(p,'plan',[left.id,right.id],vec(0.3,0.1,0.2));
    for(const o of [left,right]) {near(p.plan[o.id].x,before[o.id].x);near(p.plan[o.id].y,before[o.id].y+0.1);}
    const all=structuredClone(p.plan);
    moveObjects(p,'plan',Object.keys(all),vec(0.12,0.2));
    for(const id of Object.keys(all)) {near(p.plan[id].x,all[id].x+0.12);near(p.plan[id].y,all[id].y+0.2);}
    setObjectPlacement(p,'plan',left.id,{...p.plan[left.id],aim:'fixed',yaw:17,pitch:14});
    near(p.plan[right.id].yaw,-17);near(p.plan[right.id].pitch,14);
});

test('Face, ridge and trihedral mounts follow geometry and preserve pose when their support disappears', () => {
    const p=createProject({roof:'gable'}),[id]=addObject(p,'current','panel'),o=layoutObject(p,id);
    const attach=(id,kind,faces,at)=>setObjectPlacement(p,'current',id,attachPlacement(geometry(p),kind,faces,at));
    const g=geometry(p),face=g.faces.find(f=>f.id==='room/roof0');
    attach(id,'face',[face.id],face.center);
    const first=pose(p,id);
    near(dot(first.axes[2],face.normal),0);
    assert.ok(dot(first.axes[1],face.normal)<-0.99);
    p.room.materials[face.id]='wood';
    rebuildRoom(p,{roof:'gable',width:4,depth:5,lowHeight:2.7,highHeight:3.7});
    near(pose(p,id).z-first.z,0.2);assert.equal(p.room.materials[face.id],'wood');
    const sec=geometry(p);
    for(const subtype of ['triangular','trihedral']) {
        const [trapId]=addObject(p,'current','trap',subtype);
        const kind=subtype==='triangular'?'edge':'corner',candidates=attachmentTargets(sec,kind);
        assert.ok(candidates.length>=6);
        for(const mount of candidates.slice(0,4)) {
            attach(trapId,kind,mount.faces,mount.point);
            const t=layoutObject(p,trapId),pl=p.current[trapId],wp=pose(p,trapId);
            const hull=objectFaces(t,pl,wp,sec);
            assert.equal(hull.length,kind==='edge'?5:4);
            assert.ok(hull.flatMap(f=>f.vertices).every(pt=>Number.isFinite(pt.z)));
        }
    }
    const beamId=addSolid(p,'beam');
    const side=geometry(p).faces.find(f=>f.solidId===beamId);
    attach(id,'face',[side.id],side.center);
    const before=pose(p,id);
    roomCommand(p,{kind:'solid',solidId:beamId,id:beamId},'delete');
    assert.equal(p.current[id].kind,'free');
    assert.equal(p.current[id].detached,true);
    nearPoint(pose(p,id),before);
    nearPoint(pose(p,id).axes[2],before.axes[2]);
    assert.equal(o.id,id);
});

test('Editing footprint vertices and gable ridges preserves stable references and minimum shape size', () => {
    const p=createProject({roof:'gable'}),s=p.room.solids[0],first=s.vertices[0].edgeId;
    const wall={kind:'wall',solidId:s.id,id:first};
    const vertex=roomCommand(p,wall,'insertVertex');
    assert.equal(s.vertices.length,5);assert.equal(s.vertices[0].edgeId,first);
    roomCommand(p,vertex,'delete');assert.equal(s.vertices.length,4);
    const edge=geometry(p).edges.find(e=>e.faces.every(id=>id.includes('roof')));
    const mid=mix(edge.a,edge.b,0.5),ids=edge.faces.map(id=>id.split('/')[1]);
    changeRoomElement(p,{kind:'ridge',solidId:s.id,id:ids[0],otherId:ids[1],point:solidLocal(s,mid)},{height:4});
    near(geometry(p).bounds.max.z,4);
    near(solidDimensions(s).height,4);
    const top=roomCommand(p,{kind:'top',id:s.tops[0].id,solidId:s.id},'addTop');
    assert.equal(s.tops.length,3);roomCommand(p,top,'delete');assert.equal(s.tops.length,2);
    for(const t of [...s.tops])roomCommand(p,{kind:'top',id:t.id,solidId:s.id},'delete');
    assert.equal(s.tops.length,1);
    for(const v of [...s.vertices])roomCommand(p,{kind:'vertex',id:v.id,solidId:s.id},'delete');
    assert.equal(s.vertices.length,3);
});

test('Perspective rays select rendered far surfaces, and section clipping returns visible polygons and cut edges', () => {
    const p=createProject(),g=geometry(p);
    for(const type of ['plan','front','side','section','3d']) {
        const projection=makeProjection(type,g.bounds,800,500,{}, {a:vec(2),b:vec(2,5)});
        const center=projection.target,screen=projection.project(center);
        nearPoint(projection.intersect(screen,center),center);
        const hits=hitFaces(g.faces,projection,screen,true);
        assert.ok(hits.length);
        if(type==='3d') for(const {face} of hits)assert.ok(dot(face.normal,sub(projection.eye,face.center))<=0);
    }
    const cut=cutPolygon([vec(0,0),vec(2,0),vec(2,2),vec(0,2)],vec(1),vec(1));
    assert.equal(cut.cut.length,2);assert.ok(cut.visible.every(v=>v.x<=1));
});

test('Local-axis resizing keeps the opposite face or center fixed, snaps return guide geometry, and measured walls round trip', () => {
    const object={width:1,depth:0.5,height:0.8},wp={...vec(1,2,0.4),axes:axesFor(32,19,12)};
    for(const i of [0,1,2]) {
        const {patch,offset}=resizeBox(object,wp,[i],[1],scale(wp.axes[i],0.18),false,false);
        const next={...wp,...add(wp,offset)};
        nearPoint(boxCorners(next,patch)[0],boxCorners(wp,object)[0]);
    }
    const {patch,offset}=resizeBox(object,wp,[0,2],[1,1],scale(wp.axes[0],0.2),true,true);
    near(patch.width/object.width,patch.height/object.height);
    nearPoint(add(add(wp,offset),scale(wp.axes[2],patch.height/2)),add(wp,scale(wp.axes[2],object.height/2)));
    const p=createProject(),g=geometry(p),proj=makeProjection('front',g.bounds,600,400);
    const snap={projection:proj,pose:wp,delta:vec(0.213,0,0.11),targets:[vec(1.22,2,0.5)],grid:0.1};
    assert.equal(snapTranslation(snap).guides.length,2);
    assert.deepEqual(snapTranslation({...snap,disabled:true}).delta,snap.delta);
    near(snapAngle(44,true,false),45);
    const refs=wallReferences(g,wp),dest=vec(1.4,2.3,wp.z);
    nearPoint(applyWallDistances(refs,refs.map(r=>dot(sub(dest,r.origin),r.normal)),wp),dest);
    assert.equal(boxesOverlap({...object,pose:wp},{...object,pose:wp}),true);
});

test('History groups a gesture and ignores view choices; projects round trip and bad imports leave storage unchanged', () => {
    const p=createProject(),s=new RoomSession(p),id=p.objects.find(o=>o.type==='seat').id;
    const start=structuredClone(p.plan[id]);
    s.setSelection([id]);s.setLayout('plan');s.setTab('layout');
    assert.equal(s.canUndo,false);
    for(let i=0;i<4;i++)s.edit(p=>moveObjects(p,'plan',[id],vec(0.01,0)),'preview');
    s.commit();s.undo();assert.deepEqual(s.project.plan[id],start);assert.equal(s.canUndo,false);
    s.redo();near(s.project.plan[id].x,start.x+0.04);
    const copies=copyObjects(p,'plan',p.objects.map(o=>o.id));
    assert.equal(copies.some(c=>c.object.type==='speaker'),false);
    const ids=pasteObjects(p,'plan',copies);assert.ok(ids.every(id=>p.plan[id]&&!p.current[id]));
    const map=new Map(),store=new ProjectStore({getItem:k=>map.get(k),setItem:(k,v)=>map.set(k,v),removeItem:k=>map.delete(k)});
    store.save(p);const imported=store.import(store.export(p));
    assert.notEqual(p.id,imported.id);assert.deepEqual(store.load(p.id),p);
    assert.deepEqual(imported.plan,p.plan);
    const bad=structuredClone(p);bad.room.solids[0].vertices=[];assert.throws(()=>store.import(JSON.stringify(bad)));
    assert.throws(()=>store.save(bad));assert.deepEqual(store.load(p.id),p);
    assert.equal(store.list().length,2);store.remove(imported.id);assert.equal(store.list().length,1);
});
