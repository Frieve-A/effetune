import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { createProject, RoomSession, roomGeometry, setObjectPlacement, moveObjects, updateObject, setRoomGeometry,
    addObject, addSolid, rebuildRoom, roomCommand, changeRoomElement, solidDimensions, copyObjects, clipboardCopies, pasteObjects,
    removeObjects, setActive, setPlacement } from '../../features/room-tuning/model.js';
import { attachPlacement, attachmentTargets, worldPose, boxesOverlap, objectFaces, wallReferences, applyWallDistances,
    axesFor, boxCorners, axisZ, activeObjects, canDisable, collides, isActive, mainSeat,
    rotatedPlacement, supportFrame } from '../../features/room-tuning/placement.js';
import { vec, add, sub, scale, distance, dot, mix, containsAir } from '../../features/room-tuning/geometry.js';
import { makeProjection, hitFaces, resizeBox, snapTranslation, snapAngle, cutPolygon, solidLocal } from '../../features/room-tuning/view-geometry.js';
import { RoomView } from '../../features/room-tuning/views.js';
import { ProjectStore, validateProject } from '../../features/room-tuning/storage.js';
import { absorptionPanelCount, candidateMoves, finishSteps, planPanel, sameLayouts, stepLines,
    treatmentDetails } from '../../features/room-tuning/plan-panel.js';
import { mapGradient } from '../../features/room-tuning/view-drawing.js';
import { placeCanvasLabels } from '../../features/room-tuning/canvas-labels.js';
import { selectableModes } from '../../features/room-tuning/dashboard.js';
import { graphData, nearestDecayMode } from '../../features/room-tuning/graphs.js';
import { wallMeasurements, faceName, mountingFields } from '../../features/room-tuning/inspectors.js';
import { faceLabel, roomSelectionLabel } from '../../features/room-tuning/face-labels.js';
import { objectName } from '../../features/room-tuning/controls.js';
import { acousticSolids, modeKey } from '../../features/room-tuning/acoustics.js';
import { withGlobals } from '../helpers/global-test-utils.mjs';
import { initI18n } from '../../features/measurement/i18n.js';

const near = (a,b) => assert.ok(Math.abs(a-b) < 1e-6, a+' != '+b);
const nearPoint = (a,b) => near(distance(a,b),0);
const geometry = p => roomGeometry(p.room);
const layoutObject = (p,id) => p.objects.find(o => o.id===id);
const pose = (p,id,layout='current') => worldPose(p,layoutObject(p,id),p[layout][id],geometry(p),layout);

test('Furniture and free panels preserve floor contact or elevated base heights when rotated or resized',()=>{
    const p=createProject(),g=geometry(p);
    const lowestPoint=(id,layout)=>Math.min(...objectFaces(layoutObject(p,id),p[layout][id],pose(p,id,layout),g)
        .flatMap(face=>face.vertices.map(vertex=>vertex.z)));
    for(const [type,subtype] of [['furniture','cabinet'],['furniture','chair'],['panel','reflector'],['panel','freestanding']]) {
        const [id]=addObject(p,'current',type,subtype),object=layoutObject(p,id);
        const start=p.current[id],angles={yaw:32,pitch:17,roll:-12};
        const tilted=rotatedPlacement(object,start,angles,g);
        setObjectPlacement(p,'current',id,tilted);
        near(lowestPoint(id,'current'),0);
        near(rotatedPlacement(object,tilted,{pitch:0,roll:0},g).z,0);
        near(rotatedPlacement(object,{...start,z:.6},angles,g).z,.6);
        assert.deepEqual(p.plan[id],tilted);

        setObjectPlacement(p,'plan',id,rotatedPlacement(object,tilted,{pitch:-9,roll:20},g));
        updateObject(p,'current',id,{width:object.width+.12,depth:object.depth+.08});
        near(lowestPoint(id,'current'),0);
        near(lowestPoint(id,'plan'),0);

        const elevated={...p.plan[id],z:.6};
        setObjectPlacement(p,'plan',id,elevated);
        updateObject(p,'plan',id,{width:object.width-.12});
        near(lowestPoint(id,'current'),0);
        assert.deepEqual(p.plan[id],elevated);
    }

    const [id]=addObject(p,'current','panel','reflector');
    const start=rotatedPlacement(layoutObject(p,id),p.current[id],{pitch:17,roll:20},g);
    setObjectPlacement(p,'current',id,start);
    const drag={mode:'resize',id,axes:[0,1],signs:[1,0]};
    const delta=scale(pose(p,id).axes[0],.18);
    const view={session:{project:p,layout:'current',grid:0},type:'front',planeDelta:()=>delta};
    RoomView.prototype.editObject.call(view,drag,{},{});
    const current=p.current[id];
    near(current.x,start.x+delta.x/2);
    near(current.y,start.y+delta.y/2);
    near(lowestPoint(id,'current'),0);
    assert.deepEqual(p.plan[id],current);

    const elevated={...current,z:.6};
    setObjectPlacement(p,'plan',id,elevated);
    view.session.layout='plan';
    RoomView.prototype.editObject.call(view,drag,{},{});
    near(p.plan[id].z,elevated.z+delta.z/2);
    assert.deepEqual(p.current[id],{...current,z:p.current[id].z});
    near(lowestPoint(id,'current'),0);
});

test('Room Tuning map legend uses valid color stops without palette colors', async () => {
    const fallback = 'linear-gradient(to right, rgba(0,0,0, 0.72) 0%, rgba(0,0,0, 0.72) 50%, rgba(0,0,0, 0.72) 100%)';
    for (const window of [{}, { ThemePalette: { get: () => '' } }]) {
        await withGlobals({ window }, () => assert.equal(mapGradient('placement', -1, 1), fallback));
    }
});

test('Reflection labels fit the canvas and stronger reflections take priority', () => {
    const labels = placeCanvasLabels([
        {text:'Weak',x:10,y:6,strength:-24},
        {text:'Strong',x:2,y:4,strength:-5},
        {text:'Other',x:174,y:61,strength:-18},
        {text:'Offscreen',x:-80,y:70,strength:-4}
    ],176,64,text=>7*text.length);

    assert.deepEqual(labels.map(label=>label.text),['Strong','Other']);
    assert.ok(labels.every(({left,top,right,bottom})=>left>=0 && top>=0 && right<=176 && bottom<=64));
    const [a,b]=labels;
    assert.ok(a.right<=b.left || b.right<=a.left || a.bottom<=b.top || b.bottom<=a.top);
});

test('Seat moves omit unchanged wall distances and candidate cards identify the moving seat', () => {
    const p=createProject(),seat=p.objects.find(object=>object.type==='seat');
    const before=wallMeasurements(p,'current',seat);
    moveObjects(p,'plan',[seat.id],vec(.25,0,0));
    const after=wallMeasurements(p,'plan',seat,before.map(ref=>ref.faceId));
    const fixed=before.find((ref,index)=>Math.abs(ref.clearance-after[index].clearance)<1e-6);
    const moved=before.find((ref,index)=>Math.abs(ref.clearance-after[index].clearance)>.1);
    assert.ok(fixed && moved);
    const lines=stepLines(p,[seat.id]);
    assert.ok(lines.some(line=>line.startsWith(faceName(p,moved.faceId)+' · ')));
    assert.ok(lines.every(line=>!line.startsWith(faceName(p,fixed.faceId)+' · ')));
    assert.ok(candidateMoves(p,{[seat.id]:{...p.plan[seat.id],x:p.plan[seat.id].x+.15}}).startsWith(objectName(p,seat)+' · '));
});

test('Mode selection deduplicates at display precision and chooses the slowest decay', () => {
    const modes=[
        {frequency:25.01,index:0,seconds:1}, {frequency:25.03,index:1,seconds:2},
        {frequency:31.02,index:2,seconds:1}, {frequency:36.01,index:3,seconds:3}
    ];
    assert.deepEqual(selectableModes({modes,transitionHz:32}).map(mode=>mode.index),[1,2]);
});

test('Decay graph and its dropdown select the same modes and display note names', () => {
    const modes=[{frequency:102,index:0,seconds:1},{frequency:163,index:1,seconds:1},
        {frequency:163,index:2,seconds:2},{frequency:319,index:3,seconds:3}];
    const prediction={modes,transitionHz:170};
    const [series]=graphData('decay',[{name:'Current',prediction}],{mode:2}).lines;
    assert.deepEqual(series.xs,[102,163]);
    assert.deepEqual(series.barSelected,[false,true]);
    assert.match(series.barLabels[1],/^163(?:\.0)? Hz · E3$/);
    assert.deepEqual(selectableModes(prediction).map(mode=>mode.index),[0,2]);
    assert.equal(nearestDecayMode(prediction,319).index,2);
});

test('The response uncertainty band is its own legend series with the response color', () => {
    const frequencies=[35,75],response={source:'combined',seatId:'s',levels:[-3,0],low:[-6,-1],high:[-2,1]};
    const data=graphData('response',[{name:'Current',prediction:{frequencies,responses:[response]}}],
        {seat:'s',source:'combined'});
    const [line,band]=data.lines;
    assert.equal(line.name,'Current');
    assert.deepEqual(line.ys,response.levels);
    assert.deepEqual(band.ys,[]);
    assert.deepEqual(band.low,response.low);
    assert.deepEqual(band.high,response.high);
    assert.equal(band.colorIndex,0);
    assert.ok(data.bandHelp.includes('responseBandHelp'));
});

test('Mounting labels follow the surface type and measure wall openings to their centers', () => {
    const project=createProject();
    setRoomGeometry(project,room=>{room.solids[0].tops[0].slope=65;});
    const fields=faceId=>mountingFields(project,{kind:'face',faces:[faceId]},{opening:true});
    assert.deepEqual(fields('room/roof0').map(([key,title])=>[key,title]),[['u','distanceFromSide'],['v','distanceFromEnd']]);
    assert.deepEqual(fields('room/wall0'),[['u','wallPosition'],['v','openingCenterHeight']]);
});

test('Treatment suggestions give the same mounting positions as the action steps', () => {
    const project=createProject(),[id]=addObject(project,'plan','panel','panel');
    const object=layoutObject(project,id);
    const placement={...attachPlacement(geometry(project),'face',['room/wall0'],vec(1.2,0,.7)),gap:.05};
    setObjectPlacement(project,'plan',id,placement);
    const lines=treatmentDetails(project,{object,placement});
    const actions=stepLines(project,[id]);
    assert.ok(lines.includes('wallPosition · 120.0 cm'));
    assert.ok(lines.includes('heightAboveFloor · 70.0 cm'));
    assert.ok(lines.every(line=>actions.includes(line)));
});

test('A sloped ceiling mount is measured from the end of its own ceiling plane', () => {
    const project=createProject({roof:'gable',width:4,depth:5,lowHeight:2.3,highHeight:3.2});
    const [id]=addObject(project,'plan','panel','panel'),object=layoutObject(project,id);
    const placement=attachPlacement(geometry(project),'face',['room/roof1'],vec(3,2.5,2.75));
    setObjectPlacement(project,'plan',id,placement);
    const offsets=new Map(mountingFields(project,placement).map(([key,,origin])=>[key,origin]));
    const slopeLength=Math.hypot(2,.9);
    near(placement.u,1.5*slopeLength);
    near(placement.u-offsets.get('u'),slopeLength/2);
    near(placement.v-offsets.get('v'),2.5);
    const lines=stepLines(project,[id]);
    assert.ok(lines.includes('distanceFromSide · 109.7 cm'));
    assert.ok(lines.includes('distanceFromEnd · 250.0 cm'));
    assert.ok(treatmentDetails(project,{object,placement}).every(line=>lines.includes(line)));
    near(project.plan[id].u,1.5*slopeLength);
});

test('Remounting a panel shows the destination coordinates even when their values match', () => {
    const project=createProject(),[id]=addObject(project,'current','panel','panel');
    const from=attachPlacement(geometry(project),'face',['room/wall0'],vec(1.2,0,.7));
    setObjectPlacement(project,'current',id,from);
    setObjectPlacement(project,'plan',id,{...from,v:.9});
    const sameWall=stepLines(project,[id]);
    assert.ok(sameWall.includes('heightAboveFloor · 70.0 cm → 90.0 cm'));
    assert.ok(sameWall.every(line=>!line.startsWith('wallPosition')));

    setObjectPlacement(project,'plan',id,{...from,faces:['room/wall2']});
    const remounted=stepLines(project,[id]);
    assert.ok(remounted.includes(faceName(project,'room/wall0')+' → '+faceName(project,'room/wall2')));
    assert.ok(remounted.includes('wallPosition · 120.0 cm'));
    assert.ok(remounted.includes('heightAboveFloor · 70.0 cm'));
});

test('Added room solids keep their specific shape name in the selection label', () => {
    const p=createProject();
    addSolid(p,'beam');
    const solidId=addSolid(p,'beam');
    assert.match(roomSelectionLabel(p,{kind:'solid',solidId},key=>key),/beam$/);
});

test('An interrupted edge stores its source coordinate across column edits and project export',()=>{
    const p=createProject(),column=addSolid(p,'column');
    const moveColumn=x=>changeRoomElement(p,{kind:'solid',solidId:column},{x,y:0});
    moveColumn(1.8);
    const g=geometry(p),faces=['room/floor','room/wall0'];
    const targets=attachmentTargets(g,'edge').filter(t=>faces.every(f=>t.faces.includes(f)));
    assert.deepEqual(targets.map(t=>Number(t.point.x.toFixed(2))).sort(),[.9,3.1]);
    const [id]=addObject(p,'current','trap','triangular');
    const trap=layoutObject(p,id);
    trap.height=.8;
    const mounts=targets.map(t=>attachPlacement(g,'edge',t.faces,t.point,{},trap.height)).sort((a,b)=>a.u-b.u);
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

test('Projects require all six importance weights in the range 0 to 100', () => {
    const project=createProject(),weights=project.optimization.weights;
    Object.assign(weights,{sweetSpot:100,bass:0,seats:12.5});
    assert.ok(validateProject(project));
    for(const value of [-1,101,NaN,'10']) {
        weights.sweetSpot=value;
        assert.equal(validateProject(project),false);
    }
    delete weights.sweetSpot;
    assert.equal(validateProject(project),false);
    delete project.optimization.weights;
    assert.equal(validateProject(project),false);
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
    const expected={flat:50,shed:60,gable:60,hip:57+1/3,attic:65};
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
    for(const [kind,volume] of [['beam',49.688],['stage',48.95]]) {
        const project=createProject();
        addSolid(project,kind);
        near(geometry(project).volume,volume);
        assert.equal(validateProject(project),true);
    }
});

test('Default speakers face the seat from the front wall and directional wall labels extend to adjoining spaces', () => {
    const project=createProject({connected:true}),g=geometry(project);
    const seat=pose(project,project.objects.find(o=>o.type==='seat').id);
    const speakers=['L','R'].map(channel=>pose(project,project.objects.find(o=>o.channel===channel).id));
    const plan=makeProjection('plan',g.bounds,600,400);
    const [left,right]=speakers.map(plan.project);
    assert.ok(left.x<right.x && left.y<plan.project(seat).y && right.y<plan.project(seat).y);
    near(speakers[0].y,5-.48);
    near(seat.y,5*.32);
    assert.ok(dot(seat.axes[1],sub(speakers[0],seat))>0);
    assert.ok(dot(speakers[0].axes[1],sub(seat,speakers[0]))>0);
    const labels=g.faces.filter(face=>face.id.includes('/wall')).map(face=>faceLabel(project,face.id,key=>key));
    for(const direction of ['Front','Back','Left','Right']) assert.ok(labels.some(name=>name.includes('wall'+direction)));
    assert.ok(labels.every(name=>/^\d+\. wall(?:Front|Back|Left|Right)(?: \d+)?$/.test(name)));
});

test('A selected corner trap fits against both mounting walls', () => {
    const p=createProject({width:4.5,depth:6,roof:'gable'}), g=geometry(p);
    const [id]=addObject(p,'plan','trap','triangular');
    const trap=Object.assign(layoutObject(p,id),{width:.6,depth:.45,height:1.2});
    for (const target of attachmentTargets(g,'edge').filter(t=>t.faces.every(id=>id.includes('wall')))) {
        p.plan[id]=attachPlacement(g,'edge',target.faces,target.point);
        const wp=pose(p,id,'plan'), corners=boxCorners(wp,trap);
        const body=objectFaces(trap,p.plan[id],wp,g).flatMap(face=>face.vertices);
        for(const vertex of body)assert.ok(corners.some(c=>distance(c,vertex)<1e-6));
        for(const face of g.faces)for(const c of corners)assert.ok(dot(sub(c,face.vertices[0]),face.normal)<1e-6);
    }
});

test('Doors start at floor level and a new subwoofer sits between the speakers near the front wall', () => {
    for(const roof of ['flat','gable']) {
        const p=createProject({width:4.5,depth:6,roof}), g=geometry(p);
        const selected=roomCommand(p,{kind:'wall',solidId:'room',id:'wall0'},'addOpening');
        const door=p.room.openings.find(o=>o.id===selected.id), face=g.faces.find(f=>f.id===door.faceId);
        near(face.frame.origin.z+(door.v-door.height/2)*face.frame.v.z,0);
        const selection={kind:'wall',solidId:'room',id:'wall0'};
        const windowSelection=roomCommand(p,selection,'addOpening',{type:'window'});
        const window=p.room.openings.find(o=>o.id===windowSelection.id);
        assert.equal(window.type,'window');
        near(window.v,dot(sub(face.center,face.frame.origin),face.frame.v));
        changeRoomElement(p,windowSelection,{v:1.68});
        changeRoomElement(p,windowSelection,{type:'door'});
        near(window.v,1.68);
        const [id]=addObject(p,'current','subwoofer'), wp=pose(p,id), speakers=p.objects.filter(o=>o.type==='speaker');
        assert.ok(speakers[0] && pose(p,speakers[0].id).x<wp.x && wp.x<pose(p,speakers[1].id).x);
        near(wp.y,pose(p,speakers[0].id).y);
        for(const c of boxCorners(wp,layoutObject(p,id)))assert.ok(containsAir(p.room.solids,c));
        p.optimization.symmetry=false;
        p.plan[speakers[0].id].x=.60;p.plan[speakers[1].id].x=1.65;
        const [planSub]=addObject(p,'plan','subwoofer');
        near(p.plan[planSub].x,(.60+1.65)/2);near(p.plan[planSub].y,wp.y);
    }
});

test('Roof direction rotates the slope planes and the adjoining space uses its entered dimensions', () => {
    for(const roof of ['shed','gable','attic']) {
        for(const roofDirection of ['parallelWall','perpendicularWall']) {
            const p=createProject({roof,roofDirection});
            const top=p.room.solids[0].tops[0];
            if(roofDirection==='parallelWall') {near(top.y1,top.y2);assert.notEqual(top.x1,top.x2);}
            else {near(top.x1,top.x2);assert.notEqual(top.y1,top.y2);}
            if(roof==='shed' && roofDirection==='parallelWall') near(top.y1,5);
            assert.ok(geometry(p).volume>0);
        }
    }
    const p=createProject({width:4,depth:5,height:3.1,lowHeight:2.3,connected:true,adjoiningWidth:2.3,adjoiningDepth:3.7});
    const wing=p.room.solids[1];
    near(wing.position.y,0);
    near(Math.max(...wing.vertices.map(v=>v.x)),2.3);
    near(Math.max(...wing.vertices.map(v=>v.y)),3.7);
    near(geometry(p).volume,(4*5+2.3*3.7)*3.1);
    near(p.room.openings[0].height,3.1*.9);
    assert.ok(geometry(p).faces.some(f=>f.id===p.room.openings[0].faceId));
});

test('Current follows unchanged placements while Plan edits and shared dimensions keep their ownership', () => {
    const p=createProject(),[left,right]=p.objects.filter(o=>o.type==='speaker'),seat=p.objects.find(o=>o.type==='seat');
    const start=structuredClone(p.current);
    moveObjects(p,'plan',[left.id],vec(0.25,0.2,0.1));
    assert.deepEqual(p.current,start);
    assert.deepEqual(p.plan[right.id],start[right.id]);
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

test('Restoring automatic stereo aim removes the Plan step and the edited speaker follows the next Current move',()=>{
    const p=createProject(),[left,right]=p.objects.filter(o=>o.type==='speaker');
    const initialYaw=pose(p,left.id).yaw;
    updateObject(p,'plan',left.id,{aim:'fixed'});
    near(pose(p,left.id,'plan').yaw,initialYaw);
    assert.equal(sameLayouts(p),false,'A fixed heading still has different behavior from automatic aim');
    setObjectPlacement(p,'plan',left.id,{...p.plan[left.id],aim:'fixed',yaw:35});
    near(pose(p,left.id,'plan').yaw,35);near(pose(p,right.id,'plan').yaw,pose(p,right.id).yaw);
    updateObject(p,'plan',left.id,{aim:'seat'});
    assert.ok(sameLayouts(p));near(pose(p,left.id,'plan').yaw,initialYaw);
    const beforeMove=p.current[left.id].y;
    moveObjects(p,'current',[left.id],vec(.1,.05));
    assert.deepEqual(p.plan,p.current);
    near(p.plan[left.id].y,beforeMove+.05);near(p.plan[right.id].y,beforeMove);
    setObjectPlacement(p,'plan',left.id,{...p.plan[left.id],aim:'fixed',yaw:35,pitch:7});
    updateObject(p,'plan',left.id,{aim:'seat'});
    assert.equal(sameLayouts(p),false);
    near(p.plan[left.id].pitch,7);near(p.plan[right.id].pitch,0);
    near(p.current[left.id].pitch,0);
});

test('Automatic aims preserve independent offsets, follow the seat, and survive saving and importing',()=>{
    const project=createProject(),[left,right]=project.objects.filter(o=>o.type==='speaker');
    const seat=mainSeat(project,'current');
    setObjectPlacement(project,'current',left.id,{...project.current[left.id],yaw:35});
    assert.equal(project.current[left.id].aim??left.aim,'seat');
    near(project.current[left.id].yaw,35);
    near(project.current[right.id].yaw,0);
    moveObjects(project,'current',[seat.id],vec(.2,.05));
    const neutral=structuredClone(project);
    neutral.current[left.id].yaw=neutral.current[right.id].yaw=0;
    const offset=(actual,base)=>(actual-base+540)%360-180;
    near(offset(pose(project,left.id).yaw,pose(neutral,left.id).yaw),35);
    near(offset(pose(project,right.id).yaw,pose(neutral,right.id).yaw),0);
    const data=new Map(),store=new ProjectStore({getItem:k=>data.get(k),setItem:(k,v)=>data.set(k,v)});
    store.save(project);
    for(const restored of [store.load(project.id),store.import(store.export(project))]){
        near(restored.current[left.id].yaw,35);
        near(restored.current[right.id].yaw,0);
        assert.ok(sameLayouts(restored));
    }
});

test('Group moves include sofa occupants and preserve independent speaker positions and angles', () => {
    const p=createProject(),[left,right]=p.objects.filter(o=>o.type==='speaker'),seat=p.objects.find(o=>o.type==='seat'),
        sofa=p.objects.find(o=>o.subtype==='sofa');
    const before=structuredClone(p.plan);
    moveObjects(p,'plan',[sofa.id,seat.id],vec(0.13,0.2));
    near(p.plan[seat.id].x,before[seat.id].x+0.13);
    moveObjects(p,'plan',[left.id,right.id],vec(0.3,0.1,0.2));
    for(const o of [left,right]) {
        near(p.plan[o.id].x,before[o.id].x+0.3);
        near(p.plan[o.id].y,before[o.id].y+0.1);
    }
    const all=structuredClone(p.plan);
    moveObjects(p,'plan',Object.keys(all),vec(0.12,0.2));
    for(const id of Object.keys(all)) {near(p.plan[id].x,all[id].x+0.12);near(p.plan[id].y,all[id].y+0.2);}
    const stationary=structuredClone(p.plan[right.id]);
    moveObjects(p,'plan',[left.id],vec(.1,-.3));
    setObjectPlacement(p,'plan',left.id,{...p.plan[left.id],aim:'fixed',yaw:17,pitch:14});
    assert.deepEqual(p.plan[right.id],stationary);
    near(p.plan[left.id].y,stationary.y-.3);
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

test('Seat perspective keeps homogeneous coordinates linear across the eye and clips lines at its near plane', () => {
    const bounds={min:vec(),max:vec(4,5,2.5)},eye=vec(2,1,1),target=vec(2,4,1);
    const projection=makeProjection('3d',bounds,800,500,{seatView:{eye,target}});
    const ahead=vec(3,1.6,1.5),behind=vec(3,.6,1.5);
    const beforeClip=projection.clipCoordinates(behind),afterClip=projection.clipCoordinates(ahead);
    const midpointClip=projection.clipCoordinates(mix(behind,ahead,.5));
    assert.ok(beforeClip[3]<0 && afterClip[3]>0);
    for(let i=0;i<4;i++)near(midpointClip[i],(beforeClip[i]+afterClip[i])/2);
    assert.equal(projection.inFront(behind),false);
    assert.equal(projection.inFront(ahead),true);
    const [crossing,end]=projection.clipSegment(behind,ahead);
    assert.deepEqual(end,ahead);
    const {origin,normal}=projection.nearPlane;
    near(dot(sub(crossing,origin),normal),0);
    const [x,y,z,w]=projection.clipCoordinates(crossing),screen=projection.project(crossing);
    near(z,-w);
    near(screen.x,(x/w+1)*projection.width/2);
    near(screen.y,(1-y/w)*projection.height/2);
    assert.equal(projection.clipSegment(behind,eye),null);
});

test('Local-axis resizing keeps the opposite face or center fixed, snaps return guide geometry, and measured walls round trip', () => {
    const object={width:1,depth:0.5,height:0.8},wp={...vec(1,2,0.4),axes:axesFor(32,19,12)};
    const corner={...wp,axes:[vec(1),vec(.5,Math.sqrt(.75)),axisZ]};
    for(const grid of [0,.1]){
        const {patch}=resizeBox(object,corner,[0,1],[1,1],scale(corner.axes[0],.18),false,false,grid);
        near(patch.width,object.width+(grid ? 0.2 : 0.18));near(patch.depth,object.depth);
    }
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
    assert.equal(snapTranslation({...snap,grid:0}).guides.length,2);
    nearPoint(add(wp,snapTranslation(snap).delta),vec(1.2,2,.5));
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
    assert.equal(imported.name,p.name+' (2)');
    assert.deepEqual(imported.plan,p.plan);
    const bad=structuredClone(p);bad.room.solids[0].vertices=[];assert.throws(()=>store.import(JSON.stringify(bad)));
    assert.throws(()=>store.save(bad));assert.deepEqual(store.load(p.id),p);
    assert.equal(store.list().length,2);store.remove(imported.id);assert.equal(store.list().length,1);
});

test('Inactive placements remain editable and persist across history and storage while Plan uses their scene state', () => {
    const project=createProject();
    const [cabinetId]=addObject(project,'current','furniture','cabinet');
    const [spareSeatId]=addObject(project,'current','seat','seat');
    const session=new RoomSession(project);
    const speaker=project.objects.find(o=>o.type==='speaker'), primary=mainSeat(project,'plan');
    setActive(project,'plan',speaker.id,false);
    setActive(project,'plan',primary.id,false);
    assert.ok(isActive(project.plan[speaker.id]) && isActive(project.plan[primary.id]));
    const alternate=structuredClone(project);
    alternate.plan[primary.id].off=true;
    alternate.plan[speaker.id].off=true;
    assert.equal(mainSeat(alternate,'plan').id,spareSeatId);
    assert.ok(!canDisable(alternate,'plan',layoutObject(alternate,spareSeatId)));
    setActive(alternate,'plan',speaker.id,true);
    setActive(alternate,'plan',primary.id,true);
    assert.ok(isActive(alternate.plan[speaker.id]) && mainSeat(alternate,'plan').id===primary.id);
    const initialKey=modeKey(project,'plan');
    session.edit(p=>setActive(p,'plan',cabinetId,false));
    assert.ok(!activeObjects(session.project,'plan').some(o=>o.id===cabinetId));
    assert.notEqual(modeKey(session.project,'plan'),initialKey);
    assert.ok(!acousticSolids(session.project,'plan').some(solid=>solid.id===cabinetId));
    assert.match(stepLines(session.project,[cabinetId])[0],/^remove ·/);
    session.edit(p=>moveObjects(p,'plan',[cabinetId],vec(.1)));
    assert.ok(!isActive(session.project.plan[cabinetId]));
    session.undo();
    session.undo();
    assert.ok(isActive(session.project.plan[cabinetId]));
    session.redo();
    session.edit(p=>finishSteps(p,[cabinetId],'complete'));
    assert.ok(!isActive(session.project.current[cabinetId]));
    assert.ok(sameLayouts(session.project));
    assert.deepEqual(stepLines(session.project,[cabinetId]),[]);
    session.edit(p=>moveObjects(p,'plan',[cabinetId],vec(.2)));
    assert.ok(sameLayouts(session.project));
    const data=new Map(),store=new ProjectStore({getItem:k=>data.get(k),setItem:(k,v)=>data.set(k,v)});
    store.save(session.project);
    const restored=store.load(project.id);
    assert.ok(restored.plan[cabinetId] && !isActive(restored.plan[cabinetId]));
    setActive(restored,'plan',cabinetId,true);
    assert.match(stepLines(restored,[cabinetId])[0],/^add ·/);
});

test('The shared collision rule ignores rugs, sofa seating and inactive objects', () => {
    const project=createProject(),g=geometry(project);
    const object={id:'a',type:'speaker',width:.4,depth:.4,height:.4,placement:{kind:'free'},
        pose:{...vec(2,2,.1),axes:axesFor()}};
    const other={...object,id:'b',type:'furniture'};
    assert.ok(collides(object,other,g));
    assert.ok(!collides(object,{...other,type:'rug'},g));
    assert.ok(!collides(object,{...other,placement:{kind:'free',off:true}},g));
    assert.ok(!collides({...object,type:'seat'},{...other,subtype:'sofa'},g));
});

test('Disabling a secondary Current seat preserves it when it is the main seat in Plan',()=>{
    const project=createProject(),primary=mainSeat(project,'current');
    const [secondaryId]=addObject(project,'current','seat','seat');
    setPlacement(project,'plan',primary.id,null);
    assert.equal(mainSeat(project,'plan').id,secondaryId);
    assert.deepEqual(project.current[secondaryId],project.plan[secondaryId]);
    setActive(project,'current',secondaryId,false);
    assert.ok(!isActive(project.current[secondaryId]));
    assert.equal(mainSeat(project,'plan').id,secondaryId);
    setActive(project,'current',secondaryId,true);
    assert.deepEqual(project.current[secondaryId],project.plan[secondaryId]);
    setActive(project,'plan',secondaryId,false);
    assert.ok(isActive(project.plan[secondaryId]));
});

test('Completing a step stores its predicted score and summary, and Undo also removes the record',()=>{
    const project=createProject(),[id]=addObject(project,'plan','panel','panel');
    const session=new RoomSession(project),data=new Map();
    const store=new ProjectStore({getItem:key=>data.get(key),setItem:(key,value)=>data.set(key,value)});
    session.edit(p=>finishSteps(p,[id],'done',{}, {before:59.5,after:65.4}));
    const [step]=session.project.completedSteps;
    assert.ok(Number.isFinite(Date.parse(step.date)));
    assert.deepEqual(step.summary,[{action:'add',type:'panel',subtype:'panel'}]);
    assert.deepEqual([step.before,step.after,step.estimated],[59.5,65.4,false]);
    store.save(session.project);
    assert.deepEqual(store.load(project.id).completedSteps,[step]);
    session.undo();
    assert.equal(session.project.current[id],undefined);
    assert.equal(session.project.completedSteps?.length??0,0);
    session.edit(p=>finishSteps(p,[id],'skip'));
    assert.equal(session.project.completedSteps?.length??0,0);
});

test('An actual position outside a trap’s fitting edge rejects the entire completion',()=>{
    const project=createProject(),[panel]=addObject(project,'plan','panel');
    const [trap]=addObject(project,'current','trap','triangular');
    const mount=project.plan[trap],frame=supportFrame(geometry(project),'edge',mount.faces);
    const prior=structuredClone(project);
    const actual={...mount,u:frame.ranges[0].max-.05};
    const done=finishSteps(project,[panel,trap],'done',{[trap]:actual},{before:55,after:60});
    assert.equal(done,false);
    assert.deepEqual(project,prior);
    assert.ok(validateProject(project));
});

test('Plan displays absorption guidance for a room with no placement steps', async () => {
    const project=createProject({type:'dedicated',roof:'gable',width:4.5,depth:6});
    assert.ok(sameLayouts(project));
    assert.equal(absorptionPanelCount(3.4),5);
    assert.equal(absorptionPanelCount(3.4,{type:'panel',subtype:'panel',width:1.2,height:1.2}),3);
    assert.equal(absorptionPanelCount(0),0);

    const createElement=()=>({children:[],append(...nodes){this.children.push(...nodes);},addEventListener(){}});
    const host=createElement(), document={createElement,querySelectorAll:()=>[]};
    const translations=await readFile(new URL('../../features/room-tuning/locales/en.json5',import.meta.url),'utf8');
    const labels=JSON.parse(translations);
    await withGlobals({document,window:{electronAPI:{loadConfig:async()=>({success:true,config:{language:'en'}})}},
        fetch:async()=>({ok:true,text:async()=>translations})},async()=>{
        await initI18n();
        planPanel(host,new RoomSession(project),null,{absorptionShortfall:3.4});
        assert.ok(host.children.some(node=>node.textContent===labels.absorptionPanelCount.replace('{count}','5')));
        assert.ok(host.children.some(node=>node.textContent===labels.noSteps));
    });
});
