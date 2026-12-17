// All lengths are metres. The one tolerance covers face classification and clipping.
export const EPS = 1e-7;
export const vec = (x = 0, y = 0, z = 0) => ({x,y,z});
export const add = (a,b) => vec(a.x+b.x,a.y+b.y,a.z+b.z);
export const sub = (a,b) => vec(a.x-b.x,a.y-b.y,a.z-b.z);
export const scale = (a,k) => vec(a.x*k,a.y*k,a.z*k);
export const dot = (a,b) => a.x*b.x+a.y*b.y+a.z*b.z;
export const cross = (a,b) => vec(a.y*b.z-a.z*b.y,a.z*b.x-a.x*b.z,a.x*b.y-a.y*b.x);
export const norm = a => Math.hypot(a.x,a.y,a.z);
export const unit = a => scale(a,1/(norm(a)||1));
export const distance = (a,b) => norm(sub(a,b));
export const mix = (a,b,t) => add(a,scale(sub(b,a),t));
const average = points => scale(points.reduce(add,vec()),1/points.length);
const rad = Math.PI/180;

export function rotationAxes(rotation = {}) {
    const [a,b,c] = ['x','y','z'].map(k=>(rotation[k]||0)*rad);
    const [sa,sb,sc] = [a,b,c].map(Math.sin);
    const [ca,cb,cc] = [a,b,c].map(Math.cos);
    return [vec(cc*cb,sc*cb,-sb),vec(cc*sb*sa-sc*ca,sc*sb*sa+cc*ca,cb*sa),
        vec(cc*sb*ca+sc*sa,sc*sb*ca-cc*sa,cb*ca)];
}

function insidePolygon(vertices,x,y) {
    let inside = false;
    for (let i=0,j=vertices.length-1;i<vertices.length;j=i++) {
        const a=vertices[j], b=vertices[i];
        if ((a.y>y)!==(b.y>y) && x<(b.x-a.x)*(y-a.y)/(b.y-a.y)+a.x) inside=!inside;
    }
    return inside;
}

function triangulate(vertices) {
    const polygon = vertices.slice();
    const turn = (a,b,c)=>(b.x-a.x)*(c.y-a.y)-(b.y-a.y)*(c.x-a.x);
    if (polygon.reduce((s,p,i)=>s+turn(vec(),p,polygon[(i+1)%polygon.length]),0)<0) polygon.reverse();
    const triangles=[];
    while (polygon.length>3) {
        const index=polygon.findIndex((p,i)=>{
            const a=polygon[(i+polygon.length-1)%polygon.length], b=polygon[(i+1)%polygon.length];
            return turn(a,p,b)>EPS && !polygon.some(q=>q!==a && q!==p && q!==b &&
                turn(a,p,q)>=-EPS && turn(p,b,q)>=-EPS && turn(b,a,q)>=-EPS);
        });
        if (index<0) throw new RangeError('Invalid solid footprint');
        triangles.push([polygon[(index+polygon.length-1)%polygon.length],polygon[index],polygon[(index+1)%polygon.length]]);
        polygon.splice(index,1);
    }
    triangles.push(polygon);
    return triangles;
}

export function clip(poly,normal,offset) {
    const result=[];
    for(let i=0;i<poly.length;i++) {
        const a=poly[i], b=poly[(i+1)%poly.length];
        const da=dot(normal,a)-offset, db=dot(normal,b)-offset;
        if (da<=EPS) result.push(a);
        if ((da>EPS && db< -EPS)||(da< -EPS && db>EPS)) result.push(mix(a,b,da/(da-db)));
    }
    return result;
}

export function makeGeometrySolid(solid) {
    const origin=solid.position||vec(), axes=rotationAxes(solid.rotation);
    const translate=p=>add(origin,add(scale(axes[0],p.x),add(scale(axes[1],p.y),scale(axes[2],p.z))));
    const vertices=solid.vertices.map(p=>vec(p.x,p.y,0));
    const triangles=triangulate(vertices);
    const tops=solid.tops.map(t=>{
        const l=Math.hypot(t.x2-t.x1,t.y2-t.y1)||1;
        const slope=Math.tan((t.slope||0)*rad);
        const gx=-(t.y2-t.y1)*slope/l, gy=(t.x2-t.x1)*slope/l;
        const offset=t.height-gx*t.x1-gy*t.y1;
        return {id:t.id,normal:vec(-gx,-gy,1),offset,height:p=>offset+gx*p.x+gy*p.y};
    });
    if (!tops.length) throw new RangeError('Solid requires a ceiling plane');
    const high=Math.max(...vertices.map(p=>Math.max(...tops.map(t=>t.height(p)))))+1;
    const faces=[];
    function face(id,polygon,frameOrigin,frameU,frameV) {
        if(polygon.length<3) return;
        const world=polygon.map(translate);
        const originWorld=translate(frameOrigin);
        const u=unit(sub(translate(add(frameOrigin,frameU)),originWorld));
        const v=unit(sub(translate(add(frameOrigin,frameV)),originWorld));
        const normal=unit(cross(u,v));
        faces.push({id:solid.id+'/'+id,solidId:solid.id,objectId:solid.objectId,vertices:world,frame:{origin:originWorld,u,v,normal},normal,offset:dot(normal,world[0])});
    }
    const cut=(p,except)=>tops.reduce((poly,t)=>t===except?poly:clip(poly,t.normal,t.offset),p);
    for(const triangle of triangles) {
        face('floor',cut(triangle),vec(),vec(1,0),vec(0,1));
        for(const t of tops) {
            let poly=triangle.map(p=>vec(p.x,p.y,t.height(p)));
            poly=clip(cut(poly,t),vec(0,0,-1),0);
            const u=unit(vec(1,0,-t.normal.x));
            face(t.id,poly,vec(0,0,t.offset),u,unit(cross(t.normal,u)));
        }
    }
    vertices.forEach((a,i)=>{
        const b=vertices[(i+1)%vertices.length];
        face(solid.vertices[i].edgeId,cut([a,b,add(b,vec(0,0,high)),add(a,vec(0,0,high))]),
            a,unit(sub(b,a)),vec(0,0,1));
    });
    function contains(p) {
        const d=sub(p,origin),x=dot(d,axes[0]),y=dot(d,axes[1]),z=dot(d,axes[2]);
        return z>=0 && z<=high && insidePolygon(vertices,x,y) && tops.every(t=>z<=t.offset-t.normal.x*x-t.normal.y*y);
    }
    return {solid,contains,faces};
}

export const solidFaces = solid => makeGeometrySolid(solid).faces;
const prepared = new WeakMap();
function shapes(solids) {
    // Only cache immutable model snapshots here. Callers editing a solid can pass a fresh array.
    if (!prepared.has(solids)) prepared.set(solids,solids.map(makeGeometrySolid));
    return prepared.get(solids);
}
export function containsAir(solids,p) {
    let inside=false;
    for (const shape of shapes(solids)) if (shape.contains(p)) {
        if (shape.solid.role==='solid') return false;
        inside=true;
    }
    return inside;
}
export function surfaceFrame(face) { return face.frame; }
export function containsPointOnFace(face,p) {
    if (Math.abs(dot(sub(p,face.vertices[0]),face.normal))>EPS*8) return false;
    let sign=0;
    for(let i=0;i<face.vertices.length;i++) {
        const a=face.vertices[i],b=face.vertices[(i+1)%face.vertices.length];
        const side=dot(cross(sub(b,a),sub(p,a)),face.normal);
        if(Math.abs(side)<=EPS) continue;
        if(sign && Math.sign(side)!==sign) return false;
        sign=Math.sign(side);
    }
    return true;
}

const pointKey=p=>[p.x,p.y,p.z].map(v=>Math.round(v/EPS)).join(',');
export function measure(poly) {
    let area=0,center=vec(),normal=vec();
    for(let i=1;i<poly.length-1;i++) {
        const n=cross(sub(poly[i],poly[0]),sub(poly[i+1],poly[0]));
        const a=norm(n)/2;
        area+=a;
        center=add(center,scale(average([poly[0],poly[i],poly[i+1]]),a));
        normal=add(normal,n);
    }
    return {area,center:scale(center,1/(area||1)),normal:unit(normal)};
}

function mergeConvex(faces) {
    // Join adjacent fragments when their union stays convex (visibility and hit tests use convex faces).
    for(let i=0;i<faces.length;i++) for(let j=i+1;j<faces.length;j++) {
        const a=faces[i],b=faces[j];
        if(a.id!==b.id) continue;
        const ia=a.vertices.findIndex((p,k)=>b.vertices.some((q,l)=>distance(q,a.vertices[(k+1)%a.vertices.length])<EPS &&
            distance(p,b.vertices[(l+1)%b.vertices.length])<EPS));
        if(ia<0) continue;
        const ib=b.vertices.findIndex(q=>distance(q,a.vertices[(ia+1)%a.vertices.length])<EPS);
        const cycle=(poly,k)=>Array.from({length:poly.length-1},(_,n)=>poly[(k+n+1)%poly.length]);
        const polygon=[...cycle(a.vertices,ia),...cycle(b.vertices,ib)];
        if(polygon.some((q,k)=>dot(cross(sub(q,polygon[(k+polygon.length-1)%polygon.length]),sub(polygon[(k+1)%polygon.length],q)),a.normal)<-EPS)) continue;
        faces[i]={...a,vertices:polygon,...measure(polygon)};
        faces.splice(j,1);
        j=i;
    }
}

export function resolveGeometry(solids) {
    prepared.delete(solids);
    const all=shapes(solids).flatMap(s=>s.faces);
    // Furniture parts only cut polygons that reach their bounding box. Extending every
    // leg's planes through the whole room would multiply unrelated reflection paths.
    const parts=shapes(solids).filter(s=>s.solid.objectId).map(({faces})=>{
        const vertices=faces.flatMap(f=>f.vertices);
        const limits=['x','y','z'].map(axis=>{
            const values=vertices.map(p=>p[axis]);
            return {axis,min:Math.min(...values)-EPS,max:Math.max(...values)+EPS};
        });
        return {faces,overlaps:poly=>limits.every(({axis,min,max})=>
            poly.some(v=>v[axis]>=min)&&poly.some(v=>v[axis]<=max))};
    });
    const planes=[];
    for(const f of all) if(!f.objectId && !planes.some(p=>norm(cross(p.normal,f.normal))<EPS &&
        Math.abs(dot(p.normal,f.vertices[0])-p.offset)<EPS)) planes.push(f);
    const faces=[];
    for(let index=0;index<all.length;index++) {
        const f=all[index];
        let fragments=[f.vertices];
        const split=(poly,p)=>{
            const ds=poly.map(v=>dot(p.normal,v)-p.offset);
            return Math.min(...ds)<-EPS && Math.max(...ds)>EPS
                ? [clip(poly,p.normal,p.offset),clip(poly,scale(p.normal,-1),-p.offset)] : [poly];
        };
        for(const p of planes) fragments=fragments.flatMap(poly=>split(poly,p));
        for(const part of parts){
            if(!part.overlaps(f.vertices)||part.faces[0].solidId===f.solidId)continue;
            fragments=fragments.flatMap(poly=>part.overlaps(poly)?
                part.faces.reduce((pieces,p)=>pieces.flatMap(piece=>split(piece,p)),[poly]):[poly]);
        }
        for(let poly of fragments) {
            if(poly.length<3) continue;
            const m=measure(poly);
            if(m.area<EPS) continue;
            const d=scale(m.normal,EPS*8);
            const plus=containsAir(solids,add(m.center,d)),minus=containsAir(solids,sub(m.center,d));
            if(plus===minus) continue;
            if(all.slice(0,index).some(prev=>prev.solidId!==f.solidId && containsPointOnFace(prev,m.center))) continue;
            if(plus) poly=poly.slice().reverse();
            faces.push({...f,...m,vertices:poly,normal:plus?scale(m.normal,-1):m.normal});
        }
    }
    mergeConvex(faces);
    const edges=[],points=new Map();
    for(let i=0;i<faces.length;i++) for(let j=0;j<i;j++) {
        const a=faces[i],b=faces[j];
        if(norm(cross(a.normal,b.normal))<EPS) continue;
        const common=[...a.vertices,...b.vertices].filter(p=>containsPointOnFace(a,p)&&containsPointOnFace(b,p));
        if(!common.length) continue;
        const axis=cross(a.normal,b.normal);
        common.sort((p,q)=>dot(sub(p,q),axis));
        const start=common[0],end=common.at(-1);
        if(distance(start,end)<EPS) continue;
        const ids=[a.id,b.id].sort();
        const middle=mix(start,end,0.5);
        const concave=!containsAir(solids,add(middle,scale(unit(add(a.normal,b.normal)),EPS*32))) &&
            !containsAir(solids,add(middle,scale(unit(sub(a.normal,b.normal)),EPS*32)));
        edges.push({faces:ids,a:start,b:end,concave});
        for(const point of [start,end]) {
            const key=pointKey(point);
            if(!points.has(key)) points.set(key,{point,faces:new Set()});
            for(const id of ids) points.get(key).faces.add(id);
        }
    }
    const corners=[...points.values()].filter(c=>c.faces.size>=3).map(c=>({point:c.point,faces:[...c.faces].sort(),
        concave:edges.filter(e=>distance(e.a,c.point)<EPS||distance(e.b,c.point)<EPS).every(e=>e.concave)}));
    const min=vec(Infinity,Infinity,Infinity),max=vec(-Infinity,-Infinity,-Infinity);
    for(const f of faces) for(const p of f.vertices) for(const k of ['x','y','z']) {
        min[k]=Math.min(min[k],p[k]); max[k]=Math.max(max[k],p[k]);
    }
    return {faces,sourceFaces:all,edges,corners,bounds:{min,max},area:faces.reduce((s,f)=>s+f.area,0),
        volume:faces.reduce((s,f)=>s+dot(f.normal,f.center)*f.area/3,0)};
}


// A convex object's boundary can surround a complete column or cross a room
// recess even if every corner is in air. Clip actual air-boundary polygons to
// its open interior; contact with a supporting face has zero penetration.
export function volumeInAir(solids,geometry,faces) {
    if(faces[0]?.part)return [...new Set(faces.map(f=>f.part))].every(part=>
        volumeInAir(solids,geometry,part));
    const vertices=faces.flatMap(f=>f.vertices),center=scale(vertices.reduce(add,vec()),1/vertices.length);
    if(vertices.some(p=>!containsAir(solids,add(p,scale(sub(center,p),1e-5))))) return false;
    const planes=faces.map(f=>({normal:f.normal,offset:dot(f.normal,f.vertices[0])-4*EPS}));
    return !geometry.faces.some(boundary=>{
        let polygon=boundary.vertices;
        for(const plane of planes) {
            if(polygon.every(p=>dot(p,plane.normal)>plane.offset+EPS)) return false;
            polygon=clip(polygon,plane.normal,plane.offset);
            if(polygon.length<3) return false;
        }
        return measure(polygon).area>EPS*EPS;
    });
}
