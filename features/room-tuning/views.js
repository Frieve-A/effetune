import { add, sub, dot, cross, scale, unit, mix, distance, surfaceFrame, rotationAxes } from './geometry.js';
import { RoomGL, hasWebGL } from './webgl.js';
import { activeObjects, axisX, axisY, axisZ, attachPlacement, attachmentTargets, detachPlacement, translatePlacement,
    deg, isActive, mainSeat, poseAngles, rotatedPlacement, rotatesAtBase, wallReferences, worldPose, wrapYaw } from './placement.js';
import { changeRoomElement, roomCommand, roomGeometry, moveObjects, setObjectPlacement, updateObject, copyObjects,
    pasteObjects, removeObjects, solidDimensions, mountKind, clipboardCopies } from './model.js';
import { makeProjection, defaultSection, solidPoint, solidLocal, distanceToSegment, hitFaces,
    axisDrag, snapValue, snapTranslation, snapAngle, resizeBox, screenDistance, rotationDrag, rotateAxes, dimKeys } from './view-geometry.js';
import { makeScene, drawScene, dimText } from './view-drawing.js';
import { sameRoomPart } from './room-view-targets.js';
import { roomSelectionLabel } from './face-labels.js';
import { point } from './templates.js';

export { hasWebGL };
const modes = ['plan','ceiling','front','side','section','3d'];
const standardAngles={iso:[-.75,.55],top:[0,Math.PI/2-.001],front:[0,0],side:[Math.PI/2,0]};
const touchHitRadius=22, touchDragThreshold=10, longPressDelay=500;
const touchGestures=new WeakMap();
const keyTarget = t => t?.isContentEditable || /^(INPUT|TEXTAREA|SELECT|BUTTON)$/.test(t?.tagName);
function wallOffset(solid, id, localDelta) {
    const i=solid.vertices.findIndex(v=>v.edgeId===id);
    const a=solid.vertices[i],b=solid.vertices[(i+1)%solid.vertices.length];
    const dx=b.x-a.x,dy=b.y-a.y;
    return (localDelta.x*dy-localDelta.y*dx)/Math.hypot(dx,dy);
}
const button = (parent, text, title, fn) => {
    const b = parent.ownerDocument.createElement('button'); b.type='button'; b.textContent=text;
    b.title=title; b.setAttribute('aria-label',title); b.addEventListener('click',fn); parent.append(b); return b;
};
const create = (parent, tag, cls) => {
    const node=parent.ownerDocument.createElement(tag);
    if (cls) node.className=cls;
    parent.append(node); return node;
};
function orbitIcon(document) {
    const svg=(tag,attrs)=>{
        const node=document.createElementNS('http://www.w3.org/2000/svg',tag);
        for(const [name,value] of Object.entries(attrs))node.setAttribute(name,value);
        return node;
    };
    const icon=svg('svg',{viewBox:'0 0 16 16',width:16,height:16,'aria-hidden':'true',focusable:'false'});
    icon.append(svg('ellipse',{cx:8,cy:8,rx:7,ry:3.5,transform:'rotate(-30 8 8)',fill:'none',stroke:'currentColor'}),
        svg('circle',{cx:8,cy:8,r:2.25,fill:'currentColor'}));
    return icon;
}
export function disabledCommands(s,roomSelection) {
    const room=s.tab==='room';
    const noCopies=room||!s.project.objects.some(o=>o.type!=='speaker'&&s.selection.includes(o.id)&&s.project[s.layout][o.id]);
    return {undo:!s.canUndo,redo:!s.canRedo,cut:noCopies,copy:noCopies,paste:room||!s.clipboard.length,
        duplicate:noCopies,delete:room?!roomSelection:!s.selection.length,all:room};
}

export class RoomView {
    constructor(host, session, { type='plan', primary=true, t, onViewChange, onInvalid, onMeshChange }) {
        this.host=host; this.session=session; this.primary=primary; this.t=k=>t('view.'+k);
        this.translate=t; this.onViewChange=onViewChange; this.onInvalid=onInvalid;
        this.onMeshChange=onMeshChange;
        this.camera={}; this.results={overlay:'layout'}; this.pointers=new Map();
        this.stage=create(host,'div','rt-viewport');
        this.canvas3d=create(this.stage,'canvas','rt-gl');
        this.canvas=create(this.stage,'canvas','rt-overlay');
        this.canvas.tabIndex=0; this.canvas.setAttribute('aria-label',this.t('viewport'));
        this.context=this.canvas.getContext('2d');
        this.hoverLabel=create(this.stage,'span','rt-room-hover');this.hoverLabel.hidden=true;
        this.message=create(this.stage,'span','rt-gl-message'); this.message.textContent=this.t('unavailable');
        this.tools=create(this.stage,'div','rt-viewport-tools');
        this.events=new AbortController();
        for (const [event,handler] of Object.entries({pointerdown:this.down,pointermove:this.move,pointerup:this.up,
            pointercancel:this.cancel,contextmenu:this.contextMenu,dblclick:this.doubleClick,wheel:this.wheel,
            keydown:this.keyDown,keyup:this.keyUp,blur:this.blur,pointerleave:()=>this.showHover(null)})) {
            this.canvas.addEventListener(event,handler.bind(this),{signal:this.events.signal,passive:false});
        }
        this.canvas.addEventListener('paste',e=>{
            if (this.session.tab==='room') return;
            const s=this.session, text=e.clipboardData?.getData('text/plain');
            const copies=text?clipboardCopies(text,s.project,s.layout):s.clipboard;
            if (!copies.length) return;
            e.preventDefault();s.edit(p=>{s.selection=pasteObjects(p,s.layout,copies,s.grid||0.05);});
        },{signal:this.events.signal});
        this.unsub=session.subscribe((_,reason)=>reason==='listHover'?this.redraw():this.render());
        this.observer=new ResizeObserver(()=>this.render()); this.observer.observe(this.canvas);
        this.theme=new MutationObserver(()=>{ window.ThemePalette?.refresh?.(); this.heat=null; this.render(); });
        this.theme.observe(document.documentElement,{attributes:true,attributeFilter:['data-theme']});
        this.setType(type);
    }
    setType(type) {
        this.type=modes.includes(type)&&(type!=='ceiling'||this.session.tab==='room')?type:'plan';
        this.hover=null;this.hoverPoint=null;this.hoverLabel.hidden=true;
        this.camera={}; this.closeMenu();
        if (this.type==='3d' && !this.gl) this.gl=new RoomGL(this.canvas3d,()=>this.render());
        this.canvas3d.hidden=this.type!=='3d';
        this.rebuildTools(); this.updateSection(); this.render();
    }
    updateSection() {
        const s=this.session;
        s.sectionViews ??=new Set();
        if (this.type==='section') s.sectionViews.add(this); else s.sectionViews.delete(this);
        const visible=s.sectionViews.size>0;
        if (visible!==s.sectionVisible) { s.sectionVisible=visible; s.notify('view'); }
    }
    getSection() {
        if (!this.session.section) {
            const p=this.session.project, seat=mainSeat(p,this.session.layout);
            this.session.section=defaultSection(roomGeometry(p.room),p[this.session.layout][seat?.id]);
        }
        return this.session.section;
    }
    rebuildTools() {
        this.tools.replaceChildren();
        const control=(text,key,fn)=>button(this.tools,text,this.t(key),()=>{fn();this.canvas.focus();});
        control('−','zoomOut',()=>this.zoom(1/1.2)); this.percent=create(this.tools,'span','rt-zoom');
        control('+','zoomIn',()=>this.zoom(1.2)); control(this.t('fit'),'fit',()=>this.fit());
        this.handButton=control('✋','hand',()=>{ this.hand=!this.hand;this.render(); });
        const select=(label,items,fn)=>{
            const el=create(this.tools,'select'); el.title=this.t(label); el.setAttribute('aria-label',el.title);
            for (const [v,name] of items) { const o=create(el,'option');o.value=v;o.textContent=name; }
            el.onchange=()=>{fn(el.value);this.canvas.focus();}; return el;
        };
        this.gridSelect=null;
        if (this.type==='3d') {
            this.standardView='iso';this.customView=false;
            this.standardSelect=select('standard',[...Object.keys(standardAngles),'seat','custom'].map(k=>[k,this.t(k)]),
                k=>this.resetView(k));
            this.standardSelect.querySelector('[value="custom"]').disabled=true;
            control('⟳','reset',()=>this.resetView(this.standardView));
            this.orbitButton=control('','orbit',()=>{this.orbit=!this.orbit;this.render();});
            this.orbitButton.append(orbitIcon(this.tools.ownerDocument));
        } else {
            this.standardSelect=null;
            this.buildGridTools(select);
        }
        this.buildMeshTools();
        if (['front','side','section'].includes(this.type)) control('⇄','reverse',()=>{
            this.camera.reverse=!this.camera.reverse;this.render();this.onViewChange?.();
        });
    }
    buildGridTools(select) {
        const session=this.session, inches=session.project.unit==='in', unit=inches?'in':'cm';
        const factor=inches ? .0254 : .01;
        this.gridUnit=unit;
        this.gridFactor=factor;
        const options=[['0',this.t('off')],['custom',this.t('custom')]];
        for(const size of [.01,.05,.1,.25,.5])options.push([String(size),dimText(size,unit)]);
        const title=create(this.tools,'label','rt-grid-label');
        title.htmlFor=this.host.id+'-grid';
        title.textContent=this.t('grid');
        const grid=this.gridSelect=select('grid',options,value=>{
            session.gridChoice=value;
            session.grid=value==='custom'?session.lastGrid||.1:Number(value);
            session.notify('grid');
            if(value==='custom')this.gridCustom.scrollIntoView({block:'nearest',inline:'nearest'});
        });
        grid.id=title.htmlFor;
        for(const [name,base] of [['1 m',1],['910 mm',.91],['600 mm',.6],['1 ft',.3048],['16 in',.4064],['24 in',.6096]]){
            const group=create(grid,'optgroup');
            group.label=name;
            for(const divisor of [1,2,4,8,16]){
                const option=create(group,'option');
                option.value=String(base/divisor);
                const amount=Number((base/divisor/factor).toFixed(5));
                option.textContent=name+(divisor===1?'':' × 1/'+divisor)+' · '+amount+' '+unit;
            }
        }
        const custom=this.gridCustom=create(this.tools,'label','rt-grid-custom');
        const input=this.gridInput=create(custom,'input');
        input.type='number';input.step='any';input.min='0';input.required=true;
        input.setAttribute('aria-label',this.t('grid')+' ('+unit+')');
        custom.append(' '+unit);
        input.onchange=()=>{
            const size=input.valueAsNumber*factor;
            if(Number.isFinite(size)&&size>0){
                session.grid=session.lastGrid=size;
                session.notify('grid');
            }else input.value=String(session.grid/factor);
        };
    }
    buildMeshTools() {
        if(!this.primary || !this.onMeshChange)return;
        this.meshGroup=create(this.tools,'span','rt-map-mesh');
        const caption=create(this.meshGroup,'label');
        caption.textContent=this.translate('mapMesh');
        caption.htmlFor=this.host.id+'-mesh';
        this.meshSelect=create(this.meshGroup,'select');
        this.meshSelect.id=caption.htmlFor;
        this.meshSelect.title=this.translate('placement')+' · '+this.translate('mapMesh');
        for(const key of ['mapStandard','mapFine']){
            const option=create(this.meshSelect,'option');
            option.value=key;option.textContent=this.translate(key);
        }
        this.meshSelect.onchange=()=>this.onMeshChange(this.meshSelect.value);
        this.setMeshChoice(this.meshChoice);
    }
    setMeshChoice(choice) {
        this.meshChoice=choice;
        if(!this.meshGroup)return;
        this.meshGroup.hidden=!choice;
        if(choice)this.meshSelect.value=choice;
    }
    resetView(view) {
        this.standardView=view;this.customView=false;
        const [azimuth,elevation]=standardAngles[view]||standardAngles.iso;
        Object.assign(this.camera,{azimuth,elevation,fromSeat:view==='seat'});
        this.fit();
    }
    seatCamera(geometry) {
        const {project,layout}=this.session,seat=mainSeat(project,layout);
        const eye=seat&&worldPose(project,seat,project[layout][seat.id],geometry,layout);
        const speakers=activeObjects(project,layout).filter(object=>object.type==='speaker').flatMap(object=>{
            const pose=worldPose(project,object,project[layout][object.id],geometry,layout);
            return pose?[add(pose,scale(pose.axes[2],object.height/2))]:[];
        });
        if(!eye||!speakers.length)return null;
        const target=scale(speakers.reduce((sum,position)=>add(sum,position),point()),1/speakers.length);
        return Math.hypot(target.x-eye.x,target.y-eye.y)>.05?{eye,target}:null;
    }
    fit() { Object.assign(this.camera,{zoom:1,panX:0,panY:0}); this.render(); }
    pan(dx,dy) {
        if(this.type==='3d')this.customView=true;
        this.camera.panX=(this.camera.panX||0)+dx;
        this.camera.panY=(this.camera.panY||0)+dy;
        this.render();
    }
    zoom(factor,at) {
        if(this.type==='3d')this.customView=true;
        const current=this.camera.zoom||1, next=Math.max(0.12,Math.min(12,current*factor));
        if (at && this.projection) {
            const target=this.projection.project(this.projection.target);
            this.camera.panX=(this.camera.panX||0)+(at.x-target.x)*(1-next/current);
            this.camera.panY=(this.camera.panY||0)+(at.y-target.y)*(1-next/current);
        }
        this.camera.zoom=next; this.render();
    }
    setResults(results) { Object.assign(this.results,results); this.render(); }
    render() {
        if (!this.type || !this.host.isConnected || !this.context) return;
        const rect=this.canvas.getBoundingClientRect(), w=rect.width,h=rect.height;
        if (w<2 || h<2) return;
        const ratio=window.devicePixelRatio||1;
        for (const c of [this.canvas,this.canvas3d]) {
            if(c.width!==Math.round(w*ratio)) c.width=Math.round(w*ratio);
            if(c.height!==Math.round(h*ratio)) c.height=Math.round(h*ratio);
        }
        this.message.hidden=this.type!=='3d'||Boolean(this.gl?.program);
        this.context.setTransform(ratio,0,0,ratio,0,0); this.context.clearRect(0,0,w,h);
        if (!this.message.hidden) { this.host.classList.remove('has-map-best'); return; }
        if(this.gridSelect && this.gridUnit!==this.session.project.unit)this.rebuildTools();
        this.percent.textContent=Math.round((this.camera.zoom||1)*100)+'%';
        this.handButton.setAttribute('aria-pressed',String(Boolean(this.hand||this.space)));
        this.orbitButton?.setAttribute('aria-pressed',String(Boolean(this.orbit)));
        if(this.gridSelect){
            const custom=this.session.gridChoice==='custom';
            this.gridSelect.value=this.session.gridChoice||'0';
            this.gridCustom.hidden=!custom;
            if(custom && document.activeElement!==this.gridInput)
                this.gridInput.value=String(Number((this.session.grid/this.gridFactor).toPrecision(12)));
        }
        const geometry=roomGeometry(this.session.project.room);
        const seatView=this.standardSelect&&this.seatCamera(geometry);
        if(this.standardSelect){
            this.standardSelect.querySelector('[value="seat"]').disabled=!seatView;
            if(this.standardView==='seat'&&!seatView){
                this.standardView='iso';this.customView=false;this.camera.fromSeat=false;
            }
            this.standardSelect.value=this.customView?'custom':this.standardView;
        }
        this.projection=makeProjection(this.type,this.drag?.bounds||geometry.bounds,w,h,
            this.camera.fromSeat?{...this.camera,seatView}:this.camera,this.getSection());
        this.scene=makeScene(this.session,this.projection,this.getSection());
        drawScene(this);
        this.showHover(this.drag?null:this.hoverPoint);
    }
    mapPlane(id) {
        const g=roomGeometry(this.session.project.room), {min,max}=g.bounds;
        const p=this.session.project,l=this.session.layout, selected=this.session.tab!=='room'&&p.objects.find(o=>o.id===id);
        const seat=mainSeat(p,l);
        const obj=['seats','pressure'].includes(this.results.overlay)?seat:selected||seat;
        const placement=obj&&p[l][obj.id], pose=obj&&worldPose(p,obj,placement,g,l);
        let u=axisX,v=axisY,anchor=pose||mix(min,max,0.5);
        if (['front','side','section'].includes(this.type)) {
            u=this.projection?.right||(this.type==='side'?axisY:axisX); v=axisZ;
            if(this.type==='section'&&!selected) anchor=this.getSection().a;
        }
        if(this.results.overlay==='placement'&&placement?.kind==='face') {
            const face=g.faces.find(f=>f.id===placement.faces[0]);
            if(face) { ({u,v}=surfaceFrame(face)); anchor=face.center; }
        }
        const vertices=g.faces.flatMap(f=>f.vertices);
        const us=vertices.map(x=>dot(sub(x,anchor),u)),vs=vertices.map(x=>dot(sub(x,anchor),v));
        const x=Math.min(...us),y=Math.min(...vs);
        return {origin:add(anchor,add(scale(u,x),scale(v,y))),u,v,width:Math.max(...us)-x,height:Math.max(...vs)-y};
    }
    screen(event) {
        const r=this.canvas.getBoundingClientRect(); return {x:event.clientX-r.left,y:event.clientY-r.top};
    }
    handleAt(screen,touch=false) {
        const handles=this.handles?.slice().reverse()||[];
        if(touch){
            const points=handles.map(handle=>({handle,distance:screenDistance(handle.screen,screen)}))
                .filter(item=>item.distance<=touchHitRadius).sort((a,b)=>a.distance-b.distance);
            if(points.length)return points[0].handle;
        }
        return handles.find(h=>screenDistance(h.screen,screen)<=(h.radius||8)) ||
            handles.find(h=>h.segment && distanceToSegment(screen,...h.segment).distance<(touch?touchHitRadius:5));
    }
    objectHits(screen) {
        const faces=this.scene.entries.flatMap(e=>e.faces.map(f=>({...f,vertices:this.scene.clip(f.vertices).visible}))).filter(f=>f.vertices.length>=3);
        return [...new Set(hitFaces(faces,this.projection,screen).map(h=>h.face.id))];
    }
    objectHit(screen,cycle=false) {
        const hits=this.objectHits(screen),selected=this.session.selection;
        if(cycle && hits.length)return hits[(hits.indexOf(selected.at(-1))+1)%hits.length];
        return hits.find(id=>selected.includes(id))||hits[0];
    }
    roomHit(screen,{cycle=false,touch=false}={}) {
        const hits=this.scene.room?.pick(screen,touch?touchHitRadius:undefined)||[];
        if(touch) return hits.find(sel=>sameRoomPart(sel,this.session.roomSelection))||hits[0]||null;
        const i=cycle?hits.findIndex(sel=>sameRoomPart(sel,this.session.roomSelection))+1:0;
        return hits[i%hits.length]||null;
    }
    showHover(screen) {
        this.hoverPoint=screen;
        const previous=this.hover;
        let target=null;
        if(screen&&this.scene?.room&&!this.drag&&!this.hand&&!this.space&&!(this.orbit&&this.type==='3d')) {
            const handle=this.handleAt(screen);
            if(handle?.selection)target=handle;
            else if(!handle) {
                const selection=this.roomHit(screen);
                if(selection)target={selection,mode:'room'};
            }
        }
        this.hover=target;
        const part=this.touchLabel&&this.session.tab==='room'?this.session.roomSelection:target?.selection;
        this.hoverLabel.hidden=!part;
        if(part)this.hoverLabel.textContent=roomSelectionLabel(this.session.project,part,this.translate);
        if(target) {
            this.canvas.style.cursor=target.mode==='slope'||target.selection.kind==='ridge'?'ns-resize':
                this.type==='ceiling'&&target.selection.kind==='top'&&target.mode==='room'?'pointer':'move';
        } else this.canvas.style.cursor=this.drag?.mode==='pan'?'grabbing':this.hand||this.space?'grab':'default';
        if(previous===target || previous?.mode===target?.mode&&sameRoomPart(previous?.selection,target?.selection))return;
        this.redraw();
    }
    redraw() {
        if(this.scene && this.message.hidden && this.canvas.clientWidth) {
            this.context.clearRect(0,0,this.projection.width,this.projection.height);
            drawScene(this);
        }
    }
    down(e) {
        this.lastPointerDown=e.pointerType;
        if (!this.projection || !this.message.hidden) return;
        if (this.drag && (this.pointers.size!==1 || e.pointerType!=='touch' || this.drag.pointerType!=='touch')) return;
        this.closeMenu();
        this.suppressMenu=false;
        const p=this.screen(e),session=this.session,touch=e.pointerType==='touch';
        this.canvas.setPointerCapture(e.pointerId);e.preventDefault();
        if(touch&&this.trackTouch(e.pointerId))return;
        this.touchLabel=touch;
        this.showHover(null);
        this.canvas.focus({preventScroll:true});this.pointers.set(e.pointerId,p);
        if (this.drag) {
            const previous=this.drag;
            if(previous.longPress)clearTimeout(previous.longPress);
            const [a,b]=[...this.pointers.values()];
            this.drag={mode:'pinch',pointerType:'touch',gap:screenDistance(a,b),mid:mix2(a,b)};
            if(previous.base&&previous.mode!=='menu')this.restoreDrag(previous);
            return;
        }
        const drag={start:p,last:p,pointer:e.pointerId,pointerType:e.pointerType,base:structuredClone(session.project),bounds:structuredClone(this.scene.geometry.bounds),
            alt:e.altKey,button:e.button,moved:false,baseIds:[...session.selection],baseRoom:session.roomSelection};
        const multi=e.shiftKey||session.multiSelect,cycle=e.ctrlKey||e.metaKey,touchOrbit=touch&&this.type==='3d';
        this.drag=drag;
        if(touch) {
            const {clientX,clientY}=e;
            drag.longPress=setTimeout(()=>{
                drag.mode='menu';
                this.showEditMenu(clientX,clientY);
            },longPressDelay);
        }
        if (e.button===2) {drag.mode=this.type==='3d'&&!e.shiftKey?'orbit':'pan';return;}
        const pan=this.hand||this.space||e.button===1,orbit=this.orbit&&this.type==='3d';
        if(pan||orbit) {
            drag.mode=pan?'pan':'orbit';
            if(touch&&!this.handleAt(p,true))drag.clearSelection=session.tab==='room'?
                !this.roomHit(p,{touch}):!this.objectHits(p).length;
            return;
        }
        const handle=this.handleAt(p,touch);
        if(handle) {
            Object.assign(drag,handle);
            if (handle.selection&&(!touch||!sameRoomPart(handle.selection,session.roomSelection)))
                session.setRoomSelection(handle.selection);
            if (handle.mode.startsWith('section')) drag.section=structuredClone(this.getSection());
            if(touch&&multi&&session.tab!=='room'){
                drag.toggleId=this.objectHit(p);
            }
            return;
        }
        if(this.type==='plan'&&session.sectionVisible) {
            const {a,b}=this.getSection();
            if(distanceToSegment(p,this.projection.project(a),this.projection.project(b)).distance<4) {
                drag.mode='sectionDrag';drag.section=structuredClone(this.getSection());return;
            }
        }
        if(session.tab==='room') {
            const sel=this.roomHit(p,{cycle,touch});
            if(!touch||sel&&!sameRoomPart(sel,session.roomSelection))session.setRoomSelection(sel);
            drag.mode=sel?'room':touchOrbit?'orbit':touch?'pan':'empty';drag.selection=sel;
            drag.clearSelection=touch&&!sel;
            if(this.type==='ceiling' && sel?.kind==='top')drag.mode='empty';
            return;
        }
        const id=this.objectHit(p,!touch && cycle);
        if(!id) {
            drag.mode=touchOrbit?'orbit':touch&&!multi?'pan':'marquee';drag.extendSelection=multi;
            drag.clearSelection=touch;
            if(!touch&&!multi)session.setSelection([]);
            return;
        }
        if(!touch&&multi) {
            session.toggleSelection(id);
            drag.mode='empty';return;
        }
        const selected=session.selection.includes(id);
        if(touch&&multi)drag.toggleId=id;
        else if(!selected)session.setSelection([id]);
        drag.mode='move';drag.id=id;drag.ids=selected?[...session.selection]:[id];
        drag.selectOnMove=touch&&multi&&!selected;
    }
    trackTouch(pointerId) {
        let gesture=touchGestures.get(this.session);
        if(!gesture){
            gesture={view:this,pointers:new Map(),blocked:false};
            touchGestures.set(this.session,gesture);
        }
        gesture.pointers.set(pointerId,this);
        if(gesture.view!==this&&!gesture.blocked){
            // A gesture split between canvases cannot edit either view or start a pinch.
            gesture.blocked=true;
            const owner=gesture.view,d=owner.drag;
            owner.closeMenu();
            owner.pointers.clear();
            if(d?.base&&d.mode!=='menu')owner.restoreDrag(d);
            if(d)owner.finishDrag(d,false);
        }
        return gesture.blocked;
    }
    move(e) {
        const d=this.drag;
        if(!d) {
            if(e.pointerType!=='touch'){this.touchLabel=false;this.showHover(this.screen(e));}
            return;
        }
        if(d.mode==='menu'||!this.pointers.has(e.pointerId))return;
        const p=this.screen(e);this.pointers.set(e.pointerId,p);
        if(d.mode==='pinch') {
            if(this.pointers.size!==2)return;
            const [a,b]=[...this.pointers.values()],gap=screenDistance(a,b),mid=mix2(a,b);
            this.camera.panX=(this.camera.panX||0)+mid.x-d.mid.x;this.camera.panY=(this.camera.panY||0)+mid.y-d.mid.y;
            this.zoom(gap/Math.max(1,d.gap),d.mid);d.mid=mid;d.gap=gap;return;
        }
        if(e.pointerId!==d.pointer)return;
        if(!d.moved) {
            const touch=d.pointerType==='touch';
            if(touch?screenDistance(d.start,p)<=touchDragThreshold:screenDistance(d.start,p)<4)return;
            if(d.longPress)clearTimeout(d.longPress);
            d.moved=true;
            if(d.selectOnMove)this.session.setSelection(d.ids);
        }
        const prev=d.last;d.last=p;
        if(d.mode==='pan')return this.pan(p.x-prev.x,p.y-prev.y);
        if(d.mode==='orbit') {
            this.customView=true;this.camera.fromSeat=false;
            this.camera.azimuth=(this.camera.azimuth??-0.75)-(p.x-prev.x)*0.009;
            this.camera.elevation=Math.min(1.55,Math.max(-1.5,(this.camera.elevation??0.55)+(p.y-prev.y)*0.009));this.render();return;
        }
        if(d.mode==='marquee') {
            this.marquee={a:d.start,b:p};
            const left=Math.min(d.start.x,p.x),right=Math.max(d.start.x,p.x),top=Math.min(d.start.y,p.y),bottom=Math.max(d.start.y,p.y);
            const ids=this.scene.entries.filter(en=>en.corners.every(c=>{const q=this.projection.project(c);
                return q.x>=left && q.x<=right && q.y>=top && q.y<=bottom;})).map(en=>en.object.id);
            this.session.setSelection(d.extendSelection?[...d.baseIds,...ids]:ids);return;
        }
        if(d.mode==='sectionDrag'||d.mode==='sectionEnd') {
            const delta=this.planeDelta(d.start,p,point(),axisZ);
            this.session.section=structuredClone(d.section);
            if(d.mode==='sectionEnd')this.session.section[d.key]=add(d.section[d.key],delta);
            else for(const k of ['a','b'])this.session.section[k]=add(d.section[k],delta);
            this.session.notify('view');this.onViewChange?.();return;
        }
        if(d.mode==='empty')return;
        const s=this.session;
        // Each frame starts from pointer-down positions, including the unchanged Current layout.
        const prior=s.project;s.project=structuredClone(d.replay||d.base);this.guides=[];this.candidate=null;
        try {
            if(d.selection) this.editRoom(d,p,e);
            else this.editObject(d,p,e);
            d.edited=true;s.notify('preview');
        } catch(error) {
            s.project=prior;
            if (!(error instanceof RangeError)) throw error;
            if(error.code==='invalidShape' && !d.invalid) this.onInvalid?.(error);
            d.invalid=true;
        }
    }
    planeDelta(a,b,anchor,normal) {
        const start=this.projection.intersect(a,anchor,normal),end=this.projection.intersect(b,anchor,normal);
        if(start&&end)return sub(end,start);
        return add(scale(this.projection.right,(b.x-a.x)/this.projection.pixels),scale(this.projection.up,(a.y-b.y)/this.projection.pixels));
    }
    rotateInView(axes,center,d,p,e,g) {
        const projection=this.projection;
        const reference=axes.reduce((a,b)=>Math.abs(dot(a,projection.right))>=Math.abs(dot(b,projection.right))?a:b);
        const angle=v=>deg(Math.atan2(dot(v,projection.up),dot(v,projection.right)));
        const start=angle(reference),delta=rotationDrag(projection.project(center),d.start,p);
        const directions=g.edges.map(edge=>sub(edge.b,edge.a)).filter(v=>Math.hypot(dot(v,projection.right),dot(v,projection.up))>1e-6);
        const value=snapAngle(start+delta,e.shiftKey,e.altKey,directions.map(angle));
        this.readout=value.toFixed(1)+'°';
        return rotateAxes(axes,projection.toward,value-start);
    }
    editObject(d,p,e) {
        const s=this.session,project=s.project,l=s.layout,g=roomGeometry(project.room);
        if(d.mode==='move'&&d.alt&&!s.grid&&!d.duplicated) {
            const copies=copyObjects(project,l,d.ids);
            if(!copies.length){d.mode='empty';return;}
            const ids=pasteObjects(project,l,copies,0);
            d.ids=ids;d.id=ids[0];s.selection=ids;d.replay=structuredClone(project);d.duplicated=true;
        }
        const obj=project.objects.find(o=>o.id===d.id);if(!obj)return;
        const placement=project[l][obj.id],pose=worldPose(project,obj,placement,g,l),center=add(pose,scale(pose.axes[2],obj.height/2));
        if(s.wallDrag?.id!==obj.id)s.wallDrag={id:obj.id,ids:wallReferences(g,pose).map(ref=>ref.faceId)};
        if(d.mode==='rotate') {
            const automatic=obj.type==='speaker' && (placement.aim??obj.aim)==='seat';
            if(this.type!=='3d' && placement.kind==='free') {
                const axes=this.rotateInView(pose.axes,center,d,p,e,g);
                if(rotatesAtBase(obj)) {
                    setObjectPlacement(project,l,obj.id,rotatedPlacement(obj,placement,poseAngles(axes),g));
                    return;
                }
                const base=sub(center,scale(axes[2],obj.height/2));
                const next=detachPlacement(obj,{...base,...poseAngles(axes)},g);
                if(automatic) {
                    const aligned=worldPose(project,obj,{...next,yaw:0,aim:'seat'},g,l);
                    next.yaw=wrapYaw(next.yaw-aligned.yaw);
                }
                setObjectPlacement(project,l,obj.id,{...placement,...next});
                return;
            }
            if(this.type!=='3d' && placement.kind==='face') {
                const normal=surfaceFrame(g.faces.find(f=>f.id===placement.faces[0])).normal;
                const a=this.projection.intersect(d.start,center,normal),b=this.projection.intersect(p,center,normal);
                if(!a || !b)return;
                const from=sub(a,center),to=sub(b,center);
                const delta=deg(Math.atan2(-dot(normal,cross(from,to)),dot(from,to)));
                const angle=snapAngle(placement.angle+delta,e.shiftKey,e.altKey);
                const changed={...placement,angle},dest=worldPose(project,obj,changed,g,l);
                const correction=sub(center,add(dest,scale(dest.axes[2],obj.height/2)));
                setObjectPlacement(project,l,obj.id,translatePlacement(changed,correction,g));
                this.readout=angle.toFixed(1)+'°';return;
            }
            const rot=d.rotation||(this.type==='plan'?'yaw':'pitch');
            let delta=rotationDrag(this.projection.project(center),d.start,p);
            if(d.rotationAxis && dot(this.projection.toward,d.rotationAxis)<0)delta=-delta;
            const key=placement.kind==='face'?'angle':rot;
            const directions=g.edges.map(edge=>deg(Math.atan2(edge.b.y-edge.a.y,edge.b.x-edge.a.x)));
            const value=snapAngle((key==='angle'?placement.angle:pose[rot])+delta,e.shiftKey,e.altKey,directions);
            const angle=automatic&&key==='yaw'?wrapYaw(placement.yaw+value-pose.yaw):
                obj.type==='furniture'?wrapYaw(value):value;
            setObjectPlacement(project,l,obj.id,rotatedPlacement(obj,placement,{[key]:angle},g));
            this.readout=angle.toFixed(1)+'°';return;
        }
        if(d.mode==='gap') {
            const axis=pose.axes[1];
            const gap=Math.max(0,placement.gap+axisDrag(this.projection,d.start,p,center,axis));
            setObjectPlacement(project,l,obj.id,{...placement,gap});this.readout=dimText(gap,project.unit);return;
        }
        if(d.mode==='resize') {
            let delta;
            if(this.type==='3d') {
                const axis=pose.axes[d.axes[0]];delta=scale(axis,axisDrag(this.projection,d.start,p,d.world,axis));
            } else {
                const normal=unit(cross(pose.axes[d.axes[0]],pose.axes[d.axes[1]]));
                delta=this.planeDelta(d.start,p,d.world,normal);
            }
            const resized=resizeBox(obj,pose,d.axes,d.signs,delta,e.ctrlKey||e.metaKey,e.shiftKey,e.altKey?0:s.grid);
            if(placement.kind==='free') {
                updateObject(project,l,obj.id,resized.patch,translatePlacement(placement,resized.offset,g));
            } else {
                updateObject(project,l,obj.id,resized.patch);
                let next=translatePlacement(placement,resized.offset,g,obj.height);
                if(placement.kind==='face'&&d.axes.includes(1)) {
                    const move=dot(resized.offset,pose.axes[1])-(resized.patch.depth-d.base.objects.find(o=>o.id===obj.id).depth)/2;
                    next={...next,gap:Math.max(0,placement.gap+move)};
                }
                setObjectPlacement(project,l,obj.id,next);
            }
            this.readout=d.axes.map(i=>dimText(resized.patch[dimKeys[i]],project.unit)).join(' × ');return;
        }
        let delta;
        if(d.mode==='axis') delta=scale(d.axis,axisDrag(this.projection,d.start,p,center,d.axis));
        else {
            const normal=this.type==='3d'?placement.kind==='face'?g.faces.find(f=>f.id===placement.faces[0]).normal:axisZ:this.projection.toward;
            delta=this.planeDelta(d.start,p,pose,normal);
        }
        const ids=d.ids||[obj.id];
        const targets=[...g.corners.map(c=>c.point),...g.faces.map(f=>f.center),...g.edges.map(e=>mix(e.a,e.b,0.5))];
        const faces=[...g.faces],seat=this.scene.entries.find(en=>en.object.type==='seat' && isActive(en.placement));
        for(const en of this.scene.entries)if(!ids.includes(en.object.id)){
            targets.push(en.center,...en.corners,...en.faces.map(f=>f.center));faces.push(...en.faces);
            if(seat) {
                const axis=seat.pose.axes[1],offset=sub(en.pose,seat.pose),along=dot(offset,axis);
                targets.push({...sub(add(seat.pose,scale(axis,2*along)),offset),z:en.pose.z});
            }
        }
        const slideNormal=this.type==='3d'?(placement.kind==='face'?pose.axes[1]:axisZ):this.projection.toward;
        const snap=snapTranslation({projection:this.projection,pose,object:obj,delta,targets,faces,normal:slideNormal,
            grid:s.grid,disabled:e.altKey||d.mode==='axis'});
        delta=snap.delta;this.guides=snap.guides;
        if(d.mode==='axis'&&s.grid&&!e.altKey)delta=scale(d.axis,snapValue(dot(add(pose,delta),d.axis),s.grid)-dot(pose,d.axis));
        moveObjects(project,l,ids,delta,g);
        const kind=mountKind(obj.type,obj.subtype);
        if(ids.length===1&&kind!=='free'&&d.mode==='move'&&!e.altKey) {
            const target=this.mountAt(p,kind,add(pose,delta),placement.faces||[]);
            if(target) {
                this.candidate=target;
                const next=attachPlacement(g,kind,target.faces,target.point,placement,obj.height);
                if(next)setObjectPlacement(project,l,obj.id,next);
            }
        }
    }
    mountAt(p,kind,world,oldFaces) {
        const g=this.scene.geometry, proj=this.projection;
        const near=proj.nearPlane,clip=(a,b)=>near?proj.clipSegment(a,b):[a,b];
        if(kind==='face') {
            const hits=hitFaces(g.faces,proj,p,true);
            if(this.type==='3d'&&hits.length) return {faces:[hits[0].face.id],point:hits[0].point};
            let best=null;
            for(const face of g.faces) for(let i=0;i<face.vertices.length;i++) {
                const segment=clip(face.vertices[i],face.vertices[(i+1)%face.vertices.length]);
                if(!segment)continue;
                const [a,b]=segment,near=distanceToSegment(p,proj.project(a),proj.project(b));
                if(near.distance>10 || (best && best.score<=near.distance) || Math.abs(dot(face.normal,proj.toward))>0.8)continue;
                const nearest=mix(a,b,near.t),normal=face.normal;
                best={faces:[face.id],point:sub(world,scale(normal,dot(sub(world,nearest),normal))),score:near.distance};
            }
            return best;
        }
        if(kind==='edge') {
            let best=null;
            for(const edge of g.edges) {
                if (!edge.concave) continue;
                const segment=clip(edge.a,edge.b);
                if(!segment)continue;
                const [a,b]=segment,pa=proj.project(a),pb=proj.project(b),near=distanceToSegment(p,pa,pb);
                if(near.distance>12 || (best && best.score<=near.distance)) continue;
                const t=screenDistance(pa,pb)<1?Math.max(0,Math.min(1,dot(sub(world,a),sub(b,a))/distance(a,b)**2)):near.t;
                best={faces:edge.faces,point:mix(a,b,t),score:near.distance};
            }
            return best;
        }
        return attachmentTargets(g,'corner').filter(t=>(!near||proj.inFront(t.point))&&screenDistance(proj.project(t.point),p)<15).sort((a,b)=>
            screenDistance(proj.project(a.point),p)-screenDistance(proj.project(b.point),p)||
            Number(oldFaces.every(id=>b.faces.includes(id)))-Number(oldFaces.every(id=>a.faces.includes(id))))[0];
    }
    editRoom(d,p,e) {
        const project=this.session.project,sel=d.selection,s=project.room.solids.find(x=>x.id===sel.solidId);if(!s)return;
        const geom=roomGeometry(project.room),face=geom.faces.find(f=>f.id===s.id+'/'+sel.id);
        const anchor=d.world||face?.center||s.position;
        const grid=e.altKey?0:this.session.grid;
        const snap=value=>snapValue(value,grid);
        const wallShift=(normal,amount)=>{
            const origin=dot(anchor,normal);
            return snap(origin+amount)-origin;
        };
        let delta=this.planeDelta(d.start,p,anchor,this.type==='3d'?axisZ:this.projection.toward);
        if(d.mode==='solidRotate') {
            let rotation;
            if(this.type==='3d') {
                const angle=snapAngle(s.rotation.z+rotationDrag(this.projection.project(d.center),d.start,p),e.shiftKey,e.altKey);
                rotation={...s.rotation,z:angle};this.readout=angle.toFixed(1)+'°';
            } else {
                const [x,y,z]=this.rotateInView(rotationAxes(s.rotation),d.center,d,p,e,geom);
                const roll=Math.asin(Math.max(-1,Math.min(1,-x.z)));
                rotation=Math.abs(Math.cos(roll))<1e-7?point(0,deg(roll),deg(Math.atan2(-y.x,y.y))):
                    point(deg(Math.atan2(y.z,z.z)),deg(roll),deg(Math.atan2(x.y,x.x)));
            }
            const rotatedCenter=solidPoint({...s,rotation},d.centerLocal);
            changeRoomElement(project,sel,{...add(s.position,sub(d.center,rotatedCenter)),pitch:rotation.x,roll:rotation.y,yaw:rotation.z});
            return;
        }
        if(d.mode==='solidResize') {
            const axes=rotationAxes(s.rotation),dims=solidDimensions(s);
            const normal=unit(cross(axes[d.axes[0]],axes[d.axes[1]]));
            const shift=this.planeDelta(d.start,p,anchor,normal);
            const anchorLocal=point(d.centerLocal.x,d.centerLocal.y,0);
            const base={...solidPoint(s,anchorLocal),axes};
            const edit=resizeBox(dims,base,d.axes,d.signs,shift,e.ctrlKey||e.metaKey,e.shiftKey,grid);
            const scaled=point(anchorLocal.x*edit.patch.width/dims.width,anchorLocal.y*edit.patch.depth/dims.depth,0);
            const correction=sub(base,solidPoint(s,scaled));
            changeRoomElement(project,sel,{...edit.patch,...add(s.position,add(correction,edit.offset))});
            this.readout=d.axes.map(i=>dimText(edit.patch[dimKeys[i]],project.unit)).join(' × ');return;
        }
        if(d.mode==='solidFace') {
            const amount=axisDrag(this.projection,d.start,p,anchor,d.normal);
            const top=s.tops.find(t=>t.id===d.faceId);
            if(top)changeRoomElement(project,{...sel,kind:'top',id:top.id},{height:snap(top.height+amount)});
            else if(d.faceId!=='floor')changeRoomElement(project,{...sel,kind:'wall',id:d.faceId},{offset:wallShift(d.normal,amount)});
            return;
        }
        if(sel.kind==='solid') {
            const move=snapTranslation({projection:this.projection,pose:s.position,delta,targets:[],grid,
                normal:this.type==='3d'?axisZ:this.projection.toward});
            changeRoomElement(project,sel,add(s.position,move.delta));return;
        }
        if(sel.kind==='vertex') {
            const vertex=s.vertices.find(v=>v.id===sel.id), wp=solidPoint(s,vertex);
            const targets=project.room.solids.flatMap(o=>o.vertices.filter(v=>o!==s||v!==vertex).map(v=>solidPoint(o,v)));
            const move=snapTranslation({projection:this.projection,pose:wp,delta,targets,grid,disabled:e.altKey});
            this.guides=move.guides;const local=solidLocal(s,add(wp,move.delta));
            changeRoomElement(project,sel,{x:local.x,y:local.y});return;
        }
        if(sel.kind==='wall') {
            const amount=this.type==='3d' && face?axisDrag(this.projection,d.start,p,anchor,face.normal):
                wallOffset(s,sel.id,solidLocal(s,add(s.position,delta)));
            const offset=face?wallShift(face.normal,amount):amount;
            changeRoomElement(project,sel,{offset});this.readout=dimText(offset,project.unit);return;
        }
        if(sel.kind==='opening') {
            const opening=project.room.openings.find(o=>o.id===sel.id),f=geom.faces.find(v=>v.id===opening?.faceId);
            if(!f)return;
            delta=this.planeDelta(d.start,p,anchor,f.normal);
            let du=dot(delta,f.frame.u),dv=dot(delta,f.frame.v);
            if(d.mode==='openingSize') {
                const a=[-1,1,1,-1][d.index],b=[-1,-1,1,1][d.index],center=e.ctrlKey||e.metaKey;
                const u=opening.u+a*opening.width/2,v=opening.v+b*opening.height/2;
                du=snap(u+du)-u;dv=snap(v+dv)-v;
                changeRoomElement(project,sel,{width:Math.max(0.03,opening.width+a*du*(center?2:1)),
                    height:Math.max(0.03,opening.height+b*dv*(center?2:1)),u:opening.u+(center?0:du/2),v:opening.v+(center?0:dv/2)});
            } else changeRoomElement(project,sel,{u:snap(opening.u+du),v:snap(opening.v+dv)});
            return;
        }
        const top=s.tops.find(t=>t.id===sel.id);if(!top)return;
        const dz=this.type==='ceiling'?(d.start.y-p.y)/this.projection.pixels:axisDrag(this.projection,d.start,p,anchor,axisZ);
        if(sel.kind==='ridge') {
            changeRoomElement(project,sel,{height:snap(sel.point.z+dz)});this.readout=dimText(snap(sel.point.z+dz),project.unit);return;
        }
        const local=solidLocal(s,add(s.position,delta));
        if(d.mode==='baseline'||d.mode==='baselineEnd') {
            const patch={},index=d.mode==='baseline'?1:d.index+1;
            const dx=snap(top['x'+index]+local.x)-top['x'+index],dy=snap(top['y'+index]+local.y)-top['y'+index];
            for(const i of [1,2]) if(d.mode==='baseline'||i===d.index+1) {
                patch['x'+i]=top['x'+i]+dx;patch['y'+i]=top['y'+i]+dy;
            }
            changeRoomElement(project,sel,patch);return;
        }
        if(d.mode==='slope') {
            const wp=solidLocal(s,anchor),dx=top.x2-top.x1,dy=top.y2-top.y1,run=((wp.x-top.x1)*-dy+(wp.y-top.y1)*dx)/Math.hypot(dx,dy);
            if(Math.abs(run)>1e-5)changeRoomElement(project,sel,{slope:deg(Math.atan((wp.z+dz-top.height)/run))});
            return;
        }
        if(!['plan','ceiling'].includes(this.type))changeRoomElement(project,sel,{height:Math.max(0.02,snap(top.height+dz))});
    }
    up(e,allowTap=true) {
        const gesture=touchGestures.get(this.session),tracked=gesture?.pointers.get(e.pointerId)===this;
        if(tracked){
            gesture.pointers.delete(e.pointerId);
            if(!gesture.pointers.size)touchGestures.delete(this.session);
        }
        const owned=this.pointers.delete(e.pointerId),d=this.drag;
        if(!tracked&&!owned)return;
        if(this.canvas.hasPointerCapture(e.pointerId))this.canvas.releasePointerCapture(e.pointerId);
        if(!d||!owned||d.mode==='pinch'&&this.pointers.size)return;
        this.finishDrag(d,allowTap);
        if(allowTap && d.pendingMenu && !d.moved)this.openMenuAt(e);
    }
    finishDrag(d,allowTap) {
        if(d.longPress)clearTimeout(d.longPress);
        this.suppressMenu=d.button===2 && (d.moved||!allowTap);
        this.session.wallDrag=null;
        if(d.edited)this.session.commit();
        if(d.edited && this.type==='plan' && d.mode==='room' && d.selection?.kind==='solid') {
            // Keep the floor under the pointer when the view adopts the new room bounds.
            const {min,max}=this.scene.geometry.bounds;
            const {project,target}=this.projection;
            const center=project(mix(min,max,.5)),previous=project(target);
            this.camera.panX=(this.camera.panX||0)+center.x-previous.x;
            this.camera.panY=(this.camera.panY||0)+center.y-previous.y;
        }
        this.drag=null;this.guides=[];this.candidate=null;this.readout=null;this.marquee=null;
        if(allowTap&&d.pointerType==='touch'&&!d.moved&&d.mode!=='menu'){
            if(d.toggleId)return this.session.toggleSelection(d.toggleId);
            if(d.clearSelection)return this.session.tab==='room'?this.session.setRoomSelection(null):this.session.setSelection([]);
        }
        this.render();
    }
    restoreDrag(d) {
        const s=this.session;
        s.wallDrag=null;
        s.selection=d.baseIds;s.roomSelection=d.baseRoom;
        if(d.section)s.section=d.section;
        this.guides=[];this.candidate=null;this.readout=null;this.marquee=null;
        if(d.edited) {
            s.project=d.base;d.edited=false;s.commit();
        } else s.notify(d.section?'view':'selection');
        if(d.section)this.onViewChange?.();
    }
    cancel(e) {
        if(this.pointers.has(e.pointerId)&&this.drag?.base&&this.drag.mode!=='menu')this.restoreDrag(this.drag);
        this.up(e,false);
    }
    wheel(e) {
        e.preventDefault();this.touchLabel=false;
        // Electron also listens for Ctrl-wheel on the document to zoom the whole page.
        if(e.ctrlKey||e.metaKey)e.stopPropagation();
        const unit=e.deltaMode===1?16:e.deltaMode===2?this.canvas.clientHeight:1;
        const dx=e.deltaX*unit,dy=e.deltaY*unit;
        if(e.ctrlKey||e.metaKey||this.type==='3d')this.zoom(Math.exp(-dy*0.0018),this.screen(e));
        else if(e.shiftKey&&!dx)this.pan(-dy,0);
        else this.pan(-dx,-dy);
    }
    applyRoomEdit(fn,phase) {
        try { this.session.edit(fn,phase); }
        catch(error) {
            if(error.code!=='invalidShape') throw error;
            this.onInvalid?.(error);
        }
    }
    doubleClick(e) {
        if(this.lastPointerDown==='touch'){e.preventDefault();return;}
        if(this.session.tab!=='room')return;
        const p=this.screen(e),sel=this.roomHit(p);
        if(sel?.kind==='wall') {
            const s=this.session.project.room.solids.find(o=>o.id===sel.solidId);
            const world=this.projection.intersect(p,s.position,axisZ);
            this.applyRoomEdit(project=>{this.session.roomSelection=roomCommand(project,sel,'insertVertex',world&&solidLocal(s,world));});
        }
    }
    roomCommandSelection() {
        const selection=this.session.roomSelection;
        return this.scene?.room?.accepts(selection)?selection:null;
    }
    command(key) {
        const s=this.session,l=s.layout,room=s.tab==='room';
        if(key==='undo'){s.undo();return;}
        if(key==='redo'){s.redo();return;}
        if(key==='all'){if(!room)s.setSelection(Object.keys(s.project[l]));return;}
        if(room) {
            const selection=this.roomCommandSelection();
            if(selection&&['delete','insertVertex','addTop'].includes(key))
                this.applyRoomEdit(project=>{s.roomSelection=roomCommand(project,selection,key);});
            return;
        }
        if(key==='copy'||key==='cut') {
            s.clipboard=copyObjects(s.project,l,s.selection,{localClipboard:true});
            if(s.clipboard.length) navigator.clipboard?.writeText(JSON.stringify({format:'effetune-room-objects-1',items:s.clipboard}))
                .catch(()=>{ /* The session clipboard remains available in restricted contexts. */ });
            if(key==='copy'||!s.clipboard.length){s.notify('clipboard');return;}
            s.edit(project=>removeObjects(project,l,s.clipboard.map(o=>o.object.id)));return;
        }
        if(key==='paste'||key==='duplicate') {
            const copies=key==='paste'?s.clipboard:copyObjects(s.project,l,s.selection);
            if(copies.length)s.edit(project=>{s.selection=pasteObjects(project,l,copies,s.grid||0.05);});return;
        }
        if(key==='delete')s.edit(project=>removeObjects(project,l,s.selection));
        if(key==='detach')s.edit(project=>{
            const obj=project.objects.find(o=>o.id===s.selection[0]),g=roomGeometry(project.room);
            const pose=worldPose(project,obj,project[l][obj.id],g,l);setObjectPlacement(project,l,obj.id,detachPlacement(obj,pose,g));
        });
    }
    keyDown(e) {
        if(keyTarget(e.target))return;
        const key=e.key.toLowerCase(),mod=e.ctrlKey||e.metaKey,s=this.session;
        if(mod) {
            const name=({z:e.shiftKey?'redo':'undo',y:'redo',a:'all',x:'cut',c:'copy',v:'paste',d:'duplicate'})[key];
            if(name==='paste'&&!s.clipboard.length)return;
            if(name){e.preventDefault();this.command(name);}return;
        }
        if(key==='escape') {
            this.closeMenu();
            if(this.drag?.base) {this.cancel({pointerId:this.drag.pointer});return;}
            if(s.tab==='room')s.setRoomSelection(null);else s.setSelection([]);return;
        }
        if(key==='delete'||key==='backspace'){e.preventDefault();this.command('delete');return;}
        if(key===' '){e.preventDefault();this.space=true;this.render();return;}
        if(key==='+'||key==='='||key==='-'||key==='0') {
            e.preventDefault();if(key==='0')this.fit();else this.zoom(key==='-'?1/1.2:1.2);return;
        }
        const dirs={arrowleft:[-1,0],arrowright:[1,0],arrowup:[0,1],arrowdown:[0,-1]};
        if(!dirs[key]||!this.projection)return;
        e.preventDefault();
        const [x,y]=dirs[key],step=(s.grid||0.01)*(e.shiftKey?10:1);
        if(s.tab==='room'?!s.roomSelection:!s.selection.length) {
            const pixels=e.shiftKey?100:20;
            return this.pan(x*pixels,-y*pixels);
        }
        const delta=add(scale(this.type==='3d'?axisX:this.projection.right,x*step),scale(this.type==='3d'?axisY:this.projection.up,y*step));
        if(s.tab==='room') {
            if(!this.scene.room?.accepts(s.roomSelection))return;
            const sel=s.roomSelection,solid=s.project.room.solids.find(o=>o.id===sel.solidId),v=solid?.vertices.find(a=>a.id===sel.id);
            if(!solid)return;
            const local=solidLocal(solid,add(solid.position,delta));
            let patch;
            if(sel.kind==='solid')patch=add(solid.position,delta);
            else if(sel.kind==='vertex'&&v)patch={x:v.x+local.x,y:v.y+local.y};
            else if(sel.kind==='wall') {
                const offset=wallOffset(solid,sel.id,local);
                if(Math.abs(offset)<1e-10)return;
                patch={offset};
            }
            else if(sel.kind==='top')patch={height:solid.tops.find(t=>t.id===sel.id).height+(x||y)*step};
            else if(sel.kind==='ridge')patch={height:sel.point.z+(x||y)*step};
            if(!patch)return;
            this.applyRoomEdit(project=>changeRoomElement(project,sel,patch),'preview');
        } else if(s.selection.length)s.edit(project=>moveObjects(project,s.layout,s.selection,delta),'preview');
        else return;
        this.keyEditing=true;
    }
    keyUp(e) {
        if(e.key===' '){this.space=false;this.render();}
        if(e.key.startsWith('Arrow')&&this.keyEditing){this.keyEditing=false;this.session.commit();}
    }
    blur() { this.space=false;if(this.keyEditing){this.keyEditing=false;this.session.commit();} }
    contextMenu(e) {
        e.preventDefault();
        if(this.lastPointerDown==='touch')return;
        const d=this.drag;
        // Some platforms send contextmenu on press, before a right drag can be distinguished.
        if(d?.button===2){d.pendingMenu=true;return;}
        if(d?.button===0&&!['orbit','pan'].includes(d.mode))this.cancel({pointerId:d.pointer});
        if((e.button===2 && this.suppressMenu)||this.drag?.moved)return;
        this.openMenuAt(e);
    }
    openMenuAt(e) {
        const s=this.session,room=s.tab==='room',p=this.screen(e);
        if(room) {
            const sel=this.handleAt(p)?.selection||this.roomHit(p);s.setRoomSelection(sel);
        } else {const hit=this.objectHit(p);if(hit&&!s.selection.includes(hit))s.setSelection([hit]);}
        this.showEditMenu(e.clientX,e.clientY);
    }
    showEditMenu(x,y,anchor) {
        this.closeMenu();
        const s=this.session,room=s.tab==='room';
        const obj=s.project.objects.find(o=>o.id===s.selection[0]),placement=s.project[s.layout][obj?.id];
        const items=[],sel=room?this.roomCommandSelection():null;
        if(room) {
            if(sel?.kind==='wall')items.push(['insertVertex']);
            if(sel?.kind==='vertex')items.push(['delete',false,'deleteVertex']);
            if(sel?.kind==='top')items.push(['addTop'],['delete',false,'deleteTop']);
        } else if(placement?.kind==='face')items.push(['detach']);
        const disabled=disabledCommands(s,sel);
        for(const key of ['undo','redo',null,'cut','copy','paste','duplicate','delete',null,'all'])
            items.push(key?[key,disabled[key]]:null);
        const menu=create(document.body,'div','rt-context-menu');this.menu=menu;this.menuAnchor=anchor;
        menu.setAttribute('role','menu');
        for(const item of items) {
            if(!item){create(menu,'hr');continue;}
            const [key,disabled,label=key]=item;
            const b=button(menu,this.t(label),this.t(label),()=>{this.closeMenu();this.command(key);this.canvas.focus();});
            b.disabled=Boolean(disabled);b.setAttribute('role','menuitem');
        }
        if(anchor){
            anchor.setAttribute('aria-expanded','true');
            const {top,bottom}=anchor.getBoundingClientRect(),below=innerHeight-bottom-4,above=top-4;
            const openAbove=menu.getBoundingClientRect().height>below&&above>below;
            menu.style.maxHeight=Math.max(0,openAbove?above:below)+'px';
            y=openAbove?top-menu.getBoundingClientRect().height-4:bottom+4;
        }
        const bounds=menu.getBoundingClientRect();
        menu.style.left=Math.max(0,Math.min(innerWidth-bounds.width,x))+'px';
        menu.style.top=Math.max(0,Math.min(innerHeight-bounds.height,y))+'px';
        const enabled=[...menu.querySelectorAll('button:not(:disabled)')];enabled[0]?.focus({preventScroll:true});
        menu.onkeydown=ev=>{
            if(ev.key==='Escape'){this.closeMenu();(anchor||this.canvas).focus();return;}
            if(ev.key==='ArrowDown'||ev.key==='ArrowUp') {
                ev.preventDefault();const i=enabled.indexOf(document.activeElement);
                enabled[(i+(ev.key==='ArrowDown'?1:-1)+enabled.length)%enabled.length]?.focus();
            }
        };
        this.outside=ev=>{if(!menu.contains(ev.target)&&!anchor?.contains(ev.target))this.closeMenu();};
        document.addEventListener('pointerdown',this.outside,true);
    }
    closeMenu() {
        this.menu?.remove();this.menu=null;
        this.menuAnchor?.setAttribute('aria-expanded','false');this.menuAnchor=null;
        if(this.outside)document.removeEventListener('pointerdown',this.outside,true);
        this.outside=null;
    }
    dispose() {
        if(this.drag?.longPress)clearTimeout(this.drag.longPress);
        const gesture=touchGestures.get(this.session);
        if(gesture){
            for(const [id,view] of gesture.pointers)if(view===this)gesture.pointers.delete(id);
            if(!gesture.pointers.size)touchGestures.delete(this.session);
        }
        this.closeMenu();this.unsub();this.events.abort();this.observer.disconnect();this.theme.disconnect();
        this.session.sectionViews?.delete(this);this.session.sectionVisible=Boolean(this.session.sectionViews?.size);
        this.gl?.dispose();this.stage.remove();
    }
}
const mix2=(a,b)=>({x:(a.x+b.x)/2,y:(a.y+b.y)/2});
