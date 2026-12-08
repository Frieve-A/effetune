import { addObject, addSolid, changeRoomElement, mountKind, moveObjects, rebuildRoom, removeObjects, roomCommand,
    roomGeometry, seatsOnSofa, setObjectPlacement, solidDimensions, updateObject } from './model.js';
import { applyWallDistances, attachPlacement, attachmentTargets, boxCorners, detachPlacement, edgeFragment, wallReferences, worldPose } from './placement.js';
import { dot, sub } from './geometry.js';
import { faceLabel, roomSelectionLabel } from './face-labels.js';
import { actions, button, check, element, label, lengthField, number, objectName, select, wizard } from './controls.js';

const materials=['materialDefault','concrete','plaster','wood','plywood','glass','carpet'];
const categories={speaker:['pair'],subwoofer:['subwoofer'],seat:['seat'],furniture:['sofa','table','bookshelf','cabinet'],
    curtain:['thick','thin'],rug:['rug'],panel:['panel'],trap:['triangular','trihedral','membrane'],diffuser:['diffuser'],exclusion:['exclusion']};
const subtypeLabel=key=>label(({pair:'speakerPair',main:'mainSeat'})[key] || key);
export function faceName(project,id) {
    return faceLabel(project,id,label);
}

export function wallMeasurements(project,layout,obj,referenceIds) {
    const geom=roomGeometry(project.room), pose=worldPose(project,obj,project[layout][obj.id],geom,layout);
    if (!pose) return [];
    const corners=boxCorners(pose,obj);
    let refs=wallReferences(geom,pose);
    if(referenceIds) refs=referenceIds.map(id=>{
        const f=geom.faces.find(face=>face.id===id);
        return f && {faceId:id,origin:f.vertices[0],normal:{x:-f.normal.x,y:-f.normal.y,z:-f.normal.z}};
    }).filter(Boolean);
    return refs.map(ref=>({...ref, clearance: Math.min(...corners.map(pt=>dot(sub(pt,ref.origin),ref.normal))),
        centerDistance:dot(sub(pose,ref.origin),ref.normal)}));
}
export function placeByWalls(project,layout,obj,refs,values) {
    const before=project[layout][obj.id], geometry=roomGeometry(project.room);
    const pose=worldPose(project,obj,before,geometry,layout);
    const at=applyWallDistances(refs, values.map((v,i)=>v+refs[i].centerDistance-refs[i].clearance),pose);
    return {...before,x:at.x,y:at.y};
}
function addChoice(host,title,items,selectItem) {
    let current=items[0][0];
    select(host,label(title),items,current,v=>{current=v;});
    actions(host,button('add',()=>selectItem(current)));
}
function angleField(host,key,value,change) {
    number(host,label(key)+' (°)',value,change,{min:-180,max:180,step:1,slider:true});
}
export function updateUnitConstraint(project,layout,obj,key,value) {
    const placed=project.objects.filter(o=>project[layout][o.id]);
    const sofa=obj.subtype==='sofa'?obj:obj.type==='seat'&&placed.find(o=>o.subtype==='sofa'&&seatsOnSofa(project,layout,o).includes(obj));
    const members=sofa?[sofa,...seatsOnSofa(project,layout,sofa)]:
        obj.pairId&&project.optimization.symmetry?placed.filter(o=>o.pairId===obj.pairId):[obj];
    const base=project[layout][obj.id],settings={mobility:obj.mobility,varyHeight:obj.varyHeight,minHeight:obj.minHeight,maxHeight:obj.maxHeight,[key]:value};
    for(const member of members){
        const placement=project[layout][member.id],offset=placement.kind==='free'&&base.kind==='free'?placement.z-base.z:0;
        Object.assign(member,settings,{minHeight:Math.max(0,settings.minHeight+offset),maxHeight:Math.max(0,settings.maxHeight+offset)});
    }
}
export function mobilityControls(host,session,obj,layout=session.layout) {
    const change=(key,value)=>session.edit(p=>updateUnitConstraint(p,layout,obj,key,value));
    select(host,label('mobility'),['fixed','limited','free'],obj.mobility,value=>change('mobility',value));
    if(obj.mobility!=='fixed' && session.project[layout][obj.id]?.kind==='free') {
        check(host,label('varyHeight'),obj.varyHeight,value=>change('varyHeight',value));
        if(obj.varyHeight) for(const key of ['minHeight','maxHeight']) lengthField(host,session.project,key,obj[key],
            v=>change(key,v),{min:key==='maxHeight'?obj.minHeight:0,max:key==='minHeight'?obj.maxHeight:20});
    }
}

export function roomPanel(host,session,{measure,shared,invalid}) {
    const p=session.project,r=p.room;
    const edit=fn=>{
        try{session.edit(fn);shared();return true;}
        catch(error){if(!(error instanceof RangeError))throw error;invalid(error);return false;}
    };
    const update=(key,v)=>edit(p=>{p.room[key]=v;});
    select(host,label('roomType'),['living','dedicated'],r.type,v=>update('type',v));
    actions(host,button('rebuild',()=>wizard(p,options=>edit(p=>rebuildRoom(p,options)))));
    select(host,label('construction'),['unknown','light','masonry'],r.construction,v=>update('construction',v));
    select(host,label('clutter'),['low','normal','high'],r.clutter,v=>update('clutter',v));
    select(host,label('unit'),['cm','in'],p.unit,v=>session.edit(p=>{p.unit=v;}));
    actions(host,measure());
    if(p.calibration) host.append(element('p',label('calibrated'),'hint'));
    host.append(element('h2',label('shapes')));
    const list=element('div',null,'object-list'); host.append(list);
    r.solids.forEach(s=>{
        const selection={kind:'solid',solidId:s.id,id:s.id};
        const item=button(s.role,()=>session.setRoomSelection(selection));
        item.textContent=roomSelectionLabel(p,selection,label);
        item.classList.toggle('active',session.roomSelection?.solidId===s.id); list.append(item);
    });
    for(const [title,kinds] of [['addAir',['air','recess','coffer','dormer']],['addSolid',['solid','beam','column','stage','soffit']]]) {
        addChoice(host,title,kinds.map(k=>[k,label(k)]),kind=>{
            let id;if(edit(p=>{id=addSolid(p,kind);}))session.setRoomSelection({kind:'solid',solidId:id,id});
        });
    }
    const sel=session.roomSelection;
    const solid=r.solids.find(s=>s.id===sel?.solidId);
    if(!solid) return;
    host.append(element('h2',label('inspector')+' · '+roomSelectionLabel(p,sel,label)));
    const write=(key,v)=>edit(p=>changeRoomElement(p,sel,{[key]:v}));
    const length=(key,value,positive=false)=>lengthField(host,p,key,value,v=>write(key,v),positive?{min:.01}:{});
    const command=cmd=>{
        let next;if(edit(p=>{next=roomCommand(p,sel,cmd);}))session.setRoomSelection(next || null);
    };
    const material=faceId=>select(host,label('material'),materials,r.materials[faceId] || 'materialDefault',v=>edit(p=>{
        if(v==='materialDefault') delete p.room.materials[faceId];else p.room.materials[faceId]=v;
    }));
    if(sel.kind==='solid') {
        for(const key of ['x','y','z']) length(key,solid.position[key]);
        for(const [key,v] of Object.entries(solidDimensions(solid))) length(key,v,true);
        for(const [key,axis] of [['yaw','z'],['pitch','x'],['roll','y']]) angleField(host,key,solid.rotation[axis],v=>write(key,v));
        material(solid.id+'/floor');
        actions(host,button('addOpening',()=>command('addOpening')));
        const parts=[...solid.vertices.flatMap(v=>[['wall',v.edgeId],['vertex',v.id]]),
            ...solid.tops.map(t=>['top',t.id]),
            ...r.openings.filter(o=>o.faceId.startsWith(solid.id+'/')).map(o=>['opening',o.id])];
        const options=parts.map(([kind,id])=>[kind+':'+id,roomSelectionLabel(p,{kind,id,solidId:solid.id},label)]);
        select(host,label('inspector'),[['','—'],...options],'',value=>{
            const [kind,id]=value.split(':'); if(kind)session.setRoomSelection({kind,id,solidId:solid.id});
        });
    } else if(sel.kind==='vertex') {
        const v=solid.vertices.find(v=>v.id===sel.id); if(v) for(const key of ['x','y'])length(key,v[key]);
    } else if(sel.kind==='wall') {
        const idx=solid.vertices.findIndex(v=>v.edgeId===sel.id);
        if(idx>=0) {
            const a=solid.vertices[idx],b=solid.vertices[(idx+1)%solid.vertices.length];
            length('offset',0);length('length',Math.hypot(a.x-b.x,a.y-b.y),true);
        }
        material(solid.id+'/'+sel.id);
        actions(host,button('insertVertex',()=>command('insertVertex')),button('addOpening',()=>command('addOpening')));
    } else if(sel.kind==='top'||sel.kind==='ridge') {
        const top=solid.tops.find(t=>t.id===sel.id);
        if(top) {
            length('height',sel.kind==='ridge' ? sel.point?.z ?? top.height : top.height,true);
            if(sel.kind==='top') {
                for(const key of ['x1','y1','x2','y2']) length(key,top[key]);
                angleField(host,'slope',top.slope,v=>write('slope',v));
                material(solid.id+'/'+top.id);
                actions(host,button('addTop',()=>command('addTop')),button('addOpening',()=>command('addOpening')));
            }
        }
    } else if(sel.kind==='opening') {
        const o=r.openings.find(o=>o.id===sel.id);
        if(o) {
            select(host,label('type'),['door','window','open'],o.type,v=>write('type',v));
            for(const key of ['u','v','width','height']) length(key,o[key],key==='width'||key==='height');
        }
    }
    if(['solid','top','opening','vertex'].includes(sel.kind)) actions(host,button('delete',()=>command('delete'),{
        disabled:(sel.kind==='solid'&&solid.role==='air'&&r.solids.filter(s=>s.role==='air').length===1)||
        (sel.kind==='top'&&solid.tops.length===1)||(sel.kind==='vertex'&&solid.vertices.length<=3)}));
}

export function layoutPanel(host,session,{shared}) {
    const p=session.project, layout=session.layout;
    addChoice(host,'add',Object.entries(categories).flatMap(([k,types])=>types.map(a=>[k+':'+a,subtypeLabel(a)])),choice=>{
        const [type,subtype]=choice.split(':');let ids;
        session.edit(p=>{ids=addObject(p,layout,type,subtype);});session.setSelection(ids);
    });
    if(session.selection.length===1) {
        const obj=p.objects.find(o=>o.id===session.selection[0]);
        if(obj && p[layout][obj.id]) objectInspector(host,session,obj,shared);
    } else if(session.selection.length)host.append(element('h2',label('selected',{count:session.selection.length})));
    host.append(element('h2',label('objects')));
    const list=element('div',null,'object-list');host.append(list);
    for(const obj of p.objects.filter(o=>p[layout][o.id])) {
        const item=button(obj.type,event=>session.setSelection(event.shiftKey?
            session.selection.includes(obj.id)?session.selection.filter(id=>id!==obj.id):[...session.selection,obj.id]:[obj.id]));
        item.classList.toggle('active',session.selection.includes(obj.id));item.textContent=objectName(p,obj);list.append(item);
    }
    if(session.selection.length) actions(host,button('delete',()=>session.edit(p=>removeObjects(p,layout,session.selection))));
}
function objectInspector(host,session,obj,shared) {
    const p=session.project, layout=session.layout, geometry=roomGeometry(p.room), place=p[layout][obj.id];
    const pose=worldPose(p,obj,place,geometry,layout);
    host.append(element('h2',objectName(p,obj)));
    const change=next=>session.edit(p=>setObjectPlacement(p,layout,obj.id,next));
    const update=(key,v)=>{session.edit(p=>updateObject(p,layout,obj.id,{[key]:v}));shared();};
    const subtype=categories[obj.type];
    if(subtype.length>1)select(host,label('type'),subtype.map(k=>[k,subtypeLabel(k)]),obj.subtype,v=>update('subtype',v));
    if(obj.type!=='seat')for(const key of ['width','depth','height'])lengthField(host,p,key,obj[key],v=>update(key,v),{min:.01,max:25});
    if(place.kind==='free') {
        for(const key of ['x','y','z'])lengthField(host,p,key,place[key],v=>session.edit(p=>moveObjects(p,layout,[obj.id],
            {x:0,y:0,z:0,[key]:v-place[key]},geometry)));
        const aim=place.aim??obj.aim;
        if(obj.type==='speaker')select(host,label('aim'),[['seat',label('aimSeat')],['fixed',label('fixedAngle')]],aim,v=>
            session.edit(p=>updateObject(p,layout,obj.id,{aim:v})));
        angleField(host,'yaw',pose.yaw,v=>session.edit(p=>{
            if(aim==='seat')updateObject(p,layout,obj.id,{aim:'fixed'});
            setObjectPlacement(p,layout,obj.id,{...place,yaw:v,...(obj.type==='speaker'?{aim:'fixed'}:{})});
        }));
        if(obj.type==='speaker' || mountKind(obj.type,obj.subtype)!=='free')angleField(host,'pitch',place.pitch,v=>change({...place,pitch:v}));
        if(mountKind(obj.type,obj.subtype)!=='free')angleField(host,'roll',place.roll,v=>change({...place,roll:v}));
        const refs=wallMeasurements(p,layout,obj);
        refs.forEach((ref,i)=>lengthField(host,p,faceName(p,ref.faceId),ref.clearance,v=>{
            const next=placeByWalls(p,layout,obj,refs,refs.map((r,j)=>i===j?v:r.clearance));
            session.edit(p=>moveObjects(p,layout,[obj.id],{x:next.x-place.x,y:next.y-place.y,z:0},geometry));
        }));
    } else {
        for(const key of (place.kind==='face'?['u','v','gap']:place.kind==='edge'?['u']:[])) {
            lengthField(host,p,key,place[key],v=>change({...place,[key]:v}));
        }
        if(place.kind==='face') angleField(host,'angle',place.angle,v=>change({...place,angle:v}));
    }
    const kind=mountKind(obj.type,obj.subtype);
    if(kind!=='free') {
        const targets=attachmentTargets(geometry,kind),key=faces=>faces.toSorted().join('|');
        const fragment=place.kind==='edge'?edgeFragment(geometry,place.faces,place.u):null;
        const atMidpoint=t=>fragment&&['x','y','z'].every(k=>Math.abs(t.point[k]-(fragment.a[k]+fragment.b[k])/2)<1e-6);
        const selected=targets.findIndex(t=>place.faces&&key(place.faces)===key(t.faces)&&(!fragment||atMidpoint(t)));
        const names=targets.map(target=>target.faces.map(f=>faceName(p,f)).join(' / '));
        const options=targets.map((_,i)=>[String(i),names.indexOf(names[i])===names.lastIndexOf(names[i])?names[i]:
            names[i]+' ('+names.slice(0,i+1).filter(name=>name===names[i]).length+')']);
        select(host,label('faces'),[['',label('freePlacement')],...options],selected<0?'':String(selected),v=>{
                const target=v===''?null:targets[Number(v)];
                const next=target?attachPlacement(geometry,kind,target.faces,target.point,place):detachPlacement(obj,pose,geometry);
                if(next)change(next);
            });
    }
    mobilityControls(host,session,obj);
}
