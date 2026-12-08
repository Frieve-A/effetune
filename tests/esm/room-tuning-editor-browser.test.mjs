import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { chromium } from 'playwright';

const site='https://room-editor.test';
const root=new URL('../../',import.meta.url);
const labels=JSON.parse(await readFile(new URL('features/room-tuning/locales/en.json5',root),'utf8'));
const fixture=`<!doctype html><html><head><link rel="stylesheet" href="/css/effetune-theme.css">
<link rel="stylesheet" href="/features/room-tuning/view.css"><script src="/plugins/theme-palette.js"></script>
<style>main{display:flex;height:500px}main>div{width:500px}[hidden]{display:none!important}</style></head>
<body><main><div id="a"></div><div id="b"></div></main><script type="module">
import {createProject,RoomSession,addObject} from '/features/room-tuning/model.js';
import {RoomView} from '/features/room-tuning/views.js';
const session=new RoomSession(createProject({roof:'gable'}));
const labels=${JSON.stringify(labels)};
const translate=key=>labels[key];
const views=[new RoomView(document.querySelector('#a'),session,{type:'plan',t:translate}),
    new RoomView(document.querySelector('#b'),session,{type:'3d',primary:false,t:translate})];
window.fixture={session,views,addObject};</script></body></html>`;

async function openEditor(page) {
    // An intercepted origin exercises native modules and WebGL without starting a server.
    await page.route(site+'/**',async route=>{
        const path=new URL(route.request().url()).pathname;
        if(path==='/')return route.fulfill({contentType:'text/html',body:fixture});
        if(path!=='/features/measurement/channel-colors.js' &&
            !/^\/(?:features\/room-tuning|js\/visualizer|plugins|css)\/[\w.-]+\.(?:js|css)$/.test(path))
            return route.fulfill({status:404,body:''});
        await route.fulfill({contentType:path.endsWith('.css')?'text/css':'text/javascript',
            body:await readFile(new URL('.'+path,root))});
    });
    await page.goto(site);
    await page.waitForFunction(()=>window.fixture?.views[0].scene);
}

test('Plan and perspective views share selection, pointer edits, camera state and WebGL restoration', async () => {
    const browser=await chromium.launch({headless:true,args:['--enable-unsafe-swiftshader']});
    try {
        const page=await browser.newPage({viewport:{width:1100,height:650}});
        const errors=[];
        page.on('pageerror',e=>errors.push(e.message));
        await openEditor(page);
        assert.deepEqual(errors,[]);
        const position=async i=>page.evaluate(i=>{
            const {views,session}=window.fixture,v=views[i],s=v.scene.entries.find(e=>e.object.channel==='L');
            const p=v.projection.project(s.center),b=v.canvas.getBoundingClientRect();
            return {x:p.x+b.left,y:p.y+b.top,id:s.object.id,place:session.project.current[s.object.id]};
        },i);
        const start=await position(0);
        await page.mouse.click(start.x,start.y);
        assert.deepEqual(await page.evaluate(()=>window.fixture.session.selection),[start.id]);
        await page.keyboard.press('ArrowRight');
        const nudged=await position(0);
        near(nudged.place.x,start.place.x+0.01);
        await page.keyboard.press('Control+z');
        near((await position(0)).place.x,start.place.x);
        const roomKeys=await page.evaluate(()=>{
            const {session,views}=window.fixture,view=views[0];
            session.setTab('room');view.canvas.focus();
            const solid=()=>session.project.room.solids[0],walls=()=>structuredClone(solid().vertices);
            const roomKey=key=>{
                for(const type of ['keydown','keyup'])view.canvas.dispatchEvent(new KeyboardEvent(type,{key,bubbles:true}));
            };
            const original=JSON.stringify(session.project),index=session.history.index;
            for(const key of ['ArrowRight','Delete'])roomKey(key);
            const hiddenSelectionKept=JSON.stringify(session.project)===original&&session.history.index===index;
            const before=walls(),vertical=before.findIndex((a,i)=>a.x===before[(i+1)%before.length].x);
            const wall={kind:'wall',id:before[vertical].edgeId,solidId:solid().id};
            session.setRoomSelection(wall);
            roomKey('ArrowUp');const parallel=walls();
            roomKey('ArrowRight');const across=walls();
            while(session.history.index>index)session.undo();
            session.setRoomSelection(null);session.setTab('layout');
            return {hiddenSelectionKept,before,vertical,parallel,across};
        });
        assert.deepEqual(roomKeys.parallel,roomKeys.before,'a key parallel to the selected wall leaves it in place');
        for(const i of [roomKeys.vertical,(roomKeys.vertical+1)%roomKeys.before.length]){
            near(roomKeys.across[i].x,roomKeys.before[i].x+.01);near(roomKeys.across[i].y,roomKeys.before[i].y);
        }
        assert.ok(roomKeys.hiddenSelectionKept,'Room shortcuts leave the hidden Layout selection and its history unchanged');
        await page.mouse.move(start.x,start.y);
        await page.mouse.down();await page.mouse.move(start.x+24,start.y-16,{steps:5});await page.mouse.up();
        const moved=await position(0);
        assert.ok(Math.abs(moved.place.x-start.place.x)>0.1);
        await page.keyboard.press('Control+z');
        near((await position(0)).place.x,start.place.x);
        await page.evaluate(()=>window.fixture.session.setSelection([]));
        const renderer=await page.evaluate(()=>Boolean(window.fixture.views[1].gl?.program));
        assert.equal(renderer,true,'The software WebGL implementation must create a shader program');
        const perspective=await position(1);
        await page.mouse.click(perspective.x,perspective.y);
        assert.deepEqual(await page.evaluate(()=>window.fixture.session.selection),[start.id]);
        const box=await page.locator('#b .rt-overlay').boundingBox();
        await page.mouse.move(box.x+135,box.y+90);await page.mouse.down({button:'right'});
        await page.mouse.move(box.x+180,box.y+108,{steps:4});await page.mouse.up({button:'right'});
        assert.deepEqual(await page.evaluate(()=>[Boolean(window.fixture.views[1].camera.azimuth),window.fixture.session.canUndo]),[true,false]);
        await page.evaluate(()=>{
            const gl=window.fixture.views[1].gl.gl;
            window.loss=gl.getExtension('WEBGL_lose_context');window.loss.loseContext();
        });
        await page.waitForFunction(()=>!window.fixture.views[1].message.hidden);
        await page.evaluate(()=>window.loss.restoreContext());
        await page.waitForFunction(()=>window.fixture.views[1].gl.program && window.fixture.views[1].message.hidden);
        await page.evaluate(()=>{
            const [a,b]=window.fixture.views;
            a.setType('front');b.setType('section');window.fixture.session.setTab('room');
        });
        const handles=await page.evaluate(()=>window.fixture.views.map(v=>v.handles.filter(h=>h.selection?.kind==='ridge').length));
        assert.ok(handles.every(n=>n>=1));
        await page.evaluate(()=>{
            const {views,session,addObject}=window.fixture;
            views[0].setType('plan');views[1].setType('3d');session.setTab('layout');
            session.edit(p=>{session.selection=addObject(p,'current','furniture','cabinet');});
            session.setLayout('plan');
        });
        const handle=async(mode)=>page.evaluate(mode=>{
            const v=window.fixture.views[0],h=v.handles.find(h=>h.mode===mode&&(!h.signs||h.signs[0]===1&&h.signs[1]===1));
            const r=v.canvas.getBoundingClientRect();
            return {x:r.left+h.screen.x,y:r.top+h.screen.y};
        },mode);
        const selected=()=>page.evaluate(()=>{
            const s=window.fixture.session,id=s.selection[0],o=s.project.objects.find(o=>o.id===id);
            return {id,width:o.width,p:s.project.plan[id],c:s.project.current[id],count:s.project.objects.length};
        });
        const cabinet=await selected(),size=await handle('resize');
        await page.mouse.move(size.x,size.y);await page.mouse.down();await page.mouse.move(size.x+18,size.y-12,{steps:4});await page.mouse.up();
        assert.ok((await selected()).width>cabinet.width+0.1);
        const turn=await handle('rotate');
        await page.mouse.move(turn.x,turn.y);await page.mouse.down();await page.mouse.move(turn.x+24,turn.y+7,{steps:4});await page.mouse.up();
        const rotated=await selected();
        assert.ok(Math.abs(rotated.p.yaw)>5);assert.deepEqual(rotated.c,cabinet.c);
        await page.keyboard.press('Control+c');await page.keyboard.press('Control+v');
        const pasted=await selected();
        assert.notEqual(pasted.id,cabinet.id);assert.equal(pasted.c,undefined);
        await page.keyboard.press('Delete');await page.keyboard.press('Control+z');
        assert.equal(await page.evaluate(()=>window.fixture.session.project.objects.length),pasted.count);
        // Use the visible ridge handle in elevation to edit both gable planes in one gesture.
        const ridge=await page.evaluate(()=>{
            const {session,views}=window.fixture;views[0].setType('front');session.setTab('room');
            const h=views[0].handles.find(h=>h.selection?.kind==='ridge'),r=views[0].canvas.getBoundingClientRect();
            return {x:h.screen.x+r.left,y:h.screen.y+r.top,z:views[0].scene.geometry.bounds.max.z};
        });
        await page.mouse.move(ridge.x,ridge.y);await page.mouse.down();await page.mouse.move(ridge.x,ridge.y-15,{steps:4});await page.mouse.up();
        assert.ok(await page.evaluate(z=>window.fixture.views[0].scene.geometry.bounds.max.z>z+0.05,ridge.z));
        const axis=await page.evaluate(()=>{
            const {session,views}=window.fixture;session.setTab('layout');
            const obj=session.project.objects.find(o=>o.type==='subwoofer') || {id:null};
            let id=obj.id;
            if(!id)session.edit(p=>{[id]=window.fixture.addObject(p,'plan','subwoofer');});
            session.setSelection([id]);
            const v=views[1],h=v.handles.find(h=>h.mode==='axis'&&h.axis.z===1),r=v.canvas.getBoundingClientRect();
            return {x:r.left+h.screen.x,y:r.top+h.screen.y,id,z:session.project.plan[id].z};
        });
        await page.mouse.move(axis.x,axis.y);await page.mouse.down();await page.mouse.move(axis.x,axis.y-18,{steps:4});await page.mouse.up();
        assert.ok(await page.evaluate(({id,z})=>window.fixture.session.project.plan[id].z>z+0.05,axis));
        const trap=await page.evaluate(()=>{
            const {session,views,addObject}=window.fixture;views[0].setType('plan');
            let id;session.edit(p=>{[id]=addObject(p,'plan','trap','trihedral');});
            session.setSelection([]);
            const v=views[0],en=v.scene.entries.find(e=>e.object.id===id),r=v.canvas.getBoundingClientRect();
            const project=world=>{const pt=v.projection.project(world);return {x:pt.x+r.left,y:pt.y+r.top};};
            const original=en.placement;
            const next=v.scene.geometry.corners.find(c=>Math.hypot(c.point.x-en.center.x,c.point.y-en.center.y)>2);
            return {id,original,from:project(en.center),to:project(next.point)};
        });
        await page.mouse.move(trap.from.x,trap.from.y);await page.mouse.down();
        await page.mouse.move(trap.to.x,trap.to.y,{steps:7});await page.mouse.up();
        const mounted=await page.evaluate(id=>window.fixture.session.project.plan[id],trap.id);
        assert.equal(mounted.kind,'corner');assert.notDeepEqual(mounted.faces,trap.original.faces);
        await page.keyboard.press('Control+z');
        assert.deepEqual(await page.evaluate(id=>window.fixture.session.project.plan[id],trap.id),trap.original);
        const themeImages=[];
        for(const name of ['graphite','paper','midnight','ember','mint']) {
            await page.evaluate(async name=>{
                document.documentElement.dataset.theme=name;
                await new Promise(requestAnimationFrame);
            },name);
            themeImages.push(await page.locator('#a .rt-overlay').evaluate(canvas=>canvas.toDataURL()));
        }
        assert.equal(new Set(themeImages).size,5);
        await page.evaluate(()=>{const {session,views}=window.fixture;session.setTab('room');views[1].fit();});
        const cdp=await page.context().newCDPSession(page);
        await cdp.send('Emulation.setTouchEmulationEnabled',{enabled:true,maxTouchPoints:3});
        for(const tab of ['room','layout']) {
            const start=await page.evaluate(tab=>{
                const {session,views}=window.fixture;session.setTab(tab);
                const v=views[1],bounds=v.canvas.getBoundingClientRect(),p={x:15,y:15};
                const x=bounds.left+p.x,y=bounds.top+p.y;
                return {x,y,empty:document.elementFromPoint(x,y)===v.canvas&&!v.handleAt(p)&&!v.roomHit(p)&&!v.objectHits(p).length,
                    azimuth:v.camera.azimuth??-0.75,project:JSON.stringify(session.project)};
            },tab);
            assert.ok(start.empty);
            await cdp.send('Input.dispatchTouchEvent',{type:'touchStart',touchPoints:[{x:start.x,y:start.y}]});
            await cdp.send('Input.dispatchTouchEvent',{type:'touchMove',touchPoints:[{x:start.x+26,y:start.y+7}]});
            await cdp.send('Input.dispatchTouchEvent',{type:'touchEnd',touchPoints:[]});
            const result=await page.evaluate(()=>({azimuth:window.fixture.views[1].camera.azimuth,
                project:JSON.stringify(window.fixture.session.project)}));
            assert.ok(Math.abs(result.azimuth-start.azimuth)>0.1);
            assert.equal(result.project,start.project);
        }
        const touchStart=await page.evaluate(()=>{
            const {session,views}=window.fixture,v=views[0];v.setType('plan');v.fit();session.setSelection([]);
            const entry=v.scene.entries.find(e=>e.object.channel==='L'),p=v.projection.project(entry.center);
            const rect=v.canvas.getBoundingClientRect();
            return {x:rect.left+p.x,y:rect.top+p.y,project:JSON.stringify(session.project),index:session.history.index};
        });
        const touch=(type,...points)=>cdp.send('Input.dispatchTouchEvent',{type,touchPoints:points});
        const first={x:touchStart.x,y:touchStart.y,id:1},dragged={...first,x:first.x+25},
            second={x:first.x+65,y:first.y-45,id:2};
        assert.ok(await page.evaluate(({x,y})=>document.elementFromPoint(x,y)===window.fixture.views[0].canvas,second));
        await touch('touchStart',first);await touch('touchMove',dragged);
        assert.notEqual(await page.evaluate(()=>JSON.stringify(window.fixture.session.project)),touchStart.project);
        await touch('touchStart',dragged,second);
        await touch('touchMove',{...dragged,x:dragged.x+14,y:dragged.y-12},{...second,x:second.x+14,y:second.y-12});
        await page.waitForFunction(()=>{
            const camera=window.fixture.views[0].camera;
            return Math.abs(camera.zoom-1)<.01 && Math.abs(camera.panX-14)<1 && Math.abs(camera.panY+12)<1;
        });
        const spreadLeft={...dragged,x:dragged.x-18,y:dragged.y+15},spreadRight={...second,x:second.x+25,y:second.y+15};
        await touch('touchMove',spreadLeft,spreadRight);
        await page.waitForFunction(()=>window.fixture.views[0].camera.zoom>1.2);
        const camera=await page.evaluate(()=>window.fixture.views[0].camera);
        assert.ok(Math.hypot(camera.panX,camera.panY)>1,'two fingers zoom and pan the view');
        await touch('touchEnd',spreadLeft);
        const remaining={...spreadRight,x:spreadRight.x-8};
        await touch('touchMove',remaining);
        assert.deepEqual(await page.evaluate(()=>window.fixture.views[0].camera),camera);
        const replacement={id:3,x:remaining.x-45,y:remaining.y},extended={...replacement,x:replacement.x-25};
        await touch('touchStart',remaining,replacement);
        assert.equal(await page.evaluate(()=>window.fixture.views[0].pointers.size),2,'a re-planted finger resumes two-finger navigation');
        assert.deepEqual(await page.evaluate(()=>window.fixture.views[0].camera),camera,'replanting leaves the view in place');
        await touch('touchMove',remaining,extended);
        await page.waitForFunction(expected=>Math.abs(window.fixture.views[0].camera.zoom-expected)<.025,camera.zoom*70/45);
        await touch('touchStart',remaining,extended,{x:first.x-30,y:first.y-25,id:4});
        assert.deepEqual(await page.evaluate(()=>{const v=window.fixture.views[0];return [v.drag.mode,v.pointers.size];}),['pinch',2]);
        await touch('touchEnd');
        assert.deepEqual(await page.evaluate(()=>{
            const {session,views}=window.fixture;
            return [JSON.stringify(session.project),session.history.index,session.selection,views[0].drag];
        }),[touchStart.project,touchStart.index,[],null],'changing to navigation cancels the unfinished object edit');
        await page.evaluate(()=>window.fixture.views[0].fit());
        await touch('touchStart',first);await touch('touchMove',dragged);await touch('touchCancel');
        assert.equal(await page.evaluate(()=>JSON.stringify(window.fixture.session.project)),touchStart.project);
        await touch('touchStart',first);await touch('touchMove',dragged);await touch('touchEnd');
        assert.equal(await page.evaluate(()=>window.fixture.session.history.index),touchStart.index+1);
        await page.evaluate(()=>window.fixture.session.undo());
        assert.equal(await page.evaluate(()=>JSON.stringify(window.fixture.session.project)),touchStart.project);
        await page.evaluate(()=>{
            const {session,views}=window.fixture;session.setTab('room');
            views[0].setType('front');const top=session.project.room.solids[0].tops[0];
            session.setRoomSelection({kind:'top',solidId:'room',id:top.id});
            views[0].command('addTop');session.undo();views[0].canvas.focus();
        });
        await page.keyboard.press('ArrowUp');
        assert.equal(await page.evaluate(()=>window.fixture.session.roomSelection),null);
        const panelId=await page.evaluate(()=>{
            const {session,addObject,views}=window.fixture;
            session.setTab('layout');session.setLayout('plan');views[0].setType('plan');
            let id;
            session.edit(p=>{[id]=addObject(p,'plan','panel','panel');
                p.plan[id]={kind:'free',x:1.3,y:2.2,z:.45,yaw:23,pitch:11,roll:-8};});
            session.setSelection([id]);return id;
        });
        for(const [type,reverse] of [['front',false],['front',true],['side',false],['section',false]]) {
            const gesture=await page.evaluate(({type,reverse,id})=>{
                const {session,views}=window.fixture,v=views[0];
                session.section={a:{x:0,y:1,z:0},b:{x:4,y:3,z:0}};
                v.setType(type);v.camera.reverse=reverse;v.render();
                const entry=v.scene.entries.find(e=>e.object.id===id),h=v.handles.find(h=>h.mode==='rotate');
                const center=v.projection.project(entry.center),r=v.canvas.getBoundingClientRect();
                const dx=h.screen.x-center.x,dy=h.screen.y-center.y,a=25*Math.PI/180;
                return {from:[r.left+h.screen.x,r.top+h.screen.y],
                    to:[r.left+center.x+dx*Math.cos(a)+dy*Math.sin(a),r.top+center.y-dx*Math.sin(a)+dy*Math.cos(a)],
                    center:entry.center,axes:entry.pose.axes,toward:v.projection.toward,right:v.projection.right,up:v.projection.up};
            },{type,reverse,id:panelId});
            await page.keyboard.down('Alt');await page.mouse.move(...gesture.from);await page.mouse.down();
            await page.mouse.move(...gesture.to,{steps:4});await page.mouse.up();await page.keyboard.up('Alt');
            const after=await page.evaluate(id=>{
                const e=window.fixture.views[0].scene.entries.find(o=>o.object.id===id);return {center:e.center,axes:e.pose.axes};
            },panelId);
            const dot=(a,b)=>a.x*b.x+a.y*b.y+a.z*b.z;
            const a=25*Math.PI/180;
            for(const i of [0,1,2]){
                const original=gesture.axes[i],now=after.axes[i],x=dot(original,gesture.right),y=dot(original,gesture.up);
                assert.ok(Math.abs(dot(now,gesture.toward)-dot(original,gesture.toward))<.001,type);
                assert.ok(Math.abs(dot(now,gesture.right)-(x*Math.cos(a)-y*Math.sin(a)))<.04,type);
                assert.ok(Math.abs(dot(now,gesture.up)-(x*Math.sin(a)+y*Math.cos(a)))<.04,type);
            }
            for(const axis of ['x','y','z'])near(after.center[axis],gesture.center[axis]);
        }
        await page.evaluate(id=>{
            const {session,views}=window.fixture;views[0].setType('plan');
            session.edit(p=>{
                Object.assign(p.objects.find(o=>o.id===id),{width:.65,depth:.45,height:.7});
                Object.assign(p.plan[id],{x:3.3,y:1.6,yaw:0,pitch:0,roll:0});
            });
        },panelId);
        for(const cancel of ['Escape','pointercancel']) {
            const start=await page.evaluate(id=>{
                const {views,session}=window.fixture,v=views[0];v.setType('plan');v.fit();
                const e=v.scene.entries.find(o=>o.object.id===id),q=v.projection.project(e.center),r=v.canvas.getBoundingClientRect();
                if(v.handleAt(q) || v.objectHits(q)[0]!==id)throw new Error('No clear draggable target');
                return {x:q.x+r.left,y:q.y+r.top,count:session.project.objects.length,project:JSON.stringify(session.project),
                    selected:session.selection,index:session.history.index};
            },panelId);
            await page.keyboard.down('Alt');await page.mouse.move(start.x,start.y);await page.mouse.down();
            await page.mouse.move(start.x+25,start.y-13,{steps:4});
            assert.equal(await page.evaluate(()=>window.fixture.session.project.objects.length),start.count+1);
            if(cancel==='Escape')await page.keyboard.press('Escape');
            else await page.evaluate(()=>{const v=window.fixture.views[0];
                v.canvas.dispatchEvent(new PointerEvent('pointercancel',{pointerId:v.drag.pointer,bubbles:true}));});
            await page.mouse.up();await page.keyboard.up('Alt');
            assert.deepEqual(await page.evaluate(()=>{const s=window.fixture.session;
                return [JSON.stringify(s.project),s.selection,s.history.index];}),[start.project,start.selected,start.index]);
        }
        const preview=await page.evaluate(()=>{
            const {views,session}=window.fixture,v=views[0];session.setLayout('current');session.setSelection([]);
            const plan=structuredClone(session.project.plan),seat=session.project.objects.find(o=>o.type==='seat');
            plan[seat.id].x+=.4;
            const labels=[],ctx=v.context,original=ctx.fillText;
            ctx.fillText=function(t,...args){labels.push(t);original.call(this,t,...args);};
            try{v.setResults({overlay:'layout',preview:{layout:plan}});}finally{ctx.fillText=original;}
            return labels;
        });
        assert.ok(preview.includes('+'),'A Plan-only object has a candidate outline in Current');
        assert.ok(preview.filter(t=>t==='➜').length>=3,'Main seat and both re-aimed stereo speakers appear in the candidate');
        const maps=await page.evaluate(async()=>{
            const {mapGradient}=await import('/features/room-tuning/view-drawing.js'),v=window.fixture.views[0];
            const rows=[];
            for(const kind of ['placement','seats','pressure']){
                const values=Float32Array.from(kind==='placement'?[-2,0,8]:[0,1,2]);
                const map={...v.mapPlane(),columns:3,rows:1,min:values[0],max:values[2],values};
                v.setResults({overlay:kind,map});
                const pixels=v.heat.image.getContext('2d').getImageData(0,0,3,1).data;
                const gradient=mapGradient(kind,map.min,map.max);
                const stops=[...gradient.matchAll(/rgba\(([^)]+)\) ([\d.]+)%/g)].map(m=>({
                    color:m[1].split(',').slice(0,3).map(Number),offset:Number(m[2])}));
                rows.push({kind,stops,pixels:[0,1,2].map(i=>[...pixels.slice(i*4,i*4+3)])});
            }
            return rows;
        });
        for(const {kind,stops,pixels} of maps){
            assert.deepEqual(stops.map(s=>s.offset),kind==='placement'?[0,20,100]:[0,100]);
            for(const [i,stop] of stops.entries()){
                const pixel=pixels[kind==='placement'?i:i*2];
                stop.color.forEach((c,k)=>assert.ok(Math.abs(c-pixel[k])<=1));
            }
        }
        assert.deepEqual(errors,[]);
    } finally {await browser.close();}
});
test('Floor and ceiling plans pick their own geometry and share the selected ceiling with elevations',async()=>{
    const browser=await chromium.launch({args:['--enable-unsafe-swiftshader']});
    try{
        const page=await browser.newPage({viewport:{width:1100,height:650},deviceScaleFactor:1.5});
        await openEditor(page);
        const initial=await page.evaluate(()=>{
            const {session,views:[floor,ceiling]}=window.fixture;
            session.setTab('room');ceiling.setType('ceiling');
            const point=(view,world)=>{
                const p=view.projection.project(world),r=view.canvas.getBoundingClientRect();
                return [p.x+r.left,p.y+r.top];
            };
            const face=ceiling.scene.geometry.faces.find(f=>f.id==='room/roof0');
            const sofa=session.project.objects.find(o=>o.subtype==='sofa');
            return {top:session.project.room.solids[0].tops[0],model:JSON.stringify(session.project),
                wall:point(floor,{x:4,y:2.1,z:0}),sofa:point(floor,floor.scene.entries.find(e=>e.object.id===sofa.id).center),
                roof:point(ceiling,face.center)};
        });
        const drag=async(from,dx,dy)=>{
            await page.mouse.move(...from);await page.mouse.down();
            await page.mouse.move(from[0]+dx,from[1]+dy,{steps:4});await page.mouse.up();
        };
        const top=()=>page.evaluate(()=>window.fixture.session.project.room.solids[0].tops[0]);
        await page.mouse.move(...initial.wall);
        await page.locator('#a .rt-room-hover').filter({hasText:'Right wall'}).waitFor();
        await page.mouse.click(...initial.wall);
        assert.equal(await page.evaluate(()=>window.fixture.session.roomSelection.id),'wall1');
        await page.mouse.move(...initial.roof);
        await page.locator('#b .rt-room-hover').waitFor();
        assert.match(await page.locator('#b .rt-room-hover').innerText(),/Ceiling 1.*°/);
        await page.mouse.click(...initial.roof);
        assert.deepEqual(await page.evaluate(()=>window.fixture.session.roomSelection),{kind:'top',solidId:'room',id:'roof0'});
        assert.ok(await page.evaluate(()=>window.fixture.views[0].handles.every(h=>!h.mode.startsWith('baseline'))));
        await page.mouse.move(...initial.sofa);
        assert.ok(await page.locator('#a .rt-room-hover').isHidden());
        await drag(initial.sofa,24,-14);
        assert.deepEqual(await page.evaluate(()=>{
            const {session}=window.fixture;return [session.roomSelection,session.history.index,JSON.stringify(session.project)];
        }),[null,0,initial.model]);
        await drag(initial.roof,16,11);
        assert.deepEqual(await top(),initial.top,'dragging the ceiling face selects without moving the baseline');
        const baseline=await page.evaluate(()=>{
            const view=window.fixture.views[1],r=view.canvas.getBoundingClientRect();
            const [a,b]=view.handles.filter(h=>h.mode==='baselineEnd').map(h=>h.screen);
            return {end:[r.x+a.x,r.y+a.y],line:[r.x+.75*a.x+.25*b.x,r.y+.75*a.y+.25*b.y]};
        });
        await drag(baseline.line,16,11);
        const shifted=await top();
        assert.notEqual(shifted.x1,initial.top.x1);
        near(shifted.x2-initial.top.x2,shifted.x1-initial.top.x1);
        near(shifted.y2-initial.top.y2,shifted.y1-initial.top.y1);
        await page.keyboard.press('Control+z');
        await drag(baseline.end,16,11);
        const tilted=await top();
        assert.notEqual(tilted.x1,initial.top.x1);
        assert.deepEqual([tilted.x2,tilted.y2],[initial.top.x2,initial.top.y2]);
        await page.keyboard.press('Control+z');
        const handle=await page.evaluate(()=>{
            const view=window.fixture.views[0];view.setType('front');
            const h=view.handles.find(h=>h.mode==='room'&&h.selection?.kind==='top');
            const r=view.canvas.getBoundingClientRect();return [r.x+h.screen.x,r.y+h.screen.y];
        });
        await drag(handle,0,-16);
        assert.ok((await top()).height>initial.top.height+.05);
    }finally{await browser.close();}
});
function near(a,b){assert.ok(Math.abs(a-b)<1e-6,a+' != '+b);}
