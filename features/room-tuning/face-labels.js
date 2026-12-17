import { displayText } from './display-values.js';
import { rotationAxes } from './geometry.js';
import { activeObjects, mainSeat } from './placement.js';

function listeningDirection(project) {
    const seat=project.current[mainSeat(project,'current')?.id];
    const speakers=activeObjects(project,'current').filter(o=>o.type==='speaker').map(o=>project.current[o.id]).filter(p=>p.kind==='free');
    if(seat?.kind!=='free' || !speakers.length) return {x:0,y:1};
    const x=speakers.reduce((sum,p)=>sum+p.x,0)/speakers.length-seat.x;
    const y=speakers.reduce((sum,p)=>sum+p.y,0)/speakers.length-seat.y;
    return Math.hypot(x,y)>1e-7 ? {x,y} : {x:0,y:1};
}

function wallDirections(solid, listening) {
    const [right,forward]=rotationAxes(solid.rotation);
    const {vertices}=solid;
    const next=i=>vertices[(i+1)%vertices.length];
    const winding=Math.sign(vertices.reduce((area,a,i)=>area+a.x*next(i).y-a.y*next(i).x,0));
    return vertices.map((a,i)=>{
        const b=next(i),nx=winding*(b.y-a.y),ny=winding*(a.x-b.x);
        const x=right.x*nx+forward.x*ny,y=right.y*nx+forward.y*ny;
        const ahead=x*listening.x+y*listening.y, across=x*listening.y-y*listening.x;
        if(Math.abs(ahead)>=Math.abs(across)) return ahead>=0?'wallFront':'wallBack';
        return across<0?'wallLeft':'wallRight';
    });
}

export function faceLabel(project,id,translate) {
    const [solidId,partId]=String(id).split('/');
    const solid=project.room.solids.find(s=>s.id===solidId);
    if(!solid){
        const object=project.objects.find(o=>o.id===solidId.split('#')[0]);
        return object?(project.objects.indexOf(object)+1)+'. '+translate(object.subtype):translate('face');
    }
    const index=solid.vertices.findIndex(v=>v.edgeId===partId);
    const prefix=project.room.solids.length>1?(project.room.solids.indexOf(solid)+1)+'. ':'';
    if(index>=0){
        const directions=wallDirections(solid,listeningDirection(project));
        const direction=directions[index], matching=directions.filter(key=>key===direction);
        const number=matching.length>1?' '+directions.slice(0,index+1).filter(key=>key===direction).length:'';
        return prefix+translate(direction)+number;
    }
    const top=solid.tops.findIndex(t=>t.id===partId);
    return prefix+(top>=0?translate('top')+(solid.tops.length>1?' '+(top+1):''):translate('floor'));
}

export function roomSelectionLabel(project,selection,translate) {
    if(!selection)return '';
    const {solidId,kind,id}=selection;
    const index=project.room.solids.findIndex(s=>s.id===solidId);
    const solid=project.room.solids[index];
    if(!solid)return '';
    if(kind==='wall'||kind==='top'){
        const name=faceLabel(project,solidId+'/'+id,translate);
        const top=kind==='top'&&solid.tops.find(t=>t.id===id);
        return top?name+' · '+displayText('angle',top.slope)+'°':name;
    }
    const prefix=project.room.solids.length>1?(index+1)+'. ':'';
    if(kind==='solid'){
        const specific=solid.id.match(/^(beam|column|stage|soffit|recess|coffer|dormer)[0-9]*$/)?.[1];
        if(solid.id==='room')return translate('mainRoom');
        if(solid.id==='wing')return translate('adjoiningRoom');
        return (index+1)+'. '+translate(specific||solid.role);
    }
    if(kind==='vertex')return prefix+translate(kind)+' '+(solid.vertices.findIndex(v=>v.id===id)+1);
    if(kind==='opening'){
        const opening=project.room.openings.find(o=>o.id===id);
        return prefix+translate(opening?.type||kind);
    }
    return prefix+translate(kind);
}
