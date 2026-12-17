import { vec,add,sub,scale,dot,norm,unit,distance,cross,clip,measure,surfaceFrame,containsPointOnFace,resolveGeometry } from './geometry.js';
import { activeObjects, worldPose, furnitureParts, boxCorners, objectFaces } from './placement.js';
import { boxSolid } from './templates.js';
import { OCTAVES,MATERIALS,displacesAir,materialBands,faceMaterial,interpolateBand } from './materials.js';
import { modeSample,SOUND_SPEED } from './modal.js';

function solidObjects(project,layout) {
    return activeObjects(project,layout).filter(o=>displacesAir(o,project[layout][o.id]));
}
export function modeKey(project,layout,mobile=false) {
    return JSON.stringify([project.room.solids,solidObjects(project,layout)
        .map(o=>[o.id,o.subtype,o.width,o.depth,o.height,project[layout][o.id]]),mobile]);
}
const baseGeometryCache=new WeakMap();
export function baseGeometry(project) {
    const key=JSON.stringify(project.room.solids);
    if(baseGeometryCache.get(project.room)?.key!==key) baseGeometryCache.set(project.room,{key,geometry:resolveGeometry(project.room.solids)});
    return baseGeometryCache.get(project.room).geometry;
}
export function acousticSolids(project,layout) {
    const objects=solidObjects(project,layout);
    if(!objects.length) return project.room.solids;
    const geometry=baseGeometry(project);
    const solids=project.room.solids.slice();
    for(const o of objects) {
        const pose=worldPose(project,o,project[layout][o.id],geometry,layout);
        if(!pose) continue;
        // Convert the editor's world-space frame to Z-Y-X Euler angles.
        const [x,y,z]=pose.axes;
        const rotation=vec(Math.atan2(y.z,z.z)*180/Math.PI,Math.asin(Math.max(-1,Math.min(1,-x.z)))*180/Math.PI,
            Math.atan2(x.y,x.x)*180/Math.PI);
        const parts=furnitureParts(o,pose);
        if(!parts.length)parts.push({...o,pose});
        parts.forEach((part,i)=>{
            const id=i?o.id+'#'+i:o.id;
            const solid=boxSolid(id,'solid',part.width,part.depth,part.height,boxCorners(part.pose,part)[0]);
            solids.push({...solid,rotation,objectId:o.id});
        });
    }
    return solids;
}
export function sceneObjects(project,layout) {
    const geometry=baseGeometry(project);
    return activeObjects(project,layout).flatMap(o=>{
        const placement=project[layout][o.id],pose=worldPose(project,o,placement,geometry,layout);
        if(!pose) return [];
        const center=add(pose,scale(pose.axes[2],o.type==='seat'?0:o.height/2));
        return [{...o,placement,pose,center}];
    });
}
const geometryCache=new WeakMap();
export function acousticGeometry(table,project,layout) {
    if(!geometryCache.has(table)) geometryCache.set(table,resolveGeometry(acousticSolids(project,layout)));
    return geometryCache.get(table);
}
function rectangle(center,u,v,width,height) {
    return [[-1,-1],[1,-1],[1,1],[-1,1]].map(([x,y])=>add(center,add(scale(u,x*width/2),scale(v,y*height/2))));
}

export function openingAt(room,face,p) {
    const {origin,u,v}=surfaceFrame(face),delta=sub(p,origin);
    return room.openings.find(o=>o.faceId===face.id && Math.abs(dot(delta,u)-o.u)<=o.width/2 && Math.abs(dot(delta,v)-o.v)<=o.height/2);
}

// Partition each convex air-boundary fragment in priority order. An opening
// clips to actual exposed air, and a curtain replaces the glass it covers.
export function surfaceRegions(scene,face) {
    const patches=[],remaining=[face.vertices],regions=[];
    const {room,objects}=scene,{origin,u,v}=surfaceFrame(face);
    for(const o of room.openings.filter(o=>o.faceId===face.id)) {
        const center=add(origin,add(scale(u,o.u),scale(v,o.v)));
        patches.push({object:o,priority:o.type==='window'?2:0,polygon:rectangle(center,u,v,o.width,o.height)});
    }
    for(const o of objects) {
        if(o.type==='exclusion' || displacesAir(o) || !o.placement.faces?.includes(face.id)) continue;
        let polygon;
        if(o.placement.kind==='face') {
            const center=add(o.pose,scale(o.pose.axes[2],o.height/2));
            polygon=rectangle(center,o.pose.axes[0],o.pose.axes[2],o.width,o.height);
        } else if(o.type==='trap') polygon=objectFaces(o,o.placement,o.pose,scene.baseGeometry||scene.geometry)
            .find(f=>f.vertices.every(p=>Math.abs(dot(sub(p,face.vertices[0]),face.normal))<1e-6))?.vertices;
        if(polygon) patches.push({object:o,priority:1,polygon});
    }
    for(const patch of patches.sort((a,b)=>a.priority-b.priority)) {
        const {polygon,object}=patch,center=measure(polygon).center;
        for(const original of remaining.splice(0)) {
            let inside=original;
            const outside=[];
            for(let i=0;i<polygon.length && inside.length>=3;i++) {
                const a=polygon[i],b=polygon[(i+1)%polygon.length];
                let n=unit(cross(sub(b,a),face.normal));
                if(dot(sub(center,a),n)>0) n=scale(n,-1);
                const offset=dot(n,a),outer=clip(inside,scale(n,-1),-offset);
                if(outer.length>=3 && measure(outer).area>1e-9) outside.push(outer);
                inside=clip(inside,n,offset);
            }
            if(inside.length>=3 && measure(inside).area>1e-9) {
                remaining.push(...outside);
                regions.push({...measure(inside),vertices:inside,object,normal:face.normal});
            } else remaining.push(original);
        }
    }
    for(const vertices of remaining) regions.push({...measure(vertices),vertices,normal:face.normal});
    return regions;
}
function calibratedAlpha(alpha,factor=1) {return Math.max(0,Math.min(1,alpha*factor));}
export function effectiveArea(parts,factor=1) {
    return parts.reduce((sum,[alpha,area])=>sum+area*calibratedAlpha(alpha,factor),0);
}
function surfacePatch(scene,face,p) {
    const regions=scene.regions?.get(face)||surfaceRegions(scene,face);
    const patch=regions.find(r=>r.object && containsPointOnFace(r,p))?.object;
    const object=patch||scene.objects.find(o=>o.id===face.objectId);
    const base=object?materialBands(object):MATERIALS[faceMaterial(scene.room,face)];
    return {bands:scene.calibration?.absorption?base.map((v,i)=>calibratedAlpha(v,scene.calibration.absorption[i])):base,
        scatter:object?.type==='diffuser'?0.6:object?.subtype==='bookshelf'?0.55:object?.subtype==='hybrid'?0.28:0,treated:!!patch?.placement};
}
const convexCache=new WeakMap();
function visible(faces,a,b) {
    if(!convexCache.has(faces)) {
        const vertices=faces.flatMap(f=>f.vertices);
        convexCache.set(faces,faces.every(f=>vertices.every(p=>dot(sub(p,f.vertices[0]),f.normal)<1e-6)));
    }
    if(convexCache.get(faces)) return true;
    const d=sub(b,a);
    return !faces.some(f=>{
        const t=dot(f.normal,sub(f.vertices[0],a))/dot(f.normal,d);
        return t>1e-6 && t<1-1e-6 && containsPointOnFace(f,add(a,scale(d,t)));
    });
}
const mirror=(p,f)=>sub(p,scale(f.normal,2*dot(sub(p,f.vertices[0]),f.normal)));
function hit(image,target,face) {
    const dir=sub(image,target),denom=dot(dir,face.normal);
    if(Math.abs(denom)<1e-9) return null;
    const t=dot(sub(face.vertices[0],target),face.normal)/denom;
    if(t<=0 || t>=1) return null;
    const p=add(target,scale(dir,t));
    return containsPointOnFace(face,p)?p:null;
}
export function sourceDirectionality(source) {
    if(source.radiation==='omni') return ()=>1;
    if(source.radiation==='dipole') return dir=>dot(unit(dir),source.pose.axes[1])**2;
    return (dir,i)=>{
        const cos=dot(unit(dir),source.pose.axes[1]);
        const strength=Math.min(0.82,(i+1)*0.14);
        return (1-strength*(1-cos)*0.5)**2;
    };
}
export function reflectedPaths(scene,source,seat,order=2) {
    const paths=[],faces=scene.geometry.faces,from=source.center,to=seat.center,direct=Math.max(0.05,distance(from,to));
    const directionality=sourceDirectionality(source);
    const directPower=OCTAVES.map((_,i)=>directionality(sub(to,from),i)/(direct*direct));
    function append(points,surfaces) {
        const vertices=[from,...points,to];
        let length=0;
        for(let i=1;i<vertices.length;i++) {
            if(!visible(faces,vertices[i-1],vertices[i])) return;
            length+=distance(vertices[i],vertices[i-1]);
        }
        const patches=points.map((p,i)=>surfacePatch(scene,surfaces[i],p));
        const power=OCTAVES.map((_,i)=>patches.reduce((s,a)=>s*(1-a.bands[i])*(1-a.scatter),
            directionality(sub(points[0],from),i)/(length*length)));
        const face=surfaces.at(-1);
        paths.push({order:points.length,from,to,source:source.channel||'Sub',point:points[0],points,
            faceId:face.id,normal:face.normal,length,delayMs:(length-direct)*1000/SOUND_SPEED,
            arrival:unit(sub(points.at(-1),to)),power,levelDb:10*Math.log10(Math.max(1e-12,power[3]/Math.max(1e-12,directPower[3]))),
            treated:patches.some(p=>p.treated)});
    }
    for(const f of faces) {
        if(dot(f.normal,sub(from,f.vertices[0]))>=0) continue;
        const image=mirror(from,f),p=hit(image,to,f);
        if(p) append([p],[f]);
        if(order<2) continue;
        for(const g of faces) {
            if(f.id===g.id || dot(g.normal,sub(to,g.vertices[0]))>=0) continue;
            const last=hit(mirror(image,g),to,g);
            if(!last) continue;
            const first=hit(image,last,f);
            if(first) append([first,last],[f,g]);
        }
    }
    return {paths,directPower:visible(faces,from,to)?directPower:directPower.map(()=>0)};
}

const quadratureCache=new WeakMap();
export function boundaryEnergies(table,geometry) {
    if(table.boundaryEnergies) return table.boundaryEnergies;
    if(quadratureCache.has(table)) return quadratureCache.get(table);
    const result=geometry.faces.map(face=>{
        const energies=table.frequencies.map(()=>0);
        const [a,...others]=face.vertices;
        for(let i=1;i<others.length;i++) {
            const b=others[i-1],c=others[i];
            const ab=sub(b,a),ac=sub(c,a);
            const area=0.5*Math.sqrt(Math.max(0,dot(ab,ab)*dot(ac,ac)-dot(ab,ac)**2));
            const count=Math.max(2,Math.ceil(Math.max(norm(ab),norm(ac))*table.cutoff*3/SOUND_SPEED));
            for(let h=0;h<count;h++) for(let j=0;j<count;j++) {
                let x=(h+0.5)/count,y=(j+0.5)/count;
                if(x+y>1) { x=1-x; y=1-y; }
                const p=add(a,add(scale(ab,x),scale(ac,y)));
                const phi=modeSample(table,sub(p,scale(face.normal,0.002)));
                for(let k=0;k<phi.length;k++) energies[k]+=area*phi[k]*phi[k]/(count*count);
            }
        }
        return energies;
    });
    quadratureCache.set(table,result);
    return result;
}
export function eyring(volume,area,absorption,airLoss=0) {
    return 0.161*volume/(-area*Math.log1p(-Math.min(0.985,Math.max(0.001,absorption/area)))+4*volume*airLoss);
}
export function equivalentAbsorption(volume,area,seconds,airLoss=0) {
    return -area*Math.expm1(-(0.161*volume/seconds-4*volume*airLoss)/area);
}
export const AIR_LOSS=[0,0.0001,0.0003,0.0006,0.0015,0.004];
export function absorptionShortfall(prediction) {
    const {physical,calibrationReference}=prediction;
    if(!(physical.rt60>physical.targetMax)) return 0;
    const {volume,area,absorbers,previous}=calibrationReference;
    const bands=[2,3].map(i=>({
        absorption:effectiveArea(absorbers[i],previous?.absorption?.[i]),loss:AIR_LOSS[i]
    }));
    // Find the added area that brings the mean of the 500 Hz and 1 kHz times to the target.
    let lo=0,hi=Math.max(...bands.map(({absorption,loss})=>equivalentAbsorption(volume,area,physical.targetMax,loss)-absorption));
    for(let i=0;i<24;i++) {
        const mid=(lo+hi)/2;
        const total=bands.reduce((sum,{absorption,loss})=>sum+eyring(volume,area,absorption+mid,loss),0);
        if(total/2>physical.targetMax) lo=mid; else hi=mid;
    }
    return hi;
}
export function decay(scene,table,calibration) {
    const {geometry,objects,room}=scene,{area,volume}=geometry;
    const integral=boundaryEnergies(table,geometry);
    const areas=OCTAVES.map(()=>new Map()),loss=table.frequencies.map(()=>0);
    const bassWall=({masonry:0.02,light:0.16,unknown:0.085})[room.construction]??0.085;
    function accumulate(area,bands,energy,wall=false,depth=0.1) {
        for(let i=0;i<areas.length;i++) areas[i].set(bands[i],(areas[i].get(bands[i])||0)+area);
        for(let k=0;k<loss.length;k++) {
            const f=Math.max(20,table.frequencies[k]);
            const alpha=interpolateBand(bands,f);
            const low=wall?bassWall:alpha*Math.min(1,0.3+Math.sqrt(depth/0.1)*f/180);
            loss[k]+=energy[k]*(low+(alpha-low)*Math.min(1,(f/250)**2));
        }
    }
    geometry.faces.forEach((face,index)=>{
        const o=objects.find(o=>o.id===face.objectId);
        accumulate(face.area,o?materialBands(o):MATERIALS[faceMaterial(room,face)],integral[index],!o&&Math.abs(face.normal.z)<0.5);
    });
    const patchEnergy=(pts,area)=>{
        const e=loss.map(()=>0);
        for(const p of pts) { const phi=modeSample(table,p); phi.forEach((v,k)=>e[k]+=area*v*v/pts.length); }
        return e;
    };
    for(const face of geometry.faces) for(const patch of scene.regions?.get(face)||surfaceRegions(scene,face)) {
        if(!patch.object) continue;
        const o=patch.object,a=patch.area;
        const pts=patch.vertices.map(p=>add(patch.center,scale(sub(p,patch.center),0.55)));
        const surface=patchEnergy(pts.map(p=>sub(p,scale(face.normal,0.002))),a);
        accumulate(-a,MATERIALS[faceMaterial(room,face)],surface.map(v=>-v),Math.abs(face.normal.z)<0.5);
        const depth=o.depth+(o.placement?.gap||0);
        const energy=depth?patchEnergy(pts.map(p=>sub(p,scale(face.normal,depth/2))),a):surface;
        accumulate(a,materialBands(o),energy,false,depth||0.1);
    }
    for(const o of objects) {
        if(['speaker','subwoofer','exclusion'].includes(o.type)||displacesAir(o)||o.placement.faces?.length) continue;
        const a=o.type==='seat'?1:o.type==='furniture'?o.width*(o.depth+o.height)+o.depth*o.height:o.width*o.height;
        const pts=[0.12,0.5,0.88].map(z=>add(o.pose,scale(o.pose.axes[2],z*o.height)));
        const e=patchEnergy(pts,a);
        accumulate(a,materialBands(o),e,false,o.depth+(o.placement.gap||0));
    }
    const clutter=({low:0.02,normal:0.09,high:0.2})[room.clutter]??0.09;
    const floor=geometry.faces.reduce((s,f)=>s+Math.max(0,-f.normal.z)*f.area,0);
    const absorbers=areas.map(parts=>{
        parts.set(clutter,(parts.get(clutter)||0)+floor);
        return [...parts].filter(([,area])=>area>1e-8);
    });
    const bands=absorbers.map((parts,i)=>eyring(volume,area,
        effectiveArea(parts,calibration?.absorption?.[i]),AIR_LOSS[i]));
    const rates=loss.map(v=>Math.max(0.8,Math.min(90,SOUND_SPEED/8*v*(calibration?.damping||1))));
    return {bands,absorbers,rates,seconds:rates.map(v=>Math.log(1000)/v),limited:rates.some(v=>v>=90)};
}
