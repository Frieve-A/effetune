import { vec,add,sub,scale,dot } from './geometry.js';
import { sceneObjects,acousticGeometry,boundaryEnergies } from './acoustics.js';
import { residualField } from './modal.js';
import { perturb,VARIANTS } from './prediction.js';

// Transfer only the cells reachable by the search, surface-mounted treatments,
// and initial arrangements. Keep the expensive operator and global mode vectors
// in the interactive worker. Finalists with new receiver positions get their
// exact static correction there, using the existing full table.
export function optimizerTable(project,layout,table) {
    const grid=table.grid,geometry=acousticGeometry(table,project,layout);
    const objects=sceneObjects(project,layout),seats=objects.filter(o=>o.type==='seat');
    const sources=objects.filter(o=>['speaker','subwoofer'].includes(o.type));
    const anywhere=objects.some(o=>o.mobility==='free' && o.placement.kind==='free');
    const indices=new Int32Array(grid.n).fill(-1),keep=[];
    const margin=Math.max(...grid.axes.flatMap(a=>a.widths))+0.05;
    const boxes=objects.flatMap(o=>{
        const p=project.current[o.id];
        const motion=o.mobility==='limited'?0.65:0.05;
        const points=[o.center,o.pose];
        if(p?.kind==='free') points.push(p);
        return points.map(point=>({point,radius:motion+Math.max(o.width,o.height,o.depth)+margin}));
    });
    for(let z=0,i=0;z<grid.nz;z++) for(let y=0;y<grid.ny;y++) for(let x=0;x<grid.nx;x++,i++) {
        if(!grid.mass[i]) continue;
        const p=add(scale(grid.basis[0],grid.axes[0].centers[x]),
            add(scale(grid.basis[1],grid.axes[1].centers[y]),vec(0,0,grid.axes[2].centers[z])));
        const reachable=anywhere || boxes.some(({point,radius})=>
            Math.max(Math.abs(point.x-p.x),Math.abs(point.y-p.y),Math.abs(point.z-p.z))<=radius);
        if(!reachable && !geometry.faces.some(f=>Math.abs(dot(sub(p,f.center),f.normal))<0.65+margin)) continue;
        indices[i]=keep.length;keep.push(i);
    }
    const m=table.frequencies.length,n=keep.length,modes=new Float32Array(m*n);
    for(let j=0;j<m;j++) for(let i=0;i<n;i++) modes[j*n+i]=table.modes[j*grid.n+keep[i]];
    const fields={};
    for(const seat of seats) for(let i=0;i<sources.length;i++) for(const v of VARIANTS) {
        const point=perturb(seat.center,i+1,-v.position);
        const key=[point.x,point.y,point.z].join(',');
        if(!fields[key]) {
            const field=residualField(table,point);
            fields[key]=Float32Array.from(keep,k=>field[k]);
        }
    }
    return {grid:{...grid,mass:grid.mass.slice(),matrix:undefined},modes,indices,packedLength:n,fields,
        frequencies:table.frequencies,cutoff:table.cutoff,boundaryEnergies:boundaryEnergies(table,geometry)};
}
