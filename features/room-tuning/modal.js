import { vec, dot, add, scale, sub, containsPointOnFace, containsAir, resolveGeometry } from './geometry.js';
import { MODAL_WASM_BASE64 } from './modal-wasm.generated.js';

export const SOUND_SPEED=343;
const TAU=2*Math.PI;
let module;
function workspace() {
    module ??= new WebAssembly.Module(Uint8Array.from(atob(MODAL_WASM_BASE64),c=>c.charCodeAt(0)));
    const api=new WebAssembly.Instance(module).exports;
    let end=Number(api.__heap_base.value);
    const allocate=(length,bytes=4)=>{
        const start=Math.ceil(end/8)*8;
        end=start+length*bytes;
        if(end>api.memory.buffer.byteLength) api.memory.grow(Math.ceil((end-api.memory.buffer.byteLength)/65536));
        return start;
    };
    return {api,allocate,view:(p,n)=>new Float32Array(api.memory.buffer,p,n)};
}

function gridAxis(values,step,required) {
    const sorted=[...new Set(values.map(v=>Math.round(v*1e7)/1e7))].sort((a,b)=>a-b);
    const breaks=[sorted[0]];
    for(const x of sorted.slice(1,-1)) if(required.has(x) ||
        (x-breaks.at(-1)>=0.45*step && sorted.at(-1)-x>=0.45*step)) breaks.push(x);
    breaks.push(sorted.at(-1));
    const lines=[breaks[0]];
    for(let i=1;i<breaks.length;i++) {
        const count=Math.max(1,Math.ceil((breaks[i]-breaks[i-1])/step-1e-7));
        for(let j=1;j<=count;j++) lines.push(breaks[i-1]+j*(breaks[i]-breaks[i-1])/count);
    }
    return {lines,centers:lines.slice(1).map((v,i)=>(v+lines[i])/2),widths:lines.slice(1).map((v,i)=>v-lines[i])};
}

export function makeGrid(solids,geometry,step,maxCells=60000) {
    let cx=0,cy=0;
    for(const {normal,area} of geometry.faces) {
        const angle=Math.atan2(normal.y,normal.x);
        const w=area*(1-normal.z*normal.z);
        cx+=w*Math.cos(4*angle); cy+=w*Math.sin(4*angle);
    }
    const angle=Math.atan2(cy,cx)/4, c=Math.cos(angle),s=Math.sin(angle);
    const basis=[vec(c,s,0),vec(-s,c,0),vec(0,0,1)];
    const world=(x,y,z)=>vec(c*x-s*y,s*x+c*y,z);
    const vertices=geometry.faces.flatMap(f=>f.vertices);
    // Keep both parallel faces of a sub-grid solid partition on grid planes.
    const required=basis.map(axis=>new Set(geometry.faces.filter(f=>solids.some(s=>s.id===f.solidId && s.role==='solid') &&
        Math.abs(dot(f.normal,axis))>1-1e-7).map(f=>Math.round(dot(axis,f.center)*1e7)/1e7)));
    let axes,n,attempt=0;
    do {
        axes=basis.map((a,d)=>gridAxis(vertices.map(p=>dot(a,p)),step,required[d]));
        n=axes.reduce((p,a)=>p*a.centers.length,1);
        step*=1.18;
        if(++attempt>30) throw new RangeError('Room grid exceeds memory budget');
    } while(n>maxCells);
    const [nx,ny,nz]=axes.map(a=>a.centers.length);
    const strides=[1,nx,nx*ny];
    const mass=new Float32Array(n),matrix=new Float32Array(4*n);
    const sample=[1/6,0.5,5/6];
    const faceSamples=[0.25,0.75];
    const multipleAirSolids=solids.filter(s=>s.role==='air').length>1;
    const barriers=geometry.faces.filter(f=>multipleAirSolids || solids.some(s=>s.id===f.solidId && s.role==='solid'));
    const blocked=(a,b)=>{
        const delta=sub(b,a);
        return barriers.some(f=>{
            const t=dot(sub(f.vertices[0],a),f.normal)/dot(delta,f.normal);
            return t>1e-8 && t<1-1e-8 && containsPointOnFace(f,add(a,scale(delta,t)));
        });
    };
    const cutCenters=new Map();
    let upper=0;
    for(let k=0,i=0;k<nz;k++) for(let j=0;j<ny;j++) for(let h=0;h<nx;h++,i++) {
        const index=[h,j,k], lo=axes.map((a,d)=>a.lines[index[d]]), width=axes.map((a,d)=>a.widths[index[d]]);
        const point=(x,y,z)=>world(lo[0]+x*width[0],lo[1]+y*width[1],lo[2]+z*width[2]);
        const air=(x,y,z)=>containsAir(solids,point(x,y,z));
        let count=0;
        for(const x of sample) for(const y of sample) for(const z of sample) if(air(x,y,z)) count++;
        if(!count) continue;
        const center=point(0.5,0.5,0.5);
        // Keep the measured air volume. If the center is outside, test barrier
        // crossings from the nearest air sample within this cell instead.
        if(count<27 && !containsAir(solids,center)) {
            let nearest=Infinity;
            for(const x of sample) for(const y of sample) for(const z of sample) {
                const distance=((x-0.5)*width[0])**2+((y-0.5)*width[1])**2+((z-0.5)*width[2])**2;
                if(distance<nearest && air(x,y,z)) {nearest=distance;cutCenters.set(i,point(x,y,z));}
            }
        }
        mass[i]=Math.sqrt(width[0]*width[1]*width[2]*count/27);
        for(let d=0;d<3;d++) {
            const neighbor=i-strides[d];
            if(!index[d] || !mass[neighbor]) continue;
            // An oblique wall can fit entirely between the cell centers without
            // covering their shared face. No pressure flux may cross its surface.
            const spacing=(width[d]+axes[d].widths[index[d]-1])/2;
            const cut=cutCenters.has(i)||cutCenters.has(neighbor);
            const a=cutCenters.get(i)??center,b=cutCenters.get(neighbor)??sub(center,scale(basis[d],spacing));
            if(!cut && barriers.length && blocked(a,b))continue;
            // Match the volume samples in narrow air strips. The path between
            // their off-center samples can turn through the open face.
            const samples=cut?sample:faceSamples,xyz=[0,0,0];
            let open=0;
            for(const u of samples) for(const v of samples) {
                xyz[(d+1)%3]=u; xyz[(d+2)%3]=v;
                xyz[d]=-1e-5;
                if(!air(...xyz)) continue;
                xyz[d]=1e-5;
                if(!air(...xyz)) continue;
                if(cut && barriers.length) {
                    xyz[d]=0;
                    const through=point(...xyz);
                    if(blocked(a,through)||blocked(through,b))continue;
                }
                open++;
            }
            const conductance=open/(samples.length*samples.length)*width[(d+1)%3]*width[(d+2)%3]/spacing;
            matrix[(d+1)*n+neighbor]=conductance;
        }
    }
    // Tiny terminal cut cells have no independent resolvable pressure degree
    // of freedom. Lump their volume into the adjacent air cell and remove their
    // one conductance. A sampled corner with no open quadrature point is also
    // merged, preventing a spurious isolated zero-frequency mode.
    for(let i=0;i<n;i++) {
        if(!mass[i]) continue;
        const ijk=[i%nx,Math.floor(i/nx)%ny,Math.floor(i/(nx*ny))];
        const full=axes.reduce((s,a,d)=>s*a.widths[ijk[d]],1);
        if(mass[i]**2>0.2*full) continue;
        let neighbors=0,target=-1,edge=-1,maxMass=0;
        for(let d=0;d<3;d++) for(const sign of [-1,1]) {
            const coordinate=ijk[d]+sign;
            if(coordinate<0 || coordinate>=axes[d].centers.length) continue;
            const other=i+sign*strides[d],idx=(d+1)*n+Math.min(i,other);
            if(matrix[idx]) {neighbors++;target=other;edge=idx;}
            else if(!neighbors && mass[other]>maxMass) {target=other;maxMass=mass[other];}
        }
        if(neighbors<=1 && target>=0) {
            mass[target]=Math.hypot(mass[target],mass[i]);mass[i]=0;
            if(edge>=0) matrix[edge]=0;
        }
    }
    for(let d=0;d<3;d++) for(let i=0;i<n-strides[d];i++) {
        const j=i+strides[d],idx=(d+1)*n+i,g=matrix[idx];
        if(!g) continue;
        matrix[idx]=g/(mass[i]*mass[j]);
        matrix[i]+=g/(mass[i]*mass[i]);
        matrix[j]+=g/(mass[j]*mass[j]);
    }
    for(let i=0;i<n;i++) upper=Math.max(upper,2*matrix[i]);
    const labels=new Uint32Array(n),queue=new Int32Array(n);
    let components=0;
    for(let i=0;i<n;i++) {
        if(!mass[i] || labels[i]) continue;
        labels[i]=++components;queue[0]=i;
        let end=1;
        for(let head=0;head<end;head++) {
            const a=queue[head];
            for(let d=0;d<3;d++) for(const direction of [-1,1]) {
                const b=a+direction*strides[d];
                if(b<0 || b>=n || labels[b] || !matrix[(d+1)*n+Math.min(a,b)]) continue;
                labels[b]=components;queue[end++]=b;
            }
        }
    }
    return {axes,basis,n,nx,ny,nz,mass,matrix,upper,components,labels};
}

export function interpolation(grid,p) {
    const pairs=grid.axes.map((a,d)=>{
        const x=dot(grid.basis[d],p), centers=a.centers;
        let lo=0,hi=centers.length-1;
        while(hi-lo>1) {
            const mid=(lo+hi)>>1;
            if(centers[mid]<x) lo=mid; else hi=mid;
        }
        const t=lo===hi?0:Math.max(0,Math.min(1,(x-centers[lo])/(centers[hi]-centers[lo])));
        return [[lo,1-t],[hi,t]];
    });
    const indices=[],weights=[];
    let total=0;
    for(const [k,z] of pairs[2]) for(const [j,y] of pairs[1]) for(const [h,x] of pairs[0]) {
        const i=(k*grid.ny+j)*grid.nx+h;
        const w=x*y*z;
        if(grid.mass[i] && w) { indices.push(i); weights.push(w); total+=w; }
    }
    if(!total) return {indices,weights};
    return {indices,weights:weights.map((w,j)=>w/(total*grid.mass[indices[j]]))};
}

function interpolateMode(modes,offset,indices,weights) {
    let sum=0;
    for(let j=0;j<indices.length;j++) {
        const index=indices[j];
        if(index>=0) sum+=weights[j]*modes[offset+index];
    }
    return sum;
}

export function modeSample(table,p) {
    const {indices,weights}=interpolation(table.grid,p);
    const length=table.packedLength??table.grid.n;
    if(table.indices) for(let j=0;j<indices.length;j++) indices[j]=table.indices[indices[j]];
    return table.frequencies.map((_,k)=>interpolateMode(table.modes,k*length,indices,weights));
}

function solveBlock(grid,cutoff,m,coarse,cycles,onProgress) {
    const {nx,ny,nz,n,matrix,upper}=grid;
    const w=workspace(),mt=w.allocate(matrix.length),q=w.allocate(n*m),work=w.allocate(n*Math.max(2,m));
    const small=w.allocate(2*m*m,8),values=w.allocate(m,8);
    w.view(mt,matrix.length).set(matrix);
    const basis=w.view(q,n*m), axes=grid.axes;
    const sizes=axes.map(a=>a.lines.at(-1)-a.lines[0]);
    const triplets=[];
    // Smooth trial vectors on the bounding box seed the coarse solve even for
    // nonrectangular rooms. All eigenvalues and modes come from the 3D operator.
    const radius=Math.cbrt(m/(sizes[0]*sizes[1]*sizes[2]))*2;
    for(let z=0;z<Math.min(nz,Math.ceil(sizes[2]*radius)+1);z++)
        for(let y=0;y<Math.min(ny,Math.ceil(sizes[1]*radius)+1);y++)
            for(let x=0;x<Math.min(nx,Math.ceil(sizes[0]*radius)+1);x++)
                triplets.push({terms:[x,y,z],rate:(x/sizes[0])**2+(y/sizes[1])**2+(z/sizes[2])**2});
    triplets.sort((a,b)=>a.rate-b.rate);
    for(let j=0;j<m;j++) {
        const terms=triplets[j].terms;
        const cos=axes.map((a,d)=>a.centers.map(v=>Math.cos(terms[d]*Math.PI*(v-a.lines[0])/sizes[d])));
        for(let z=0,i=0;z<nz;z++) for(let y=0;y<ny;y++) for(let x=0;x<nx;x++,i++)
            basis[j*n+i]=grid.mass[i]*cos[0][x]*cos[1][y]*cos[2][z];
    }
    if(coarse) {
        const count=Math.min(m,coarse.frequencies.length);
        for(let z=0,i=0;z<nz;z++) for(let y=0;y<ny;y++) for(let x=0;x<nx;x++,i++) {
            if(!grid.mass[i]) continue;
            const p=add(scale(grid.basis[0],axes[0].centers[x]),add(scale(grid.basis[1],axes[1].centers[y]),vec(0,0,axes[2].centers[z])));
            const {indices,weights}=interpolation(coarse.grid,p);
            if(!indices.length) continue;
            for(let k=0;k<count;k++) basis[k*n+i]=grid.mass[i]*interpolateMode(coarse.modes,k*coarse.grid.n,indices,weights);
        }
    }
    if(grid.components>1) for(let j=0;j<Math.min(m,grid.components);j++)
        for(let i=0;i<n;i++) basis[j*n+i]=grid.labels[i]===j+1?grid.mass[i]:0;
    w.api.ritz_modes(n,nx,ny,mt,m,q,work,small,values);
    const stopBand=Math.min((TAU*cutoff/SOUND_SPEED)**2*1.7,upper*0.75);
    // Thin furniture layers raise the spectral bound. Scale the Chebyshev degree
    // to keep the zero-frequency gain near cosh(4) or higher, with bounded work.
    const degree=Math.min(128,Math.max(14,Math.ceil(2*Math.sqrt(upper/stopBand))));
    for(let i=0;i<cycles;i++) {
        w.api.filter_modes(n,nx,ny,mt,m,q,work,stopBand,upper,degree);
        w.api.ritz_modes(n,nx,ny,mt,m,q,work,small,values);
        onProgress?.((i+1)/cycles);
    }
    const eigenvalues=new Float64Array(w.api.memory.buffer,values,m);
    const sorted=Array.from(eigenvalues,(lambda,i)=>({f:Math.sqrt(Math.max(0,lambda))*SOUND_SPEED/TAU,i}))
        .filter(v=>v.f<=cutoff).sort((a,b)=>a.f-b.f);
    const modes=new Float32Array(n*sorted.length);
    sorted.forEach(({i},k)=>modes.set(basis.subarray(i*n,(i+1)*n),k*n));
    return {grid,cutoff,frequencies:sorted.map((v,i)=>i===0||v.f<0.1?0:v.f),modes,workspaceBytes:w.api.memory.buffer.byteLength};
}

export const isRoomMemoryError=error=>/memory|allocation|array buffer|typed array length/i.test(error?.message);

export function solveModes(solids,options={}) {
    try {return solveOnce(solids,options);}
    catch(error) {
        if(!isRoomMemoryError(error)) throw error;
        return solveOnce(solids,{mobile:true,resolutionScale:0.7,onProgress:options.onProgress});
    }
}

function solveOnce(solids,options) {
    const geometry=resolveGeometry(solids);
    if(!(geometry.volume>0)) throw new RangeError('Room requires positive air volume');
    const cutoff=options.cutoff || (options.mobile?165:250)*Math.cbrt(50/geometry.volume)*(options.resolutionScale??1);
    const step=options.step || SOUND_SPEED/((options.mobile?8.2:9.5)*cutoff);
    const grid=makeGrid(solids,geometry,step,options.mobile?20000:48000);
    const k=TAU*cutoff/SOUND_SPEED;
    const estimate=geometry.volume*k**3/(6*Math.PI**2)+geometry.area*k*k/(16*Math.PI);
    const m=Math.max(4,Math.min(options.mobile?100:170,Math.ceil(estimate*1.28+12),Math.floor(grid.n/3)));
    const coarseGrid=makeGrid(solids,geometry,step*2.1,9000);
    const coarse=solveBlock(coarseGrid,cutoff*1.15,Math.min(m,Math.floor(coarseGrid.n/2)),null,2);
    options.onProgress?.(0.24);
    const result=solveBlock(grid,cutoff,m,coarse,options.cycles??3,t=>options.onProgress?.(0.24+0.76*t));
    delete grid.labels;
    result.peakBytes=result.workspaceBytes+result.modes.byteLength+grid.matrix.byteLength+grid.mass.byteLength+
        coarse.workspaceBytes+coarse.modes.byteLength+coarseGrid.matrix.byteLength+coarseGrid.mass.byteLength;
    return result;
}

const residualCache=new WeakMap();
export function residualField(table,p) {
    if(table.fields) {
        const field=table.fields[[p.x,p.y,p.z].join(',')];
        if(!field) throw new RangeError('Missing fixed receiver correction');
        return field;
    }
    let state=residualCache.get(table);
    const {n,nx,ny,matrix}=table.grid;
    if(!state) {
        const w=workspace(),mt=w.allocate(matrix.length),q=w.allocate(table.modes.length),rhs=w.allocate(n);
        const out=w.allocate(n),work=w.allocate(2*n);
        w.view(mt,matrix.length).set(matrix); w.view(q,table.modes.length).set(table.modes);
        state={w,mt,q,rhs,out,work,fields:new Map()};
        residualCache.set(table,state);
    }
    const key=[p.x,p.y,p.z].join(',');
    if(state.fields.has(key)) return state.fields.get(key);
    const {w,mt,q,rhs,out,work}=state;
    const weights=interpolation(table.grid,p),v=w.view(rhs,n);
    v.fill(0); weights.indices.forEach((idx,j)=>v[idx]+=weights.weights[j]);
    w.api.residual_field(n,nx,ny,mt,table.frequencies.length,q,rhs,out,work,48);
    const result=w.view(out,n).slice();
    if(state.fields.size>=14) state.fields.delete(state.fields.keys().next().value);
    state.fields.set(key,result);
    return result;
}
