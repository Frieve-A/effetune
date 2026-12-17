import { addObject, addSolid, changeRoomElement, mountKind, moveObjects, placeByWalls, rebuildRoom, removeObjects, roomCommand,
    roomGeometry, seatsOnSofa, setActive, setObjectPlacement, solidDimensions, updateObject, wallMeasurements } from './model.js';
import { attachPlacement, attachmentTargets, canDisable, detachPlacement, edgeFragment, isActive,
    LIMITED_TRAVEL, rotatedPlacement, worldPose } from './placement.js';
import { dot,sub } from './geometry.js';
import { faceLabel, roomSelectionLabel } from './face-labels.js';
import { choices, actions, button, check, element, label, lengthField, number, objectName, select, wizard } from './controls.js';
import { displayText } from './display-values.js';
import { speakerRadiations, subwooferDelayMax, subwooferGainMax } from './validation.js';

const materials=['materialDefault','concrete','brick','plaster','wood','plywood','glass','tile','carpet'];
const groups={
    equipment:{speaker:['pair'],subwoofer:['subwoofer'],furniture:['stand','rack','tv','tvStand']},
    seating:{seat:['seat'],furniture:['sofa','chair','bench','bed','cushion']},
    furniture:{furniture:['table','desk','bookshelf','cabinet','partition']},
    acousticItems:{panel:['panel','freestanding','reflector','hybrid'],diffuser:['diffuser','skyline'],
        trap:['triangular','trihedral','membrane']},
    coverings:{curtain:['thick','thin','blind'],rug:['rug','tatami']},
    exclusion:{exclusion:['exclusion']}
};
const catalog=Object.entries(groups).flatMap(([group,types])=>Object.entries(types).flatMap(([type,subtypes])=>
    subtypes.map(subtype=>({group,type,subtype,id:type+':'+subtype}))));
const subtypeLabel=key=>label(({pair:'speakerPair',main:'mainSeat'})[key] || key);
export function faceName(project,id) {
    return faceLabel(project,id,label);
}

export { placeByWalls,wallMeasurements } from './model.js';
const addChoices=new Map();
function addChoice(host,title,items,selectItem) {
    const previous=addChoices.get(title),current=items.some(([id])=>id===previous)?previous:items[0][0];
    const input=select(host,label(title),items,current,v=>addChoices.set(title,v));
    actions(host,button('add',()=>selectItem(input.value)));
}
function angleField(host,key,value,change) {
    number(host,label(key)+' (°)',value,change,{min:-180,max:180,quantity:'angle',slider:true});
}
export function mountingFields(project, placement, {geometry = roomGeometry(project.room), opening = false} = {}) {
    if (placement.kind === 'edge') {
        const frame = edgeFragment(geometry, placement.faces, placement.u);
        const vertical = frame && Math.abs(frame.b.z - frame.a.z) > .99 * Math.hypot(
            frame.b.x - frame.a.x, frame.b.y - frame.a.y, frame.b.z - frame.a.z);
        return [['u', vertical ? 'heightAlongEdge' : 'distanceAlongEdge']];
    }
    if (placement.kind !== 'face') return [];
    const [solidId,faceId]=placement.faces[0].split('/');
    const solid=project.room.solids.find(item=>item.id===solidId);
    const wall=solid?.vertices.some(vertex=>vertex.edgeId===faceId);
    const fields=wall?[['u','wallPosition'],['v',opening?'openingCenterHeight':'heightAboveFloor']]:
        [['u','distanceFromSide'],['v','distanceFromEnd']];
    if(!wall){
        // Measure from the exposed surface's edges while keeping its original coordinates for placement.
        const faces=geometry.faces.filter(face=>face.id===placement.faces[0]);
        const frame=faces[0]?.frame;
        if(frame){
            const vertices=faces.flatMap(face=>face.vertices);
            for(const field of fields){
                const axis=frame[field[0]];
                field.push(Math.min(...vertices.map(vertex=>dot(sub(vertex,frame.origin),axis))));
            }
        }
    }
    if(!opening)fields.push(['gap','gap']);
    return fields;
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
    const inches=session.project.unit==='in',range=inches?displayText('length',LIMITED_TRAVEL/.0254)+' in':LIMITED_TRAVEL*100+' cm';
    select(host,label('mobility'),['fixed',['limited',label('limited')+' (±'+range+')'],'free'],obj.mobility,value=>change('mobility',value));
    if(obj.mobility!=='fixed' && session.project[layout][obj.id]?.kind==='free') {
        check(host,label('varyHeight'),obj.varyHeight,value=>change('varyHeight',value));
        if(obj.varyHeight) for(const key of ['minHeight','maxHeight']) lengthField(host,session.project,key,obj[key],
            v=>change(key,v),{min:key==='maxHeight'?obj.minHeight:0,max:key==='minHeight'?obj.maxHeight:20});
    }
}

function bindListHover(row,session,target) {
    const hover=(event,value)=>{
        if(event.pointerType!=='mouse')return;
        session.listHover=value;
        session.notify('listHover');
    };
    row.onpointerenter=event=>hover(event,target);
    row.onpointerleave=row.onpointercancel=event=>hover(event,null);
}

export function roomPanel(host,session,{shared,invalid}) {
    const p=session.project,r=p.room;
    const edit=fn=>{
        try{session.edit(fn);shared();return true;}
        catch(error){if(!(error instanceof RangeError))throw error;invalid(error);return false;}
    };
    const update=(key,v)=>edit(p=>{p.room[key]=v;});
    select(host,label('roomType'),['living','dedicated'],r.type,v=>update('type',v),{help:'roomUseHelp'});
    actions(host,button('rebuild',()=>wizard(p,options=>edit(p=>rebuildRoom(p,options)))));
    select(host,label('construction'),['unknown','light','masonry'],r.construction,v=>update('construction',v));
    select(host,label('clutter'),['low','normal','high'],r.clutter,v=>update('clutter',v),{help:'clutterHelp'});
    select(host,label('unit'),['cm','in'],p.unit,v=>session.edit(p=>{p.unit=v;}));
    if(p.calibration) host.append(element('p',label('calibrated'),'hint'));
    host.append(element('h2',label('shapes')));
    const list=element('div',null,'object-list'); host.append(list);
    r.solids.forEach(s=>{
        const selection={kind:'solid',solidId:s.id,id:s.id};
        const item=button(s.role,()=>session.setRoomSelection(selection));
        item.textContent=roomSelectionLabel(p,selection,label);
        bindListHover(item,session,selection);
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
    const command=(cmd,options)=>{
        let next;if(edit(p=>{next=roomCommand(p,sel,cmd,options);}))session.setRoomSelection(next || null);
    };
    const openingTypes=['door','window','open'];
    const addOpening=wall=>addChoice(host,'addOpening',openingTypes.map(key=>[key,label(key)]),type=>
        command('addOpening',{type,wallId:wall?.value}));
    const material=(faceId,title='material')=>select(host,label(title),materials,r.materials[faceId] || 'materialDefault',v=>edit(p=>{
        if(v==='materialDefault') delete p.room.materials[faceId];else p.room.materials[faceId]=v;
    }));
    if(sel.kind==='solid') {
        for(const key of ['x','y','z']) length(key,solid.position[key]);
        for(const [key,v] of Object.entries(solidDimensions(solid))) length(key,v,true);
        const rotation=element('details',null,'room-rotation');
        rotation.open=Object.values(solid.rotation).some(value=>value!==0);
        rotation.append(element('summary',label('roomRotation')));
        for(const [key,axis] of [['yaw','z'],['pitch','x'],['roll','y']])angleField(rotation,key,solid.rotation[axis],v=>write(key,v));
        host.append(rotation);
        material(solid.id+'/floor','floorMaterial');
        if(solid.role==='air'){
            const exposed=new Set(roomGeometry(r).faces.map(f=>f.id));
            const walls=solid.vertices.map(v=>v.edgeId).filter(id=>exposed.has(solid.id+'/'+id));
            if(walls.length){
                const wall=select(host,label('openingWall'),walls.map(id=>[id,faceName(p,solid.id+'/'+id)]),walls[0],()=>{});
                addOpening(wall);
            }
        }else addOpening();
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
        actions(host,button('insertVertex',()=>command('insertVertex')));addOpening();
    } else if(sel.kind==='top'||sel.kind==='ridge') {
        const top=solid.tops.find(t=>t.id===sel.id);
        if(top) {
            length('height',sel.kind==='ridge' ? sel.point?.z ?? top.height : top.height,true);
            if(sel.kind==='top') {
                for(const key of ['x1','y1','x2','y2']) length(key,top[key]);
                angleField(host,'slope',top.slope,v=>write('slope',v));
                material(solid.id+'/'+top.id);
                actions(host,button('addTop',()=>command('addTop')));addOpening();
            }
        }
    } else if(sel.kind==='opening') {
        const o=r.openings.find(o=>o.id===sel.id);
        if(o) {
            select(host,label('type'),openingTypes,o.type,v=>write('type',v));
            const fields=mountingFields(p,{kind:'face',faces:[o.faceId]},{opening:true});
            for(const [key,title,origin=0] of fields)lengthField(host,p,title,o[key]-origin,v=>write(key,v+origin));
            for(const key of ['width','height'])length(key,o[key],true);
        }
    }
    if(['solid','top','opening','vertex'].includes(sel.kind)) actions(host,button('delete',()=>command('delete'),{
        disabled:(sel.kind==='solid'&&solid.role==='air'&&r.solids.filter(s=>s.role==='air').length===1)||
        (sel.kind==='top'&&solid.tops.length===1)||(sel.kind==='vertex'&&solid.vertices.length<=3)}));
}

export function layoutPanel(host,session,{shared,report}) {
    const p=session.project, layout=session.layout;
    const filters=session.itemFilters??={group:'allItems',query:'',item:catalog[0].id};
    const search=element('input',null,'item-search');
    search.type='search';
    search.placeholder=label('findItem');
    search.setAttribute('aria-label',search.placeholder);
    search.value=filters.query;
    host.append(search);
    select(host,label('itemCategory'),['allItems',...Object.keys(groups)].map(k=>[k,label(k)]),
        filters.group,value=>{filters.group=value;refresh();});
    const picker=select(host,label('add'),[],null,value=>{filters.item=value;});
    picker.classList.add('item-picker');
    const add=button('add',()=>{
        const [type,subtype]=picker.value.split(':');let ids;
        session.edit(p=>{ids=addObject(p,layout,type,subtype);});session.setSelection(ids);
    });
    actions(host,add).classList.add('item-add-actions');
    const normalize=text=>text.normalize('NFKC').toLowerCase().replace(/\s/g,'');
    function refresh(){
        const query=normalize(filters.query);
        const items=catalog.filter(({group,subtype,type})=>(filters.group==='allItems'||group===filters.group)&&
            [subtypeLabel(subtype),type==='panel'?'':label(type),label(group),subtype].some(text=>normalize(text).includes(query)));
        filters.item=items.find(item=>item.id===filters.item)?.id??items[0]?.id??'';
        picker.disabled=add.disabled=!items.length;
        choices(picker,items.length?items.map(({id,subtype})=>[id,subtypeLabel(subtype)]):[['',label('noItems')]],filters.item);
    }
    search.oninput=()=>{filters.query=search.value;refresh();};
    search.onkeydown=event=>{
        if(event.key==='Enter'&&!event.isComposing&&!add.disabled){event.preventDefault();add.click();}
    };
    refresh();
    host.append(element('h2',label('objects')));
    const list=element('div',null,'object-list');host.append(list);
    for(const obj of p.objects.filter(o=>p[layout][o.id])) {
        const placement=p[layout][obj.id],name=objectName(p,obj,placement),on=isActive(placement);
        const row=element('div',null,on?'object-row':'object-row is-off');
        bindListHover(row,session,{objectId:obj.id});
        const item=button(obj.type,event=>{
            if(event.shiftKey||session.multiSelect)session.toggleSelection(obj.id);
            else session.setSelection([obj.id]);
        });
        item.classList.toggle('active',session.selection.includes(obj.id));item.textContent=name;
        const required=on&&!canDisable(p,layout,obj);
        const toggle=button(on?'objectOn':'objectOff',()=>{
            if(required)report('objectRequired');
            else session.edit(p=>setActive(p,layout,obj.id,!on));
        },{className:'object-toggle'});
        toggle.setAttribute('aria-pressed',String(on));
        toggle.setAttribute('aria-label',name+' · '+label('objectEnabled')+(required?' · '+label('objectRequired'):''));
        if(required){toggle.setAttribute('aria-disabled','true');toggle.title=label('objectRequired');}
        row.append(item,toggle);list.append(row);
    }
    list.scrollTop=session.objectListScroll||0;
    list.addEventListener('scroll',()=>{session.objectListScroll=list.scrollTop;});
    if(session.selection.length) actions(host,button('delete',()=>session.edit(p=>removeObjects(p,layout,session.selection))));
    if(session.selection.length===1) {
        const obj=p.objects.find(o=>o.id===session.selection[0]);
        if(obj && p[layout][obj.id]) objectInspector(host,session,obj,shared);
    } else if(session.selection.length)host.append(element('h2',label('selected',{count:session.selection.length})));
}
function objectInspector(host,session,obj,shared) {
    const p=session.project, layout=session.layout, geometry=roomGeometry(p.room), place=p[layout][obj.id];
    const pose=worldPose(p,obj,place,geometry,layout);
    host.append(element('h2',objectName(p,obj,place)));
    const change=next=>session.edit(p=>setObjectPlacement(p,layout,obj.id,next));
    const update=(key,v)=>{session.edit(p=>updateObject(p,layout,obj.id,{[key]:v}));shared();};
    const subtype=catalog.filter(item=>item.type===obj.type).map(item=>item.subtype);
    if(subtype.length>1)select(host,label('type'),subtype.map(k=>[k,subtypeLabel(k)]),obj.subtype,v=>update('subtype',v));
    if(obj.type!=='seat'){
        const mobile=document.body.classList.contains('layout-mobile');
        const fields=mobile?element('details',null,'object-dimensions'):host;
        if(mobile){
            fields.append(element('summary',label('dimensionsDetails')));
            fields.open=session.openDimensions===obj.id;
            fields.ontoggle=()=>{if(fields.isConnected)session.openDimensions=fields.open?obj.id:null;};
            host.append(fields);
        }
        for(const key of ['width','depth','height'])lengthField(fields,p,key,obj[key],v=>update(key,v),{min:.01,max:25});
    }
    if(place.kind==='free') {
        for(const key of ['x','y','z'])lengthField(host,p,key,place[key],v=>session.edit(p=>moveObjects(p,layout,[obj.id],
            {x:0,y:0,z:0,[key]:v-place[key]},geometry)));
        const aim=place.aim??obj.aim;
        if(obj.type==='speaker'){
            select(host,label('aim'),[['seat',label('aimSeat')],['fixed',label('fixedAngle')]],aim,v=>
                session.edit(p=>updateObject(p,layout,obj.id,{aim:v})));
            select(host,label('speakerRadiation'),speakerRadiations.map(k=>[k,label('radiation_'+k)]),obj.radiation??'box',v=>update('radiation',v));
        }
        const rotate=key=>v=>change(rotatedPlacement(obj,place,{[key]:v},geometry));
        const fullRotation=obj.type==='furniture' || mountKind(obj.type,obj.subtype)!=='free';
        angleField(host,aim==='seat'?'aimOffset':'yaw',place.yaw,rotate('yaw'));
        if(obj.type==='speaker' || fullRotation)angleField(host,'pitch',place.pitch,rotate('pitch'));
        if(fullRotation)angleField(host,'roll',place.roll,rotate('roll'));
        const refs=wallMeasurements(p,layout,obj,session.wallDrag?.id===obj.id?session.wallDrag.ids:undefined);
        if(refs.length)host.append(element('small',label('nearestObjectFace')));
        refs.forEach((ref,i)=>lengthField(host,p,faceName(p,ref.faceId),ref.clearance,v=>{
            const next=placeByWalls(p,layout,obj,refs,refs.map((r,j)=>i===j?v:r.clearance));
            session.edit(p=>moveObjects(p,layout,[obj.id],{x:next.x-place.x,y:next.y-place.y,z:0},geometry));
        }));
    } else {
        for(const [key,title,origin=0] of mountingFields(p,place,{geometry})) {
            lengthField(host,p,title,place[key]-origin,v=>change({...place,[key]:v+origin}));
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
                const next=target?attachPlacement(geometry,kind,target.faces,target.point,place,obj.height):detachPlacement(obj,pose,geometry);
                if(next)change(next);
            });
    }
    if(obj.type==='subwoofer'){
        select(host,label('subwooferAlignment'),['subwooferAutoDelay','subwooferManualDelay'],
            obj.delayMs==null?'subwooferAutoDelay':'subwooferManualDelay',
            v=>update('delayMs',v==='subwooferAutoDelay'?null:0));
        if(obj.delayMs!=null)number(host,label('subwooferDelayMs'),obj.delayMs,v=>update('delayMs',v),
            {min:0,max:subwooferDelayMax,quantity:'delayMs'});
        number(host,label('subwooferGainDb'),obj.gainDb??0,v=>update('gainDb',v),
            {min:-subwooferGainMax,max:subwooferGainMax,quantity:'decibels'});
        select(host,label('subwooferPolarity'),[['1',label('subwooferNormal')],['-1',label('subwooferInverted')]],
            String(obj.polarity??1),v=>update('polarity',Number(v)));
    }
    mobilityControls(host,session,obj);
}
