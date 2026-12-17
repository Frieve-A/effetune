import { add, dot, mix, scale, sub } from './geometry.js';
import { cutPolygon, distanceToSegment, hitFaces, nearFace, solidLocal, solidPoint } from './view-geometry.js';

export const sameRoomPart = (a,b) => a && b && a.kind===b.kind && a.solidId===b.solidId &&
    (a.kind==='solid' || a.id===b.id && a.otherId===b.otherId);

// Only edges between physical faces are outlines. Polygon fragments created by
// a cut or by triangulation are used for fills and never become editable walls.
export function roomViewTargets(room,scene,projection,section) {
    const {geometry,clip}=scene,{type,project}=projection;
    const plan=type==='plan', ceiling=type==='ceiling', spatial=!plan&&!ceiling;
    const solids=new Map(room.solids.map(s=>[s.id,s]));
    const faces=[],lines=[],vertices=[],openings=[],blockers=[];
    const solidPart=s=>({kind:'solid',solidId:s.id,id:s.id});
    const part=id=>{
        const [solidId,key]=id.split('/'),s=solids.get(solidId);
        return key==='floor'?solidPart(s):{kind:s.tops.some(t=>t.id===key)?'top':'wall',solidId,id:key};
    };
    const clipped=line=>{
        if(type!=='section')return line;
        const da=dot(sub(line.a,section.a),projection.toward),db=dot(sub(line.b,section.a),projection.toward);
        if(da>1e-7&&db>1e-7)return null;
        if(da>1e-7||db>1e-7) {
            const end=mix(line.a,line.b,da/(da-db));
            return da>1e-7?{...line,a:end}:{...line,b:end};
        }
        return line;
    };
    const addFace=(face,selection)=>{
        const {visible,cut}=clip(face.vertices);
        if(visible.length<3)return;
        const center=scale(visible.reduce(add,{x:0,y:0,z:0}),1/visible.length);
        faces.push({...face,center,vertices:visible,selection});
        if(cut.length>=2 && selection)lines.push({a:cut[0],b:cut.at(-1),selection,cut:true});
    };
    if(plan) {
        for(const s of room.solids) {
            for(const f of geometry.sourceFaces.filter(f=>f.id===s.id+'/floor')) addFace(f,s.role==='solid'?solidPart(s):null);
            for(const [i,v] of s.vertices.entries()) {
                const a=solidPoint(s,v),b=solidPoint(s,s.vertices[(i+1)%s.vertices.length]);
                lines.push({a,b,selection:{kind:'wall',solidId:s.id,id:v.edgeId}});
                vertices.push({world:a,selection:{kind:'vertex',solidId:s.id,id:v.id}});
            }
        }
    } else {
        const available=new Set();
        for(const face of geometry.faces) {
            const sel=part(face.id);
            if(ceiling && (sel.kind!=='top'||solids.get(sel.solidId).role!=='air'))continue;
            if(spatial && (type==='3d'?nearFace(face,projection):dot(face.normal,projection.toward)>1e-6))continue;
            available.add(face.id);
            addFace(face,sel);
        }
        if(spatial) {
            blockers.push(...faces);
            if(type==='3d')blockers.push(...scene.entries.flatMap(e=>
                e.object.type==='curtain' && e.object.subtype==='thin'?[]:e.faces));
        }
        for(const edge of geometry.edges) {
            const parts=edge.faces.filter(id=>available.has(id)).map(part);
            if(!parts.length)continue;
            const tops=parts.filter(p=>p.kind==='top');
            const ridge=edge.faces.map(part);
            const selection=ridge.every(p=>p.kind==='top'&&p.solidId===ridge[0].solidId)?
                {...ridge[0],kind:'ridge',otherId:ridge[1].id,point:solidLocal(solids.get(ridge[0].solidId),mix(edge.a,edge.b,.5))}:
                tops[0]||parts.find(p=>p.kind==='wall')||parts[0];
            const line=clipped({...edge,selection});
            if(line)lines.push(line);
        }
    }
    for(const opening of scene.openings) {
        const parent=room.openings.find(o=>o.id===opening.id)?.faceId;
        if(ceiling || spatial && !faces.some(f=>f.id===parent))continue;
        const {visible}=clip(opening.vertices);
        if(visible.length<2)continue;
        const selection={kind:'opening',solidId:opening.solidId,id:opening.id};
        openings.push({...opening,vertices:visible,selection});
        for(let i=0;i<visible.length;i++)lines.push({a:visible[i],b:visible[(i+1)%visible.length],selection});
    }
    const visibleAt=world=>{
        if(projection.nearPlane&&!projection.inFront(world))return false;
        if(!blockers.length)return true;
        const p=project(world),nearest=hitFaces(blockers,projection,p)[0];
        return !nearest||project(nearest.point).depth>=p.depth-1e-5;
    };
    // Split projected outlines where an opaque polygon starts or stops covering
    // them. Drawing, line picking and ridge handles then share the visible spans.
    const near=projection.nearPlane;
    const polygons=blockers.map(f=>(near?cutPolygon(f.vertices,near.origin,near.normal).visible:f.vertices).map(project));
    function visibleSpans(line) {
        if(near){
            const points=projection.clipSegment(line.a,line.b);
            if(!points)return [];
            if(points[0]!==line.a||points[1]!==line.b)line={...line,a:points[0],b:points[1]};
        }
        if(!blockers.length)return [line];
        const a=project(line.a),b=project(line.b),dx=b.x-a.x,dy=b.y-a.y;
        if(Math.hypot(dx,dy)<.01) {
            const p=a.depth<b.depth?line.a:line.b;
            return visibleAt(p)?[{...line,a:p,b:p}]:[];
        }
        const stops=[0,1];
        for(const poly of polygons)for(let i=0;i<poly.length;i++) {
            const c=poly[i],d=poly[(i+1)%poly.length],ex=d.x-c.x,ey=d.y-c.y,den=dx*ey-dy*ex;
            if(Math.abs(den)<1e-7)continue;
            const t=((c.x-a.x)*ey-(c.y-a.y)*ex)/den,u=((c.x-a.x)*dy-(c.y-a.y)*dx)/den;
            if(t>0&&t<1&&u>=0&&u<=1)
                stops.push(type==='3d'?t*a.depth/((1-t)*b.depth+t*a.depth):t);
        }
        stops.sort((x,y)=>x-y);
        const ranges=[];
        for(let i=1;i<stops.length;i++) {
            const from=stops[i-1],to=stops[i];
            if(to-from<1e-7||!visibleAt(mix(line.a,line.b,(from+to)/2)))continue;
            if(ranges.length && Math.abs(ranges.at(-1)[1]-from)<1e-7)ranges.at(-1)[1]=to;
            else ranges.push([from,to]);
        }
        return ranges.map(([a,b])=>({...line,a:mix(line.a,line.b,a),b:mix(line.a,line.b,b)}));
    }
    const outlines=lines.flatMap(visibleSpans);
    function match(selection,target) {
        return sameRoomPart(selection,target) || selection?.kind==='solid'&&target?.solidId===selection.solidId&&!ceiling;
    }
    function accepts(selection) {
        if(!selection)return false;
        return vertices.some(v=>match(selection,v.selection))||outlines.some(e=>match(selection,e.selection))||
            [...faces,...openings].some(f=>match(selection,f.selection)&&
                (visibleAt(f.center)||f.vertices.some(visibleAt)));
    }
    function pick(screen,radius=5) {
        const lineHits=outlines.map(line=>({line,...distanceToSegment(screen,project(line.a),project(line.b))}))
            .filter(h=>h.distance<radius).sort((a,b)=>
                Number(b.line.selection.kind==='opening')-Number(a.line.selection.kind==='opening')||
                Number(b.line.selection.kind==='ridge')-Number(a.line.selection.kind==='ridge')||
                a.distance-b.distance||project(mix(a.line.a,a.line.b,a.t)).depth-project(mix(b.line.a,b.line.b,b.t)).depth);
        const hits=hitFaces([...openings,...faces.filter(f=>f.selection)],projection,screen)
            .filter(h=>visibleAt(h.point)).map(h=>h.face.selection);
        // Room interiors sit behind walls, openings and structural elements.
        if(plan && !lineHits.length && !hits.length) {
            for(const {face} of hitFaces(faces,projection,screen))hits.push(solidPart(solids.get(face.solidId)));
        }
        return [...lineHits.map(h=>h.line.selection),...hits].filter((v,i,all)=>all.findIndex(o=>sameRoomPart(v,o))===i);
    }
    return {faces,lines:outlines,vertices,openings,visibleAt,accepts,pick};
}
