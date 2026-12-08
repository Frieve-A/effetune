import { add, sub, scale, mix, dot, unit, distance, volumeInAir, rotationAxes } from './geometry.js';
import { axisX, axisY, axisZ, boxesOverlap, objectFaces, deg, wallReferences, supportHeight, worldPose } from './placement.js';
import { roomGeometry, solidDimensions } from './model.js';
import { point } from './templates.js';
import { faceLabel } from './face-labels.js';
import { CHANNEL_COLORS } from '../measurement/channel-colors.js';
import { nearFace, cutPolygon, openingFace, solidPoint, solidLocal, screenAxes, dimKeys,
    circlePoint, suitableForTilt, screenDistance } from './view-geometry.js';
import { roomViewTargets, sameRoomPart } from './room-view-targets.js';

export const palette = key => window.ThemePalette?.get(key) ?? '';
const colorChannels = color => color.match(/[\d.]+/g)?.slice(0, 3).map(Number) ?? [0, 0, 0];
export const dimText = (value, unit) => unit === 'in' ? (value / 0.0254).toFixed(1) + ' in' :
    (value * 100).toFixed(1).replace(/\.0$/, '') + ' cm';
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
        if ((a.object.subtype==='sofa' && b.object.type==='seat') || (b.object.subtype==='sofa' && a.object.type==='seat')) continue;
        if (boxesOverlap({...a.object,pose:a.pose},{...b.object,pose:b.pose})) a.valid=b.valid=false;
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
        data.data.set([...color(value),184],i*4);
    }
    ctx.putImageData(data, 0, 0);
    return canvas;
}

function drawMap(view) {
    const { map } = view.results;
    if (!view.primary || !map || !map.origin || !map.u || !map.v) return;
    const ctx = view.context, proj = view.projection.project;
    const kind=view.results.overlay,color=mapScale(kind,map.min,map.max);
    const paintScore=value=>mapCss(color(value));
    if (map.markers?.length) {
        for (const m of map.markers) {
            const p=proj(m.point);ctx.beginPath();ctx.arc(p.x,p.y,6,0,Math.PI*2);
            ctx.fillStyle=paintScore(m.value);ctx.fill();
            label(ctx,{x:p.x,y:p.y-12},(m.value>0?'+':'')+m.value.toFixed(1),paintScore(m.value));
        }
        for (let i=1;i<(map.strip?.length||0);i++) {
            ctx.lineWidth=5;paintPath(ctx,[proj(map.strip[i-1].point),proj(map.strip[i].point)],paintScore(map.strip[i].value));ctx.lineWidth=1;
        }
    }
    if (!map.values?.length) return;
    const theme=document.documentElement.dataset.theme;
    if(view.heat?.map!==map || view.heat.theme!==theme || view.heat.kind!==kind)
        view.heat={map,theme,kind,image:heatImage(map,color)};
    const world = (x, y) => add(map.origin, add(scale(map.u, x * map.width), scale(map.v, y * map.height)));
    const cells = view.type === '3d' ? 8 : 1;
    for (let i = 0; i < cells; i++) for (let j = 0; j < cells; j++) {
        const a = proj(world(i / cells, j / cells)), b = proj(world((i + 1) / cells, j / cells));
        const c = proj(world(i / cells, (j + 1) / cells));
        ctx.save(); ctx.transform(b.x - a.x, b.y - a.y, c.x - a.x, c.y - a.y, a.x, a.y);
        // The solver samples both endpoints. Map the centers of the first and last texels to them.
        const dx=(map.columns-1)/cells,dy=(map.rows-1)/cells;
        ctx.drawImage(view.heat.image,0.5+i*dx,0.5+j*dy,dx,dy,0,0,1,1);ctx.restore();
    }
    if (map.best && view.results.overlay === 'placement') label(ctx, proj(map.best), '★', palette('success'));
}

export function drawScene(view) {
    const { session, projection, scene, context: ctx } = view;
    const { project, layout } = session, { entries, geometry, clip, openings } = scene;
    const accent = palette('accent'), muted = palette('text-muted'), text = palette('text-primary');
    const wire = palette('graph-grid-strong'), wallColor = palette('surface-22');
    const proj = projection.project, in3D = view.type === '3d', roomTab = session.tab === 'room';
    view.handles = [];
    const path = (points, color, fill, closed) => paintPath(ctx, points.map(proj), color, fill, closed);
    const line = (a, b, color) => path([a, b], color);
    const handle = (world, descriptor, shape = 'square') => {
        const p = proj(world), size = shape === 'vertex' ? 4 : 5;
        view.handles.push({ ...descriptor, world, screen: p });
        ctx.fillStyle = descriptor.color || accent; ctx.strokeStyle = palette('on-accent');
        ctx.lineWidth = descriptor.selection && (sameRoomPart(descriptor.selection,view.hover?.selection)||
            sameRoomPart(descriptor.selection,session.roomSelection)) ? 2 : 1;
        if (shape === 'circle' || shape === 'vertex') {
            ctx.beginPath(); ctx.arc(p.x, p.y, size, 0, 2 * Math.PI); ctx.fill(); ctx.stroke();
        } else { ctx.fillRect(p.x - size, p.y - size, size * 2, size * 2); ctx.strokeRect(p.x - size, p.y - size, size * 2, size * 2); }
    };
    function dimension(a, b, value, name='') {
        const pa = proj(a), pb = proj(b);
        if (screenDistance(pa, pb) < 9) return;
        ctx.setLineDash([3, 3]); line(a, b, muted); ctx.setLineDash([]);
        label(ctx, midScreen(pa, pb), (name?name+' · ':'')+dimText(value, project.unit), text);
    }
    const sourceColor = object => {
        if (object.type === 'speaker') return CHANNEL_COLORS[object.channel==='R'?1:0];
        if (object.type === 'subwoofer') return CHANNEL_COLORS[2];
        if (object.type === 'seat') return palette('warning');
        if (['panel','trap','curtain','rug','diffuser'].includes(object.type)) return palette('success');
        return palette(object.type === 'exclusion' ? 'danger' : 'surface-51');
    };
    const objectColor = entry => !entry.valid || entry.placement.detached ? palette('danger') : sourceColor(entry.object);
    const targets=scene.room;
    const emphasized=sel=>sel && (sameRoomPart(sel,view.hover?.selection)||sameRoomPart(sel,session.roomSelection));
    if (in3D) {
        const tinted=new Set(targets?.faces.filter(f=>emphasized(f.selection)).map(f=>f.id));
        view.gl.render(projection, [...geometry.faces.map(face => ({ face, shell: true,color:tinted.has(face.id)?accent:wallColor })),
            ...entries.flatMap(e => e.faces.map(face => ({ face, color: objectColor(e) })))]);
    } else if(targets) {
        for(const f of targets.faces.slice().sort((a,b)=>proj(b.center).depth-proj(a.center).depth)) {
            ctx.globalAlpha=emphasized(f.selection) ? .32 : 1;
            path(f.vertices,emphasized(f.selection)?accent:palette(f.selection?'surface-22':'surface-14'),true,true);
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
    ctx.lineWidth = 1;
    for (const face of targets?[]:geometry.faces) {
        const { visible, cut } = clip(face.vertices);
        ctx.globalAlpha = in3D && nearFace(face, projection) ? 0.25 : 0.8;
        path(visible, wire, false, true);
        if (cut.length >= 2) { ctx.lineWidth = 2.5; path(cut, text); ctx.lineWidth = 1; }
    }
    ctx.globalAlpha = 1;
    for (const o of targets?[]:openings) {
        ctx.setLineDash([4, 3]); path(clip(o.vertices).visible, palette('warning'), false, true); ctx.setLineDash([]);
    }
    for (const entry of (view.type==='ceiling'?[]:entries.slice()).sort((a, b) => proj(b.center).depth - proj(a.center).depth)) {
        const selected = !roomTab && session.selection.includes(entry.object.id);
        const color = objectColor(entry);
        const reference=roomTab&&!in3D;
        let any = false;
        for (const face of entry.faces) {
            if (dot(face.normal, sub(projection.eye, face.center)) <= 0 && in3D) continue;
            if (!in3D && dot(face.normal, projection.toward) <= 1e-7) continue;
            const { visible } = clip(face.vertices);
            if (!visible.length) continue;
            any = true;
            if (!in3D) { ctx.globalAlpha = reference ? .15 : selected ? .9 : .65; path(visible, color, true, true); }
            ctx.globalAlpha=reference ? .3 : 1;path(visible, selected ? accent : muted, false, true);ctx.globalAlpha=1;
        }
        if (!any) continue;
        const name = entry.object.channel || (entry.object.type === 'seat' ? '◎' : null);
        if (name&&!reference) label(ctx, proj(entry.center), name, text);
    }
    if (view.results.overlay === 'reflections') {
        for (const r of view.results.prediction?.reflections || []) {
            if (!r.from || !r.to || !r.point) continue;
            ctx.globalAlpha = Math.max(0.25, Math.min(1, 1 + r.levelDb / 36));
            if (r.treated) ctx.setLineDash([4, 4]);
            path([r.from, r.point, r.to], palette('warning')); ctx.setLineDash([]); ctx.globalAlpha = 1;
            label(ctx, proj(r.point), r.delayMs.toFixed(1) + ' ms / ' + r.levelDb.toFixed(1) + ' dB', text);
        }
    } else if (view.results.overlay === 'layout' && !roomTab) {
        const pair = entries.filter(e => e.object.type === 'speaker'), seat = entries.find(e => e.object.type === 'seat');
        if (pair.length === 2 && seat) {
            ctx.setLineDash([4, 5]); path([pair[0].center, seat.center, pair[1].center, pair[0].center], muted); ctx.setLineDash([]);
            if (view.type === 'plan') {
                for (const e of pair) dimension(e.center, seat.center, distance(e.center, seat.center));
                const angle = deg(Math.acos(Math.max(-1, Math.min(1, dot(unit(sub(pair[0].center, seat.center)),
                    unit(sub(pair[1].center, seat.center)))))));
                const p = proj(seat.center); label(ctx, { x: p.x, y: p.y - 18 }, Math.round(angle) + '°', text);
            }
        }
    }
    if(view.results.preview) {
        const plan=view.results.preview.layout||{...project.plan,...view.results.preview};
        const proposed={...project,plan};
        for(const object of project.objects) {
            const placement=plan[object.id];
            if(!placement) continue;
            const dest=worldPose(proposed,object,placement,geometry,'plan');
            if(!dest) continue;
            const entry=entries.find(e=>e.object.id===object.id);
            if(entry && JSON.stringify(entry.pose)===JSON.stringify(dest)) continue;
            ctx.setLineDash([4,3]);
            for(const face of objectFaces(object,placement,dest,geometry))
                path(clip(face.vertices).visible,accent,false,true);
            ctx.setLineDash([]);
            if(entry) line(entry.pose,dest,accent);
            label(ctx,proj(dest),entry?'➜':'+',accent);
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
            const active=emphasized(selection);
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
        const refs = wallReferences(geometry, pose).map(ref=>{
            const start=e.corners.reduce((a,b)=>dot(sub(a,b),ref.normal)<0?a:b);
            const d=dot(sub(start,ref.origin),ref.normal);
            return {...ref,start,foot:sub(start,scale(ref.normal,d)),distance:d,name:faceLabel(project,ref.faceId,view.translate)};
        });
        if (view.type === 'plan' || in3D) for (const ref of refs) dimension(ref.start, ref.foot, Math.abs(ref.distance),ref.name);
        else {
            const ref = refs.sort((a,b) => Math.abs(dot(b.normal, projection.right)) - Math.abs(dot(a.normal, projection.right)))[0];
            if (ref) dimension(ref.start, ref.foot, Math.abs(ref.distance),ref.name);
            const floor = point(pose.x, pose.y, supportHeight(geometry, pose.x, pose.y));
            dimension(pose, floor, Math.abs(pose.z - floor.z));
        }
        if(view.primary && view.results.overlay==='placement') {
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
        } else if (in3D) {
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
                const rings=e.placement.kind==='face'?[[pose.axes[0],pose.axes[2],'angle']]:
                    [[axisX,axisY,'yaw'], ...(suitableForTilt(object) ? [[pose.axes[1],pose.axes[2],'pitch']] : [])];
                for (const [a,b,rotation] of rings) {
                    const ring = Array.from({ length: 41 }, (_,i) => circlePoint(center,a,b,i*9,45/projection.pixels));
                    path(ring,accent);
                    for (let i=0;i<ring.length-1;i++) view.handles.unshift({ mode:'rotate', id:object.id, rotation,
                        world:ring[i],screen:proj(ring[i]), radius:4 });
                }
            }
        }
        if (!in3D && e.placement.kind==='face' && Math.abs(dot(pose.axes[1],projection.toward))<0.95) {
            const end=add(center,scale(pose.axes[1],35/projection.pixels));
            line(center,end,accent);handle(end,{mode:'gap',id:object.id},'circle');
        }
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
    if (view.marquee) {
        const { a,b } = view.marquee;
        ctx.strokeStyle=accent; ctx.setLineDash([4,3]); ctx.strokeRect(a.x,a.y,b.x-a.x,b.y-a.y); ctx.setLineDash([]);
    }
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
