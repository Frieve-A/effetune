import { faceMaterial } from './materials.js';
import { surfaceRegions } from './acoustics.js';
import { add, sub, scale, mix, dot, cross, unit, distance, volumeInAir, rotationAxes } from './geometry.js';
import { axisX, axisY, axisZ, axesFor, collides, furnitureParts, objectFaces, deg, isActive, LIMITED_TRAVEL, objectWallDistances, scenePlacement, supportHeight, worldPose } from './placement.js';
import { roomGeometry, solidDimensions } from './model.js';
import { point } from './templates.js';
import { faceLabel } from './face-labels.js';
import { CHANNEL_COLORS } from '../measurement/channel-colors.js';
import { makeProjection, nearFace, cutPolygon, openingFace, solidPoint, solidLocal, screenAxes, dimKeys,
    circlePoint, suitableForTilt, screenDistance } from './view-geometry.js';
import { roomViewTargets, sameRoomPart } from './room-view-targets.js';
import { drawCanvasLabels } from './canvas-labels.js';
import { displayText } from './display-values.js';

export const palette = key => window.ThemePalette?.get(key) ?? '';
const colorChannels = color => color.match(/[\d.]+/g)?.slice(0, 3).map(Number) ?? [0, 0, 0];
export const dimText = (value, unit) => unit === 'in' ? displayText('length', value / 0.0254) + ' in' :
    displayText('length', value * 100) + ' cm';
const midScreen = (a, b) => ({ x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 });

export function makeScene(session, projection, section) {
    const { project, layout } = session, geometry = roomGeometry(project.room);
    const entries = project.objects.filter(o => project[layout][o.id]).map(object => {
        const placement = project[layout][object.id], pose = worldPose(project, object, placement, geometry, layout);
        if (!pose) return null;
        const faces = objectFaces(object, placement, pose, geometry);
        const corners = [...new Set(faces.flatMap(f => f.vertices))], center = scale(corners.reduce(add,point()),1/corners.length);
        const valid = volumeInAir(project.room.solids,geometry,faces);
        return { object, pose, placement, center, corners, faces, valid };
    }).filter(Boolean);
    for (let i=0;i<entries.length;i++) for (let j=0;j<i;j++) {
        const a=entries[i],b=entries[j];
        if (collides({...a.object,pose:a.pose,placement:a.placement},{...b.object,pose:b.pose,placement:b.placement},geometry)) a.valid=b.valid=false;
    }
    const clip = vertices => projection.type === 'section' ? cutPolygon(vertices, section.a, projection.toward) :
        { visible: vertices, cut: [] };
    const openings = project.room.openings.map(o => openingFace(o, geometry)).filter(Boolean);
    const scene={geometry,entries,openings,clip};
    if(session.tab==='room')scene.room=roomViewTargets(project.room,scene,projection,section);
    return scene;
}

function paintPath(ctx, points, color, fill = false, closed = false) {
    if (!points.length) return;
    ctx.beginPath(); ctx.moveTo(points[0].x, points[0].y);
    for (const p of points.slice(1)) ctx.lineTo(p.x, p.y);
    if (closed) ctx.closePath();
    if (fill) { ctx.fillStyle = color; ctx.fill(); }
    else { ctx.strokeStyle = color; ctx.stroke(); }
}

function label(ctx, p, str, color) {
    ctx.font = '12px Arial, sans-serif';
    const width = ctx.measureText(str).width;
    ctx.fillStyle = palette('graph-base'); ctx.globalAlpha *= 0.87;
    ctx.fillRect(p.x - width / 2 - 3, p.y - 8, width + 6, 16); ctx.globalAlpha /= 0.87;
    ctx.fillStyle = color; ctx.textAlign = 'center'; ctx.textBaseline = 'middle';
    ctx.fillText(str, p.x, p.y);
}

function mapScale(kind,min,max) {
    const neutral=colorChannels(palette('graph-base')),low=colorChannels(palette('danger'));
    const high=colorChannels(palette(kind==='placement'?'success':kind==='seats'?'warning':'accent'));
    return value=>{
        const negative=kind==='placement' && value<0;
        const ratio=kind==='placement'?value/(negative?Math.min(-.001,min):Math.max(.001,max)):
            (value-min)/Math.max(.001,max-min);
        return neutral.map((c,i)=>Math.round(c+((negative?low:high)[i]-c)*Math.min(1,Math.max(0,ratio))));
    };
}
const mapCss=channels=>'rgba('+channels.join(',')+', 0.72)'; // theme-allow: Serialize interpolated active theme tokens with the same opacity as the map pixels.
export function mapGradient(kind,min,max) {
    const color=mapScale(kind,min,max),stops=[[min,0]];
    if(kind==='placement' && min<0 && max>0) stops.push([0,100*(-min)/(max-min)]);
    stops.push([max,100]);
    return 'linear-gradient(to right, '+stops.map(([v,t])=>mapCss(color(v))+' '+t+'%').join(', ')+')';
}
function heatImage(map,color) {
    const canvas = document.createElement('canvas'); canvas.width = map.columns; canvas.height = map.rows;
    const ctx = canvas.getContext('2d'), data = ctx.createImageData(map.columns, map.rows);
    for (let i = 0; i < map.values.length; i++) {
        const value = map.values[i];
        if (!Number.isFinite(value)) continue;
        const faded=map.outside?.[i>>3] & (1<<(i&7));
        data.data.set([...color(value),faded?55:184],i*4);
    }
    ctx.putImageData(data, 0, 0);
    return canvas;
}

function drawGrid(ctx,projection,grid) {
    const {width,height,pixels,project}=projection;
    const origin=project(point());
    // Thin the display at low zoom without changing the snap interval.
    const spacing=grid*pixels;
    const step=spacing*Math.max(1,2**Math.ceil(Math.log2(9/spacing)));
    if(!Number.isFinite(step)||step<=0)return;
    const start=v=>((v%step)+step)%step;
    ctx.save();
    ctx.fillStyle=palette('text-muted');
    ctx.globalAlpha=.52;
    ctx.beginPath();
    for(let x=start(origin.x);x<width;x+=step)for(let y=start(origin.y);y<height;y+=step){
        ctx.moveTo(x+1,y);
        ctx.arc(x,y,1,0,2*Math.PI);
    }
    ctx.fill();
    ctx.restore();
}

function drawMap(view) {
    const { map } = view.results;
    if (!view.primary || !map || !map.origin || !map.u || !map.v) return;
    const ctx = view.context, projection=view.projection,proj=projection.project;
    const visible=p=>!projection.nearPlane||projection.inFront(p);
    const kind=view.results.overlay,color=mapScale(kind,map.min,map.max);
    const paintScore=value=>mapCss(color(value));
    if (map.markers?.length) {
        for (const m of map.markers) {
            if(!visible(m.point))continue;
            ctx.save();if(!m.within)ctx.globalAlpha=.3;
            const p=proj(m.point);ctx.beginPath();ctx.arc(p.x,p.y,6,0,Math.PI*2);
            ctx.fillStyle=paintScore(m.value);ctx.fill();
            label(ctx,{x:p.x,y:p.y-12},(m.value>0?'+':'')+m.value.toFixed(1),paintScore(m.value));
            ctx.restore();
        }
        for (let i=1;i<(map.strip?.length||0);i++) {
            const a=map.strip[i-1],b=map.strip[i];
            ctx.save();ctx.lineWidth=5;if(!a.within||!b.within)ctx.globalAlpha=.3;
            const segment=projection.nearPlane?projection.clipSegment(a.point,b.point):[a.point,b.point];
            if(segment)paintPath(ctx,segment.map(proj),paintScore(b.value));
            ctx.restore();
        }
    }
    if (!map.values?.length) return;
    const theme=document.documentElement.dataset.theme;
    if(view.heat?.map!==map || view.heat.theme!==theme || view.heat.kind!==kind)
        view.heat={map,theme,kind,image:heatImage(map,color)};
    const world = (x, y) => add(map.origin, add(scale(map.u, x * map.width), scale(map.v, y * map.height)));
    const cells = view.type === '3d' ? 8 : 1;
    for (let i = 0; i < cells; i++) for (let j = 0; j < cells; j++) {
        const bounds=[world(i/cells,j/cells),world((i+1)/cells,j/cells),world(i/cells,(j+1)/cells)];
        if(projection.nearPlane&&(!bounds.every(visible)||!visible(world((i+1)/cells,(j+1)/cells))))continue;
        const [a,b,c]=bounds.map(proj);
        ctx.save(); ctx.transform(b.x - a.x, b.y - a.y, c.x - a.x, c.y - a.y, a.x, a.y);
        if(kind==='placement')ctx.imageSmoothingEnabled=false;
        // The solver samples both endpoints. Map the centers of the first and last texels to them.
        const dx=(map.columns-1)/cells,dy=(map.rows-1)/cells;
        ctx.drawImage(view.heat.image,0.5+i*dx,0.5+j*dy,dx,dy,0,0,1,1);ctx.restore();
    }
    const target=kind==='placement'&&view.type==='plan'?view.scene.entries.find(entry=>entry.object.id===map.id):null;
    const anchor=map.movementOrigin;
    if(target&&anchor?.kind==='free'){
        const corners=[[-1,-1],[1,-1],[1,1],[-1,1]].map(([x,y])=>proj(add(target.pose,
            point(anchor.x-target.pose.x+x*LIMITED_TRAVEL,anchor.y-target.pose.y+y*LIMITED_TRAVEL))));
        ctx.save();ctx.setLineDash([2,3]);paintPath(ctx,corners,palette('text-primary'),false,true);ctx.restore();
    }
}

function objectDecoration(object,pose) {
    const [right,forward,up]=pose.axes,{width,depth,height,type,subtype}=object;
    const world=(x,y,z)=>add(pose,add(scale(right,x*width),add(scale(forward,y*depth),scale(up,z*height))));
    const top=(x,y)=>world(x,y,1.002);
    const strokes=[];
    const line=(...coords)=>strokes.push(coords.map(([x,y])=>top(x,y)));
    const circle=make=>Array.from({length:13},(_,i)=>make(i*Math.PI/6));
    if(type==='speaker' || type==='subwoofer'){
        line([-.42,.4],[.42,.4]);
        const radius=type==='speaker'?.19:.30;
        strokes.push(circle(angle=>top(radius*Math.cos(angle),radius*Math.sin(angle))));
    }else if(subtype==='sofa'){
        line([-.39,-.49],[-.39,.34],[.39,.34],[.39,-.49]);
        line([-.39,-.27],[.39,-.27]);
        for(const x of [-.13,.13])line([x,-.27],[x,.34]);
    }else if(type==='seat'){
        line([-.40,.30],[-.40,-.34],[.40,-.34],[.40,.30]);
    }else if(subtype==='bookshelf' || subtype==='cabinet' || type==='diffuser'){
        for(const depth of [-.27,0,.27])line([-.40,depth],[.40,depth]);
    }else if(type==='curtain'){
        line(...Array.from({length:9},(_,i)=>[i*.10-.40,i%2?.32:-.32]));
    }else if(type==='rug'){
        line([-.40,-.37],[-.40,.37],[.40,.37],[.40,-.37],[-.40,-.37]);
    }else if(['panel','trap','exclusion'].includes(type)){
        line([-.36,-.36],[.36,.36]);
        if(type==='exclusion')line([-.36,.36],[.36,-.36]);
        else line([-.36,-.02],[.02,.36]);
    }
    return strokes;
}

// Round each cushion by projecting the edges of a subdivided box onto a smaller
// box plus a constant radius. Neighbouring faces share positions and normals.
function cushion(face,radius,color,fabric,surfaces) {
    const [a,b,,d]=face.vertices, u=unit(sub(b,a)), v=unit(sub(d,a));
    const w=distance(a,b), h=distance(a,d);
    const grid=[0,radius,h-radius,h].map(y=>[0,radius,w-radius,w].map(x=>{
        const px=Math.max(radius,Math.min(w-radius,x)),py=Math.max(radius,Math.min(h-radius,y));
        const core=add(a,add(scale(u,px),scale(v,py)));
        const normal=unit(add(scale(face.normal,radius),add(scale(u,x-px),scale(v,y-py))));
        return {p:add(core,scale(sub(normal,face.normal),radius)),normal};
    }));
    for(let i=0;i<3;i++)for(let j=0;j<3;j++){
        const quad=[grid[i][j],grid[i][j+1],grid[i+1][j+1],grid[i+1][j]];
        surfaces.push({face:{vertices:quad.map(q=>q.p)},normals:quad.map(q=>q.normal),color,fabric});
    }
}

function roomSurfaces(room,face,highlight,color) {
    const wall={face,shell:true,material:faceMaterial(room,face),highlight,color};
    if(!room.openings.some(o=>o.faceId===face.id))return [wall];
    const surfaces=[],{origin,u,v}=face.frame;
    // Use the exposed wall fragments, without treating curtains as part of the wall.
    for(const {vertices,object} of surfaceRegions({room,objects:[]},face)) {
        if(!object) {
            surfaces.push({...wall,face:{...face,vertices}});
            continue;
        }
        const passage=object.type==='open';
        const offset=scale(face.normal,passage ? .085 : .045);
        const back=vertices.map(p=>add(p,offset));
        if(!passage)surfaces.push({face:{...face,vertices:back},opening:object,color});
        // Only the perimeter needs jambs. Internal cuts between wall fragments stay invisible.
        for(const [i,a] of vertices.entries()) {
            const j=(i+1)%vertices.length,b=vertices[j],mid=sub(mix(a,b,.5),origin);
            const x=dot(mid,u)-object.u,y=dot(mid,v)-object.v;
            let normal;
            if(Math.abs(Math.abs(x)-object.width/2)<1e-6)normal=scale(u,-Math.sign(x));
            else if(Math.abs(Math.abs(y)-object.height/2)<1e-6)normal=scale(v,-Math.sign(y));
            else continue;
            surfaces.push({face:{vertices:[a,b,back[j],back[i]],normal},color:passage?'#89929d':'#b9b4a9'}); // theme-allow: Fixed jamb finishes distinguish passage openings from other openings.
        }
    }
    return surfaces;
}

// Add finish details to the same structural parts used by the acoustic model.
function previewSurfaces(entry,color,eye,neutral) {
    const {object,pose,placement}=entry;
    const {type,subtype,width,depth,height}=object;
    const [right,forward,up]=pose.axes;
    const local=(x,y,z)=>add(pose,add(scale(right,x),add(scale(forward,y),scale(up,z))));
    const surfaces=[],trim=palette('surface-22');
    const finishes={oak:'#c39261',dark:'#343945',metal:'#818997',cloth:'#6c9498',linen:'#e4d8c6',glass:'#172331'}; // theme-allow: Furniture finishes represent physical materials across app themes.
    const paint=(size,base,tint,finish)=>{
        const soft=finish==='cloth'||finish==='linen';
        for(const face of objectFaces(size,placement,base)){
            if(soft){
                const radius=Math.min(.055,.32*size.width,.32*size.depth,.32*size.height);
                cushion(face,radius,tint,neutral&&subtype==='sofa'?'sofa':true,surfaces);
            }else surfaces.push({face,color:tint,slat:neutral?finish:null});
        }
    };
    const box=(x,y,z,w,d,h,tint=color,finish)=>{
        const base={...local(x*width,y*depth,z*height),axes:pose.axes};
        if(!finish&&subtype==='sofa'&&tint===color)finish='cloth';
        paint({width:w*width,depth:d*depth,height:h*height},base,neutral?tint:color,finish);
    };
    const parts=furnitureParts(object,pose);
    if(parts.length){
        for(const part of parts)paint(part,part.pose,neutral?finishes[part.finish]:color,part.finish);
        if(subtype==='bed'){
            for(const x of [-.235,.235])box(x,-.29,.58,.42,.21,.12,finishes.linen,'linen');
            box(0,.17,.58,.99,.64,.07,'#527583','cloth'); // theme-allow: Fixed bedspread fabric color.
            box(0,-.1,.65,.99,.105,.035,finishes.linen,'linen');
        }
        return surfaces;
    }
    if(type==='seat'){
        if(distance(eye,pose)<.001)return [];
        // Center the head at ear height, including when the seat is rotated.
        const sphere=(x,y,z,rx,ry,rz,segments)=>{
            const ring=latitude=>Array.from({length:segments},(_,i)=>{
                const a=i*2*Math.PI/segments;
                const normal=point(Math.cos(latitude)*Math.cos(a),Math.cos(latitude)*Math.sin(a),Math.sin(latitude));
                return local(x+rx*normal.x,y+ry*normal.y,z+rz*normal.z);
            });
            let lower=ring(-Math.PI/2);
            const center=local(x,y,z);
            for(let j=1;j<=segments/2;j++){
                const upper=ring(-Math.PI/2+j*2*Math.PI/segments);
                for(let i=0;i<segments;i++){
                    const k=(i+1)%segments,vertices=[lower[i],lower[k],upper[k],upper[i]];
                    const normals=vertices.map(p=>unit(sub(p,center)));
                    surfaces.push({face:{vertices},normals,color});
                }
                lower=upper;
            }
        };
        sphere(0,0,0,.104,.113,.128,20);
        for(const side of [-1,1])sphere(side*.104,0,0,.018,.026,.038,8);
        sphere(0,.108,-.015,.018,.024,.023,8);
    }else if(subtype==='sofa'){
        box(0,0,.025,.91,.87,.12,trim);
        box(0,0,.115,1,1,.19);
        box(0,-.415,.29,1,.17,.59);
        for(const side of [-1,1])box(side*.44,.085,.28,.12,.83,.43);
        for(const x of [-.26,0,.26]){
            box(x,.115,.30,.255,.76,.22);
            box(x,-.235,.50,.255,.21,.5);
        }
    }else if(subtype==='tv'){
        box(0,-.05,0,1,.9,1,finishes.dark);
        box(0,.45,.035,.974,.1,.944,finishes.glass,'glass');
        box(0,.46,.013,.044,.03,.006,finishes.metal);
    }else if(subtype==='cushion'){
        box(0,0,0,1,1,1,'#cc8959','cloth'); // theme-allow: Fixed cushion fabric color.
    }else if(type==='trap' && subtype==='membrane'){
        box(0,-.04,0,1,.92,1,finishes.dark);
        box(0,.46,.013,.94,.08,.974,'#997554','oak'); // theme-allow: Fixed oak finish for the trap face.
    }else if(subtype==='panel'){
        box(0,0,0,1,1,1,'#738798','cloth'); // theme-allow: Fixed panel fabric color.
    }else if(subtype==='tatami'){
        box(0,0,0,1,1,1,'#c8bd84','cloth'); // theme-allow: Fixed woven tatami surface color.
        for(const x of [-.478,.478])box(x,0,0,.044,1.01,1,'#394c41'); // theme-allow: Fixed tatami binding color.
    }else if(subtype==='blind'){
        for(let i=0;i<20;i++)box(0,0,i/20,1,1,.044,i%2?'#c8bba4':'#ddcfb8'); // theme-allow: Alternating fixed finishes distinguish adjacent blind slats.
        for(const x of [-.32,.32])box(x,.46,0,.008,.08,1,trim);
    }else if(subtype==='skyline'){
        for(let i=0;i<7;i++)for(let j=0;j<7;j++){
            const d=.2+.8*((i*i+j*j)%7)/6;
            box((i-3)/7,(d-1)/2,j/7,.142,d,.142,finishes.oak,'oak');
        }
    }else if(subtype==='hybrid'){
        box(0,-.1,0,1,.8,1,finishes.dark,'cloth');
        for(let i=0;i<10;i++)box((i-4.5)/10,.4,0,.062,.2,1,finishes.oak,'oak');
    }else if(subtype==='reflector'||subtype==='partition'||subtype==='freestanding'){
        const wood=subtype==='reflector';
        box(0,0,0,.94,.9,1,wood?finishes.oak:finishes.cloth,wood?'oak':'cloth');
        for(const x of [-.485,.485])box(x,0,0,.03,1,1,finishes.dark);
        if(subtype==='partition')for(const x of [-.16,.16])box(x,0,0,.016,.98,1,finishes.dark);
        if(subtype==='freestanding')for(const x of [-.32,.32])box(x,0,0,.14,1,.045,finishes.dark);
    }else if(subtype==='bookshelf'){
        box(0,-.47,0,1,.06,1,finishes.dark);
        for(const x of [-.475,.475])box(x,0,0,.05,1,1,finishes.oak,'oak');
        for(let i=0;i<=5;i++)box(0,0,.193*i,.9,1,.035,finishes.oak,'oak');
        const spines=['#556a75','#aa6145','#c19b6b','#3b5557','#b8ac96']; // theme-allow: Fixed book spine colors represent the books on the shelf.
        for(let row=0;row<5;row++)for(let i=0;i<12-row%3;i++){
            box(-.407+i*.071,.05,.035+.193*row,.066,.8,.11+.008*((3*i+row)%6),spines[(i+row*3)%5]);
        }
    }else if(subtype==='cabinet'){
        box(0,-.04,0,1,.92,1,finishes.dark);
        for(const side of [-1,1]){
            box(side*.25,.45,.02,.48,.06,.96,finishes.oak,'oak');
            box(side*.06,.49,.45,.025,.02,.14,finishes.metal);
        }
    }else if(type==='curtain' && subtype==='thin' && neutral){
        // A single sheet avoids blending the front and back of a closed box twice.
        const face=entry.faces.find(f=>dot(f.normal,forward)>.99);
        surfaces.push({face,color,front:entry});
    }else if(type==='curtain'||type==='diffuser'){
        const count=type==='curtain'?16:9;
        for(let i=0;i<count;i++){
            const d=type==='curtain'?(i%2?.55:1):.25+.75*((i*i)%11)/9;
            box((i+.5)/count-.5,(d-1)/2,0,1/count,d,1,i%2?color:trim,type);
        }
    }else{
        for(const face of entry.faces){
            const front=(type==='speaker'||type==='subwoofer') && dot(face.normal,forward)>.99;
            const rug=type==='rug' && neutral && dot(face.normal,forward)>.99;
            surfaces.push({face,color,front:front||rug?entry:null,fabric:['rug','panel','trap'].includes(type)});
        }
    }
    return surfaces;
}

export function drawScene(view) {
    const { session, projection, scene, context: ctx } = view;
    const { project, layout } = session, { entries, geometry, clip, openings } = scene;
    const accent = palette('accent'), muted = palette('text-muted'), text = palette('text-primary');
    const wire = palette('graph-grid-strong');
    const proj = projection.project, in3D = view.type === '3d', roomTab = session.tab === 'room';
    const layoutPlan=view.type==='plan' && !roomTab && view.results.overlay==='layout';
    const near=projection.nearPlane,visible=p=>!near||projection.inFront(p);
    const segment=(a,b)=>near?projection.clipSegment(a,b):[a,b];
    view.handles = [];
    const dimensionLabels=[];
    const path = (points, color, fill, closed) => {
        if(!near||points.every(visible))return paintPath(ctx,points.map(proj),color,fill,closed);
        if(fill)return paintPath(ctx,cutPolygon(points,near.origin,near.normal).visible.map(proj),color,true,closed);
        ctx.beginPath();ctx.strokeStyle=color;
        const end=closed?points.length:points.length-1;
        for(let i=0;i<end;i++){
            const clipped=segment(points[i],points[(i+1)%points.length]);
            if(!clipped)continue;
            const [a,b]=clipped.map(proj);
            ctx.moveTo(a.x,a.y);ctx.lineTo(b.x,b.y);
        }
        ctx.stroke();
    };
    const line = (a, b, color) => path([a, b], color);
    const handle = (world, descriptor, shape = 'square') => {
        if(!visible(world))return;
        const p = proj(world), size = shape === 'vertex' ? 4 : 5;
        view.handles.push({ ...descriptor, world, screen: p });
        ctx.fillStyle = descriptor.color || accent; ctx.strokeStyle = palette('on-accent');
        ctx.lineWidth = descriptor.selection && (sameRoomPart(descriptor.selection,view.hover?.selection)||
            sameRoomPart(descriptor.selection,session.roomSelection)) ? 2 : 1;
        if (shape === 'circle' || shape === 'vertex') {
            ctx.beginPath(); ctx.arc(p.x, p.y, size, 0, 2 * Math.PI); ctx.fill(); ctx.stroke();
        } else { ctx.fillRect(p.x - size, p.y - size, size * 2, size * 2); ctx.strokeRect(p.x - size, p.y - size, size * 2, size * 2); }
    };
    function dimension(a, b, value, name='', stroke=muted) {
        const clipped=segment(a,b);
        if(!clipped)return;
        const [pa,pb]=clipped.map(proj);
        if (screenDistance(pa, pb) < 9) return;
        if(layoutPlan && !name){
            const inset=11/screenDistance(pa,pb);
            if(inset<.5)line(mix(a,b,inset),mix(b,a,inset),stroke);
        }else{
            ctx.setLineDash([3,3]);line(a,b,stroke);ctx.setLineDash([]);
        }
        dimensionLabels.push({...midScreen(pa,pb),strength:name?2:1,color:text,text:(name?name+' · ':'')+dimText(value,project.unit)});
    }
    const sourceColor = object => {
        if (object.type === 'speaker') return CHANNEL_COLORS[object.channel==='R'?1:0];
        if (object.type === 'subwoofer') return CHANNEL_COLORS[2];
        if (object.type === 'seat') return palette('warning');
        if (['panel','trap','curtain','rug','diffuser'].includes(object.type)) return palette('success');
        return palette('surface-51');
    };
    const invalid = entry => isActive(entry.placement) && (!entry.valid || entry.placement.detached);
    const targets=scene.room;
    const emphasized=sel=>sel && (sameRoomPart(sel,view.hover?.selection)||sameRoomPart(sel,session.roomSelection));
    const roomFaceActive=face=>face.solidId===session.listHover?.solidId || emphasized(face.selection);
    if (in3D) {
        const tinted=new Set(targets?.faces.filter(roomFaceActive).map(f=>f.id));
        view.gl.render(projection, [...geometry.faces.flatMap(face=>nearFace(face,projection)?[]:
            roomSurfaces(project.room,face,tinted.has(face.id),accent)),
            ...entries.flatMap(e=>{
                const active=isActive(e.placement);
                const selected=!roomTab && session.selection.includes(e.object.id);
                const color=invalid(e)?palette('danger'):selected?accent:sourceColor(e.object);
                return previewSurfaces(e,active?color:palette('surface-14'),projection.eye,active&&!invalid(e)&&!selected);
            })],scene);
    } else if(targets) {
        for(const f of targets.faces.slice().sort((a,b)=>proj(b.center).depth-proj(a.center).depth)) {
            const active=roomFaceActive(f);
            ctx.globalAlpha=active ? .32 : 1;
            path(f.vertices,active?accent:palette(f.selection?'surface-22':'surface-14'),true,true);
        }
        ctx.globalAlpha=1;
    } else {
        ctx.globalAlpha = 0.7;
        for (const face of geometry.faces) {
            const { visible } = clip(face.vertices);
            if (dot(face.normal, projection.toward) < -0.01) path(visible, palette('surface-14'), true, true);
        }
        ctx.globalAlpha = 1;
    }
    if (!['layout','reflections'].includes(view.results.overlay)) drawMap(view);
    if(session.grid && !in3D)drawGrid(ctx,projection,session.grid);
    ctx.lineWidth = 1;
    for (const face of targets||in3D?[]:geometry.faces) {
        const { visible, cut } = clip(face.vertices);
        ctx.globalAlpha = 0.8;
        if(layoutPlan && face.normal.z<-.99){
            ctx.lineWidth=4;
            path(visible,wire,false,true);
            ctx.lineWidth=1;
        }else path(visible,wire,false,true);
        if (cut.length >= 2) { ctx.lineWidth = 2.5; path(cut, text); ctx.lineWidth = 1; }
    }
    ctx.globalAlpha = 1;
    if(in3D&&!targets){
        const hidden=new Set(geometry.faces.filter(f=>nearFace(f,projection)).map(f=>f.id));
        ctx.globalAlpha=.38;
        for(const edge of geometry.edges){
            if(edge.faces.every(id=>hidden.has(id)))continue;
            line(edge.a,edge.b,wire);
        }
        ctx.globalAlpha=1;
    }
    if(view.type==='plan'){
        const origin=proj(point());
        paintPath(ctx,[{x:origin.x-4,y:origin.y},{x:origin.x+4,y:origin.y}],muted);
        paintPath(ctx,[{x:origin.x,y:origin.y-4},{x:origin.x,y:origin.y+4}],muted);
    }
    for (const o of targets||in3D?[]:openings) {
        ctx.setLineDash([4, 3]); path(clip(o.vertices).visible, palette('warning'), false, true); ctx.setLineDash([]);
    }
    const facesCamera=face=>in3D ? dot(face.normal,sub(projection.eye,face.center))>0 : dot(face.normal,projection.toward)>1e-7;
    for (const entry of (view.type==='ceiling'?[]:entries.slice()).sort((a, b) => proj(b.center).depth - proj(a.center).depth)) {
        const selected = !roomTab && session.selection.includes(entry.object.id);
        const active=isActive(entry.placement), rug=entry.object.type==='rug';
        const outline=invalid(entry)||entry.object.type==='exclusion'?palette('danger'):selected?accent:muted;
        if(in3D && (['seat','furniture','curtain','diffuser','panel'].includes(entry.object.type) ||
            entry.object.subtype==='tatami'))continue;
        const reference=roomTab&&!in3D;
        let any = false;
        for (const face of entry.faces) {
            if (!facesCamera(face)) continue;
            const { visible } = clip(face.vertices);
            if (!visible.length) continue;
            any = true;
            if (!in3D && active) {
                ctx.globalAlpha=rug || reference ? .15 : view.results.map ? .25 : selected ? .9 : .65;
                const color=sourceColor(entry.object);
                if(layoutPlan){
                    ctx.save();
                    ctx.shadowColor=palette('graph-base');ctx.shadowBlur=10;ctx.shadowOffsetY=4;
                    path(visible,color,true,true);
                    ctx.restore();
                }else path(visible,color,true,true);
            }
            ctx.globalAlpha=reference?.3:!active?.55:1;
            if(!active)ctx.setLineDash([4,3]);
            if(!in3D||selected||invalid(entry)||!active||entry.object.type==='exclusion')path(visible,outline,false,true);
            if(!active)ctx.setLineDash([]);
            ctx.globalAlpha=1;
        }
        if (!any) continue;
        if(view.type==='plan' && active && !reference){
            const decoration=objectDecoration(entry.object,entry.pose);
            ctx.globalAlpha=.75;
            for(const stroke of decoration)path(stroke,text);
            ctx.globalAlpha=1;
        }
        const name = entry.object.channel || (entry.object.type === 'seat' ? '◎' : null);
        if (name&&!reference&&visible(entry.center)) {
            const p=proj(entry.center);
            if((in3D||layoutPlan) && entry.object.channel){
                if(in3D){
                    const top=entry.corners.filter(visible).map(c=>proj(c).y);
                    if(top.length)p.y=Math.min(...top)-13;
                }
                const color=sourceColor(entry.object);
                ctx.save();
                ctx.beginPath();ctx.arc(p.x,p.y,9,0,2*Math.PI);
                ctx.fillStyle=palette('graph-base');ctx.fill();
                ctx.strokeStyle=color;ctx.lineWidth=1.6;ctx.stroke();
                ctx.font='bold 11px Arial, sans-serif';ctx.textAlign='center';ctx.textBaseline='middle';
                ctx.fillStyle=text;ctx.fillText(name,p.x,p.y+.5);
                ctx.restore();
            }else label(ctx,p,name,text);
        }
    }
    // Draw over overlapping objects, including those rendered entirely by WebGL.
    if(session.listHover?.objectId) {
        const entry=entries.find(e=>e.object.id===session.listHover.objectId);
        ctx.save();
        ctx.lineWidth=3;
        ctx.lineJoin='round';
        for(const face of entry?.faces || []) {
            if(!facesCamera(face))continue;
            const {visible}=clip(face.vertices);
            ctx.globalAlpha=.25;
            path(visible,accent,true,true);
            ctx.globalAlpha=1;
            path(visible,accent,false,true);
        }
        ctx.restore();
    }
    const selection=roomTab?[]:entries.filter(entry=>session.selection.includes(entry.object.id));
    const visibleSelection=selection.length>1?selection.flatMap(entry=>entry.corners.filter(visible).map(proj)):[];
    if(visibleSelection.length){
        const points=visibleSelection;
        const xs=points.map(p=>p.x),ys=points.map(p=>p.y),padding=5;
        ctx.save();ctx.lineWidth=1.5;ctx.strokeStyle=accent;
        ctx.strokeRect(Math.min(...xs)-padding,Math.min(...ys)-padding,
            Math.max(...xs)-Math.min(...xs)+2*padding,Math.max(...ys)-Math.min(...ys)+2*padding);
        ctx.restore();
    }
    if (view.results.overlay === 'reflections') {
        const labels = [], avoid = [];
        const { prediction, hoveredReflection } = view.results;
        const reflections = prediction?.reflections || [];
        // Only the displayed layout has paths in this view. Draw the hovered path last.
        const highlight = reflections.includes(hoveredReflection) ? hoveredReflection : null;
        const paths = highlight ? [...reflections.filter(r => r !== highlight), highlight] : reflections;
        for (const r of paths) {
            if (!r.from || !r.to || !r.point) continue;
            const active = r === highlight;
            ctx.save();
            if (active) {
                ctx.lineWidth = 3.5;
                ctx.lineJoin = 'round';
            } else {
                ctx.globalAlpha = Math.max(0.25, Math.min(1, 1 + r.levelDb / 36));
                if (highlight) ctx.globalAlpha *= .45;
            }
            if (r.treated) ctx.setLineDash([4, 4]);
            path([r.from, r.point, r.to], active ? accent : palette('warning'));
            if ((!highlight || active) && visible(r.point)) {
                const { x,y } = proj(r.point);
                if (active) {
                    ctx.fillStyle = accent;
                    ctx.beginPath(); ctx.arc(x,y,4,0,2*Math.PI); ctx.fill();
                    avoid.push({left:x-4,right:x+4,top:y-4,bottom:y+4});
                }
                labels.push({ x,y, strength:r.levelDb, color:active ? accent : text,
                    text: displayText('delayMs', r.delayMs) + ' ms / ' + displayText('decibels', r.levelDb) + ' dB' });
            }
            ctx.restore();
        }
        drawCanvasLabels(ctx, labels, projection.width, projection.height, palette('graph-base'),avoid);
    } else if (view.results.overlay === 'layout' && !roomTab) {
        const active=entries.filter(e=>isActive(e.placement));
        const pair = active.filter(e => e.object.type === 'speaker'), seat = active.find(e => e.object.type === 'seat');
        if(in3D)for(const {pose,object,placement} of pair){
            if(placement.kind!=='free'||placement.z<.05)continue;
            const floor=add(pose,point(0,0,-placement.z));
            const color=sourceColor(object);
            ctx.save();
            ctx.lineWidth=1.5;
            ctx.setLineDash([2,3]);line(pose,floor,text);ctx.setLineDash([]);
            const ring=Array.from({length:40},(_,i)=>add(floor,point(.18*Math.cos(i*Math.PI/20),.18*Math.sin(i*Math.PI/20))));
            ctx.globalAlpha=.24;path(ring,color,true,true);
            ctx.globalAlpha=1;path(ring,color,false,true);
            ctx.restore();
        }
        if (pair.length === 2 && seat && (!in3D || visible(seat.center))) {
            if(layoutPlan){
                const [a,b]=pair.map(e=>proj(e.center)),p=proj(seat.center);
                const fill=ctx.createLinearGradient(a.x,a.y,b.x,b.y);
                pair.forEach((e,i)=>fill.addColorStop(i,sourceColor(e.object)));
                ctx.save();
                ctx.globalAlpha=.14;
                paintPath(ctx,[a,p,b],fill,true,true);
                ctx.globalAlpha=.8;
                ctx.lineWidth=1.5;
                for(const e of pair)dimension(e.center,seat.center,distance(e.center,seat.center),'',sourceColor(e.object));
                ctx.restore();
                const angle = deg(Math.acos(Math.max(-1, Math.min(1, dot(unit(sub(pair[0].center, seat.center)),
                    unit(sub(pair[1].center, seat.center)))))));
                const mid=midScreen(a,b);
                const offset=Math.min(.8,40/Math.max(1,screenDistance(p,mid)));
                label(ctx,{x:p.x+(mid.x-p.x)*offset,y:p.y+(mid.y-p.y)*offset},Math.round(angle)+'°',text);
            }else{
                ctx.setLineDash([4,5]);path([pair[0].center,seat.center,pair[1].center,pair[0].center],muted);ctx.setLineDash([]);
            }
        }
    }
    const {preview,step}=view.results;
    if(preview||step) {
        const plan=step?project.plan:preview.layout||{...project.plan,...preview};
        const proposed={...project,plan};
        for(const object of project.objects) {
            if(step && !step.ids.includes(object.id))continue;
            const placement=scenePlacement(plan[object.id]);
            const dest=worldPose(proposed,object,placement,geometry,'plan');
            const entry=entries.find(e=>e.object.id===object.id);
            const before=scenePlacement(project.current[object.id]);
            const start=step?worldPose(project,object,before,geometry,'current'):entry?.pose;
            if(!step && (!dest || (start&&JSON.stringify(start)===JSON.stringify(dest))))continue;
            ctx.setLineDash([4,3]);
            for(const face of dest?objectFaces(object,placement,dest,geometry):[])
                path(clip(face.vertices).visible,accent,false,true);
            if(step&&start)for(const face of objectFaces(object,before,start,geometry))
                path(clip(face.vertices).visible,muted,false,true);
            ctx.setLineDash([]);
            if(dest&&start){
                const clipped=segment(start,dest);
                if(!clipped)continue;
                line(...clipped,accent);
                const [a,b]=clipped.map(proj),dx=b.x-a.x,dy=b.y-a.y,len=Math.hypot(dx,dy);
                if(len>7)paintPath(ctx,[{x:b.x-(dx+dy*.5)*8/len,y:b.y-(dy-dx*.5)*8/len},b,
                    {x:b.x-(dx-dy*.5)*8/len,y:b.y-(dy+dx*.5)*8/len}],accent);
            }else if(dest){
                if(visible(dest))label(ctx,proj(dest),'+',accent);
                if(step&&placement.faces)for(const face of geometry.faces.filter(f=>placement.faces.includes(f.id)))
                    path(clip(face.vertices).visible,accent,false,true);
            }else if(start&&visible(start))label(ctx,proj(start),'×',accent);
        }
    }
    if (view.type === 'plan' && session.sectionVisible && session.section) {
        ctx.setLineDash([8, 4]); line(session.section.a, session.section.b, muted); ctx.setLineDash([]);
        for (const key of ['a','b']) handle(session.section[key], { mode: 'sectionEnd', key }, 'circle');
        handle(mix(session.section.a, session.section.b, 0.5), { mode: 'sectionDrag' }, 'vertex');
    }
    const selected = entries.filter(e => session.selection.includes(e.object.id));
    if (roomTab) {
        for(const edge of targets.lines) {
            const {selection}=edge,ridge=selection.kind==='ridge',opening=selection.kind==='opening';
            const active=selection.solidId===session.listHover?.solidId || emphasized(selection);
            if(in3D && opening && !active)continue;
            ctx.lineWidth=active?3:edge.cut?2.5:1.5;
            if(opening||ridge)ctx.setLineDash([5,3]);
            line(edge.a,edge.b,active||ridge?accent:opening?palette('warning'):wire);
            ctx.setLineDash([]);
        }
        ctx.lineWidth=1;
        drawRoomControls(view, { handle, line, path, accent });
    }
    else if (selected.length === 1) {
        const e = selected[0], { pose, object, center } = e;
        const referenceIds=session.wallDrag?.id===object.id?session.wallDrag.ids:undefined;
        const refs=objectWallDistances(geometry,object,pose,referenceIds).map(ref=>({...ref,name:faceLabel(project,ref.faceId,view.translate)}));
        if (view.type === 'plan' || in3D) for (const ref of refs) dimension(ref.start,ref.foot,ref.clearance,ref.name);
        else {
            const ref = refs.sort((a,b) => Math.abs(dot(b.normal, projection.right)) - Math.abs(dot(a.normal, projection.right)))[0];
            if (ref) dimension(ref.start,ref.foot,ref.clearance,ref.name);
            const floor = point(pose.x, pose.y, supportHeight(geometry, pose.x, pose.y));
            dimension(pose, floor, Math.abs(pose.z - floor.z));
        }
        if(view.primary && view.results.overlay==='placement'&&visible(pose)) {
            const p=proj(pose);ctx.beginPath();ctx.arc(p.x,p.y,7,0,Math.PI*2);ctx.strokeStyle=palette('graph-handle');ctx.stroke();
        }
        if (!in3D && object.type !== 'seat') {
            const axes = screenAxes(pose, projection);
            const pos = (a,b) => add(center, add(scale(pose.axes[axes[0]], a * object[dimKeys[axes[0]]] / 2),
                scale(pose.axes[axes[1]], b * object[dimKeys[axes[1]]] / 2)));
            path([pos(-1,-1),pos(1,-1),pos(1,1),pos(-1,1)], accent, false, true);
            for (const a of [-1,0,1]) for (const b of [-1,0,1]) if (a || b) {
                handle(pos(a,b), { mode: 'resize', axes, signs: [a,b], id: object.id });
            }
            if ((e.placement.kind==='free' || (e.placement.kind==='face' && Math.abs(dot(pose.axes[1],projection.toward))>0.05)) &&
                (view.type === 'plan' || suitableForTilt(object))) {
                const sign = proj(pos(0,1)).y < proj(pos(0,-1)).y ? 1 : -1;
                const end = pos(0,sign), offset = add(end, scale(pose.axes[axes[1]], sign * 22 / projection.pixels));
                line(end, offset, accent); handle(offset, { mode: 'rotate', id: object.id }, 'circle');
            }
        } else if (in3D&&visible(center)) {
            const axes=e.placement.kind==='free'?[axisX,axisY,axisZ]:pose.axes;
            for (const [i, axis] of axes.entries()) {
                const end = add(center, scale(axis, 65 / projection.pixels));
                const moveAllowed=e.placement.kind==='free'||e.placement.kind==='face'||(e.placement.kind==='edge'&&i===2);
                if(moveAllowed) {
                    line(center, end, accent); handle(end, { mode: e.placement.kind==='face'&&i===1?'gap':'axis', axis, id: object.id }, 'circle');
                }
                if (object.type !== 'seat') for (const sign of [-1,1]) {
                    handle(add(center, scale(pose.axes[i], object[dimKeys[i]] * sign / 2)),
                        { mode: 'resize', axes: [i], signs: [sign], id: object.id });
                }
            }
            if (object.type !== 'seat' && ['face','free'].includes(e.placement.kind)) {
                const rings=e.placement.kind==='face'?[[pose.axes[0],pose.axes[2],'angle']]:[[axisX,axisY,'yaw']];
                if(e.placement.kind==='free' && suitableForTilt(object)) {
                    const [,forward,up]=axesFor(pose.yaw,pose.pitch);
                    rings.push([forward,up,'pitch']);
                    if(object.type==='furniture') rings.push([pose.axes[2],pose.axes[0],'roll']);
                }
                for (const [a,b,rotation] of rings) {
                    const rotationAxis=rotation==='angle'?null:cross(a,b);
                    const ring = Array.from({ length: 41 }, (_,i) => circlePoint(center,a,b,i*9,45/projection.pixels));
                    path(ring,accent);
                    for (const world of ring.slice(0,-1).filter(visible)) view.handles.unshift({ mode:'rotate', id:object.id, rotation, rotationAxis,
                        world,screen:proj(world),radius:4 });
                }
            }
        }
        if (!in3D && e.placement.kind==='face' && Math.abs(dot(pose.axes[1],projection.toward))<0.95) {
            const end=add(center,scale(pose.axes[1],35/projection.pixels));
            line(center,end,accent);handle(end,{mode:'gap',id:object.id},'circle');
        }
    }
    if(dimensionLabels.length){
        const avoid=view.handles.map(({screen:p,radius=7})=>({left:p.x-radius,right:p.x+radius,top:p.y-radius,bottom:p.y+radius}));
        drawCanvasLabels(ctx,dimensionLabels,projection.width,projection.height,palette('graph-base'),avoid);
    }
    for (const guide of view.guides || []) {
        const axis = Math.abs(dot(guide.axis,projection.up)) > 0.9 ? projection.right : projection.up;
        ctx.setLineDash([4,3]); line(add(guide.target,scale(axis,-50)),add(guide.target,scale(axis,50)),accent); ctx.setLineDash([]);
    }
    if (view.candidate) {
        const ids = view.candidate.faces;
        for (const f of geometry.faces.filter(f => ids.includes(f.id))) path(f.vertices, palette('success'), false, true);
    }
    if (view.readout && view.drag?.last) {
        const p = view.drag.last; label(ctx, { x:p.x, y:p.y-19 }, view.readout, text);
    }
    if (view.primary) {
        const best = view.results.overlay === 'placement' && view.results.map?.best;
        const p = best && visible(best) && proj(best);
        const shown = p && p.x >= 0 && p.x <= projection.width && p.y >= 0 && p.y <= projection.height;
        view.host.classList.toggle('has-map-best', Boolean(shown));
        if (shown) {
            ctx.save();
            ctx.font = 'bold 22px Arial, sans-serif';
            ctx.textAlign = 'center'; ctx.textBaseline = 'middle';
            ctx.lineWidth = 4; ctx.lineJoin = 'round';
            ctx.strokeStyle = palette('graph-base'); ctx.fillStyle = text;
            ctx.strokeText('★', p.x, p.y);
            ctx.fillText('★', p.x, p.y);
            ctx.restore();
        }
    }
    if (view.marquee) {
        const { a,b } = view.marquee;
        ctx.strokeStyle=accent; ctx.setLineDash([4,3]); ctx.strokeRect(a.x,a.y,b.x-a.x,b.y-a.y); ctx.setLineDash([]);
    }
}

export function renderPlanImage(project,translate,{layout='plan',steps=[]}={}) {
    const canvas=document.createElement('canvas');canvas.width=1080;canvas.height=600;
    const context=canvas.getContext('2d'),session={project,layout,tab:'layout',selection:[]};
    const bounds=roomGeometry(project.room).bounds;
    const projection=makeProjection('plan',bounds,canvas.width,canvas.height);
    const scene=makeScene(session,projection);
    context.fillStyle=palette('graph-base');context.fillRect(0,0,canvas.width,canvas.height);
    drawScene({session,translate,projection,scene,type:'plan',context,results:{overlay:'layout'}});
    for(const [index,step] of steps.entries()) for(const id of step.ids){
        const object=project.objects.find(o=>o.id===id);
        if(!object)continue;
        const positionLayout=isActive(project[layout][id])?layout:layout==='plan'?'current':'plan';
        const pose=worldPose(project,object,scenePlacement(project[positionLayout][id]),scene.geometry,positionLayout);
        if(!pose)continue;
        const p=projection.project(pose);
        label(context,{x:p.x+14,y:p.y-14},String(index+1),palette('accent'));
    }
    return canvas;
}

function drawRoomControls(view, tools) {
    const { session, projection, scene } = view, { handle, line, path, accent } = tools;
    const { room } = session.project, targets=scene.room;
    const sel=targets.accepts(session.roomSelection)?session.roomSelection:null;
    for(const v of targets.vertices)handle(v.world,{mode:'room',selection:v.selection},'vertex');
    for(const edge of targets.lines.filter(e=>e.selection.kind==='ridge')) {
        const p=mix(edge.a,edge.b,.5);
        handle(p,{mode:'room',selection:edge.selection,segment:[edge.a,edge.b].map(projection.project)},'circle');
    }
    for (const solid of room.solids) {
        for (const top of solid.tops) {
            const face = targets.faces.find(f=>f.id===solid.id+'/'+top.id);
            if (!face) continue;
            const selTop = { kind:'top',solidId:solid.id,id:top.id };
            const dx=top.x2-top.x1,dy=top.y2-top.y1,len=Math.hypot(dx,dy);
            if (view.type==='ceiling' && Math.abs(top.slope)>0.01) {
                const n=solidPoint({...solid,position:point()},point(-dy/len,dx/len));
                const a=projection.project(face.center),b=projection.project(add(face.center,scale(n,Math.sign(top.slope)*0.3)));
                const angle=Math.atan2(b.y-a.y,b.x-a.x);
                paintPath(view.context,[a,b],accent);
                const wing=offset=>({x:b.x-6*Math.cos(angle+offset),y:b.y-6*Math.sin(angle+offset)});
                paintPath(view.context,[wing(.5),b,wing(-.5)],accent);
            }
            if (sel?.solidId!==solid.id || sel?.id!==top.id || sel.kind!=='top') continue;
            if (view.type==='ceiling') {
                if (!top.slope) continue;
                const ends=[solidPoint(solid,point(top.x1,top.y1,top.height)),solidPoint(solid,point(top.x2,top.y2,top.height))];
                path(ends,accent);
                for (const [i,p] of ends.entries()) handle(p,{mode:'baselineEnd',selection:selTop,index:i});
                handle(mix(...ends,0.5),{mode:'baseline',selection:selTop,segment:ends.map(p=>projection.project(p))},'circle');
            } else {
                if(targets.visibleAt(face.center))handle(face.center,{mode:'room',selection:selTop});
                const run=world=>{
                    const p=solidLocal(solid,world);
                    return Math.abs((p.x-top.x1)*dy-(p.y-top.y1)*dx);
                };
                const high=face.vertices.filter(targets.visibleAt).sort((a,b)=>run(b)-run(a))[0];
                if(high&&run(high)>1e-6)handle(high,{mode:'slope',selection:selTop},'circle');
            }
        }
        if (sel?.kind==='solid' && sel.solidId===solid.id) {
            const faces=targets.faces.filter(f=>f.solidId===solid.id && view.type!=='plan');
            for (const face of faces) {
                const key=face.id.split('/')[1];
                if (!targets.visibleAt(face.center)||key==='floor') continue;
                handle(face.center,{mode:'solidFace',selection:sel,faceId:key,normal:face.normal},'circle');
            }
            const dimensions=solidDimensions(solid), dims=[dimensions.width,dimensions.depth,dimensions.height];
            const centerLocal=point(Math.min(...solid.vertices.map(v=>v.x))+dims[0]/2,
                Math.min(...solid.vertices.map(v=>v.y))+dims[1]/2,dims[2]/2);
            const center=solidPoint(solid,centerLocal),axes=rotationAxes(solid.rotation);
            const pair=screenAxes({axes},projection);
            const corner=(a,b)=>add(center,add(scale(axes[pair[0]],a*dims[pair[0]]/2),scale(axes[pair[1]],b*dims[pair[1]]/2)));
            if(view.type!=='3d') {
                path([corner(-1,-1),corner(1,-1),corner(1,1),corner(-1,1)],accent,false,true);
                for(const a of [-1,0,1])for(const b of [-1,0,1])if(a||b) {
                    handle(corner(a,b),{mode:'solidResize',selection:sel,axes:pair,signs:[a,b],center,centerLocal});
                }
            }
            const end=corner(0,projection.project(corner(0,1)).y < projection.project(center).y ? 1:-1);
            const turn=add(end,scale(projection.up,22/projection.pixels));
            line(end,turn,accent);handle(turn,{mode:'solidRotate',selection:sel,center,centerLocal},'circle');
        }
    }
    if (sel?.kind==='opening') {
        const f=scene.openings.find(o=>o.id===sel.id);
        if (f) for (const [i,p] of f.vertices.entries()) {
            if(scene.clip([p]).visible.length&&targets.visibleAt(p))handle(p,{mode:'openingSize',selection:sel,index:i});
        }
    }
}
