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

async function touchInput(page) {
    const cdp=await page.context().newCDPSession(page);
    await cdp.send('Emulation.setTouchEmulationEnabled',{enabled:true,maxTouchPoints:2});
    const touch=(type,...touchPoints)=>cdp.send('Input.dispatchTouchEvent',{type,touchPoints});
    const tap=async point=>{await touch('touchStart',point);await touch('touchEnd');};
    return {cdp,touch,tap};
}

test('Room and object editing share a dotted grid, custom spacing and Alt bypass',async()=>{
    const browser=await chromium.launch();
    try{
        const page=await browser.newPage({viewport:{width:1100,height:650}});
        await openEditor(page);
        const grid=page.locator('#a-grid');
        await page.evaluate(()=>{
            const {views,session}=window.fixture;
            session.setTab('room');
            const context=views[0].context,arc=context.arc.bind(context);
            window.dots=0;
            context.arc=(x,y,r,...args)=>{if(r===1)window.dots++;arc(x,y,r,...args);};
        });
        await grid.selectOption(String(.91/4));
        near(await page.evaluate(()=>window.fixture.session.grid),.2275);
        assert.ok(await page.evaluate(()=>window.dots>100));
        await grid.selectOption('custom');
        const custom=page.locator('#a .rt-grid-custom input');
        await custom.fill('17.25');
        await custom.press('Tab');
        near(await page.evaluate(()=>window.fixture.session.grid),.1725);
        await page.evaluate(()=>window.fixture.session.setTab('layout'));
        const drag=async alt=>{
            const {x,y}=await page.evaluate(()=>{
                const {views,session}=window.fixture,v=views[0];
                session.setSelection([]);
                const p=v.projection.project(v.scene.entries.find(e=>e.object.channel==='L').center);
                const rect=v.canvas.getBoundingClientRect();
                return {x:p.x+rect.left,y:p.y+rect.top};
            });
            if(alt)await page.keyboard.down('Alt');
            await page.mouse.move(x,y);await page.mouse.down();
            await page.mouse.move(x+21,y+17,{steps:3});await page.mouse.up();
            if(alt)await page.keyboard.up('Alt');
            return page.evaluate(()=>{
                const {project,layout}=window.fixture.session;
                return project.objects.filter(o=>o.type==='speaker').map(o=>project[layout][o.id]);
            });
        };
        const [left,right]=await drag(false);
        for(const axis of ['x','y'])near(left[axis]/.1725,Math.round(left[axis]/.1725));
        const [free,other]=await drag(true);
        assert.deepEqual(other,right);
        assert.ok(Math.abs(free.x/.1725-Math.round(free.x/.1725))>.001);
        await grid.selectOption('0');
        assert.equal(await page.evaluate(()=>window.fixture.session.grid),0);
    }finally{await browser.close();}
});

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
            view.fit(); // Restore the speaker's screen position after the unselected arrow pan.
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
        const perspectivePane=page.locator('#b'),standard=perspectivePane.getByRole('combobox',{name:'Standard view'});
        assert.equal(await standard.inputValue(),'custom');
        await perspectivePane.getByRole('button',{name:'Reset view'}).click();
        assert.equal(await standard.inputValue(),'iso');
        near(await page.evaluate(()=>window.fixture.views[1].camera.azimuth),-.75);
        await standard.selectOption('seat');
        const fromSeat=await page.evaluate(()=>{
            const view=window.fixture.views[1],entries=view.scene.entries;
            const seat=entries.find(entry=>entry.object.type==='seat').pose;
            const speakers=entries.filter(entry=>entry.object.type==='speaker');
            const target=Object.fromEntries(['x','y','z'].map(axis=>[axis,
                speakers.reduce((sum,e)=>sum+e.center[axis],0)/speakers.length]));
            const projection=view.projection;
            const floor=view.scene.geometry.faces.find(face=>face.normal.z<-.99 &&
                face.vertices.some(p=>projection.project(p).depth<0) &&
                face.vertices.some(p=>projection.inFront(p)));
            const context=view.gl.gl,bufferData=context.bufferData;
            let uploaded;
            context.bufferData=function(target,data,usage){
                uploaded=Array.from(data);
                return bufferData.call(this,target,data,usage);
            };
            try{view.gl.render(projection,[{face:floor,color:'#888888',shell:true}],view.scene);}
            finally{context.bufferData=bufferData;}
            const clipCoordinates=[floor.vertices[0],floor.vertices[1],floor.vertices[2]]
                .flatMap(vertex=>projection.clipCoordinates(vertex));
            const clip=context.getAttribLocation(view.gl.program,'clip');
            const stride=context.getVertexAttrib(clip,context.VERTEX_ATTRIB_ARRAY_STRIDE)/Float32Array.BYTES_PER_ELEMENT;
            const glCoordinates=uploaded.filter((value,index)=>index<3*stride && index%stride<4);
            const floorPixel=material=>{
                view.gl.render(projection,[{face:floor,color:'#888888',shell:true,material}],view.scene);
                const rgba=new Uint8Array(4);
                context.readPixels(Math.floor(context.drawingBufferWidth/2),10,1,1,context.RGBA,context.UNSIGNED_BYTE,rgba);
                return [...rgba];
            };
            const wood=floorPixel('wood'),carpet=floorPixel('carpet');
            view.render();
            return {eye:projection.eye,seat,target,focus:projection.target,clipCoordinates,glCoordinates,wood,carpet};
        });
        for(const axis of ['x','y','z']){
            near(fromSeat.eye[axis],fromSeat.seat[axis]);
            near(fromSeat.focus[axis],fromSeat.target[axis]);
        }
        assert.equal(fromSeat.wood[3],255);
        assert.notDeepEqual(fromSeat.wood,fromSeat.carpet,'Changing the floor finish changes the rendered material');
        assert.equal(fromSeat.glCoordinates.length,12);
        fromSeat.glCoordinates.forEach((coordinate,index)=>near(coordinate,fromSeat.clipCoordinates[index]));
        await standard.selectOption('iso');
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
        assert.deepEqual(await page.evaluate(()=>[...new Set(window.fixture.views[1].handles
            .filter(h=>h.mode==='rotate').map(h=>h.rotation))].sort()),['pitch','roll','yaw']);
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
        const orbit=perspectivePane.getByRole('button',{name:'Orbit'});
        assert.equal(await orbit.getAttribute('aria-pressed'),'false');
        await orbit.click();
        assert.equal(await orbit.getAttribute('aria-pressed'),'true');
        const wall=await page.evaluate(()=>{
            const {session,views}=window.fixture;session.setTab('room');
            const view=views[1],rect=view.canvas.getBoundingClientRect();
            const point=view.scene.geometry.faces.map(face=>view.projection.project(face.center)).find(p=>
                view.roomHit(p) && document.elementFromPoint(rect.left+p.x,rect.top+p.y)===view.canvas);
            if(!point)throw new Error('No visible face to test touch orbit');
            return {x:rect.left+point.x,y:rect.top+point.y,azimuth:view.camera.azimuth};
        });
        await cdp.send('Input.dispatchTouchEvent',{type:'touchStart',touchPoints:[{x:wall.x,y:wall.y}]});
        await cdp.send('Input.dispatchTouchEvent',{type:'touchMove',touchPoints:[{x:wall.x+25,y:wall.y+7}]});
        await cdp.send('Input.dispatchTouchEvent',{type:'touchEnd',touchPoints:[]});
        assert.ok(Math.abs(await page.evaluate(()=>window.fixture.views[1].camera.azimuth)-wall.azimuth)>.1);
        await orbit.click();
        assert.equal(await orbit.getAttribute('aria-pressed'),'false');
        await page.evaluate(()=>window.fixture.session.setTab('layout'));
        const largerTouchHit=await page.evaluate(()=>{
            const {session,views}=window.fixture,view=views[0];
            session.setSelection([session.project.objects.find(object=>object.channel==='L').id]);
            const rotation=view.handles.find(handle=>handle.mode==='rotate');
            return [[20,0],[-20,0],[0,20],[0,-20]].some(([x,y])=>{
                const point={x:rotation.screen.x+x,y:rotation.screen.y+y};
                return view.handleAt(point,true)===rotation && view.handleAt(point,false)!==rotation;
            });
        });
        assert.ok(largerTouchHit);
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
                    pose:entry.pose,toward:v.projection.toward,right:v.projection.right,up:v.projection.up};
            },{type,reverse,id:panelId});
            await page.keyboard.down('Alt');await page.mouse.move(...gesture.from);await page.mouse.down();
            await page.mouse.move(...gesture.to,{steps:4});await page.mouse.up();await page.keyboard.up('Alt');
            const after=await page.evaluate(id=>window.fixture.views[0].scene.entries.find(o=>o.object.id===id).pose,panelId);
            const dot=(a,b)=>a.x*b.x+a.y*b.y+a.z*b.z;
            const a=25*Math.PI/180;
            for(const i of [0,1,2]){
                const original=gesture.pose.axes[i],now=after.axes[i],x=dot(original,gesture.right),y=dot(original,gesture.up);
                assert.ok(Math.abs(dot(now,gesture.toward)-dot(original,gesture.toward))<.001,type);
                assert.ok(Math.abs(dot(now,gesture.right)-(x*Math.cos(a)-y*Math.sin(a)))<.04,type);
                assert.ok(Math.abs(dot(now,gesture.up)-(x*Math.sin(a)+y*Math.cos(a)))<.04,type);
            }
            for(const axis of ['x','y','z'])near(after[axis],gesture.pose[axis]);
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
            const labels=[],ctx=v.context,original=ctx.fillText,dash=ctx.setLineDash;
            let outlines=0;
            ctx.fillText=function(t,...args){labels.push(t);original.call(this,t,...args);};
            ctx.setLineDash=function(pattern){if(pattern.join(',')==='4,3')outlines++;dash.call(this,pattern);};
            try{v.setResults({overlay:'layout',preview:{layout:plan}});}
            finally{ctx.fillText=original;ctx.setLineDash=dash;}
            return {labels,outlines};
        });
        assert.ok(preview.labels.includes('+'),'A Plan-only object has a candidate outline in Current');
        assert.ok(preview.outlines>=4,'The preview outlines the addition, main seat, and both re-aimed speakers');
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
test('Ctrl-wheel zooms only the view under the pointer, independently of keyboard focus and page zoom',async()=>{
    const browser=await chromium.launch({args:['--enable-unsafe-swiftshader']});
    try{
        const page=await browser.newPage({viewport:{width:1100,height:650}});
        await openEditor(page);
        const cdp=await page.context().newCDPSession(page);
        await page.evaluate(()=>{
            // Electron handles Ctrl-wheel on the document even when the browser default was cancelled.
            document.body.style.zoom='1.1';
            document.addEventListener('wheel',e=>{if(e.ctrlKey)document.body.style.zoom='1.2';});
        });
        await page.waitForFunction(()=>window.fixture.views.every(v=>
            Math.abs(v.projection.width-v.canvas.getBoundingClientRect().width)<.01),null,{timeout:2000});
        for(const index of [0,1]){
            const point=await page.evaluate(i=>{
                const {views}=window.fixture;
                views[1-i].canvas.focus();
                const r=views[i].canvas.getBoundingClientRect();
                return {x:Math.round(r.left+125),y:Math.round(r.top+170)};
            },index);
            const state=()=>page.evaluate(({index,x,y})=>{
                const {views}=window.fixture,v=views[index],r=v.canvas.getBoundingClientRect();
                return {pageZoom:document.body.style.zoom,other:views[1-index].camera.zoom,
                    anchor:v.projection.intersect({x:x-r.left,y:y-r.top},v.projection.target)};
            },{index,...point});
            const before=await state();
            for(const deltaY of [-100,100]){
                await cdp.send('Input.dispatchMouseEvent',{type:'mouseWheel',...point,deltaX:0,deltaY,modifiers:2});
                await page.waitForFunction(({index,deltaY})=>{
                    const zoom=window.fixture.views[index].camera.zoom;
                    return deltaY<0?zoom>1:Math.abs(zoom-1)<1e-6;
                },{index,deltaY});
                const after=await state();
                assert.equal(after.pageZoom,before.pageZoom);
                assert.equal(after.other,before.other);
                for(const axis of ['x','y','z'])near(before.anchor[axis],after.anchor[axis]);
            }
        }
    }finally{await browser.close();}
});

test('Right drags pan 2D views without editing, while a right click still opens the menu',async()=>{
    const browser=await chromium.launch({args:['--enable-unsafe-swiftshader']});
    try{
        const page=await browser.newPage({viewport:{width:1100,height:650}});
        await openEditor(page);
        const cdp=await page.context().newCDPSession(page);
        const menu=page.getByRole('menu');
        const camera=()=>page.evaluate(()=>window.fixture.views[0].camera);
        const original=await page.evaluate(()=>{
            const {session}=window.fixture;
            session.setTab('room');session.setRoomSelection(null);
            return session.project;
        });
        for(const type of ['plan','ceiling','front','side','section','3d']){
            const {x,y}=await page.evaluate(type=>{
                const v=window.fixture.views[0];v.setType(type);
                const r=v.canvas.getBoundingClientRect();
                return {x:Math.round(r.left+100),y:Math.round(r.top+140)};
            },type);
            if(type==='3d')await page.keyboard.down('Shift');
            await page.mouse.move(x,y);await page.mouse.down({button:'right'});
            if(type==='plan'){
                // Also exercise platforms that dispatch contextmenu before the drag.
                await page.evaluate(({x,y})=>window.fixture.views[0].canvas.dispatchEvent(
                    new MouseEvent('contextmenu',{button:2,clientX:x,clientY:y,cancelable:true})),{x,y});
            }
            await page.mouse.move(x+10,y-5);
            await page.evaluate(()=>{
                const canvas=window.fixture.views[0].canvas;
                window.panCursors=[];
                window.cursorObserver=new MutationObserver(records=>{
                    for(const record of records)window.panCursors.push(record.oldValue);
                });
                window.cursorObserver.observe(canvas,{attributeFilter:['style'],attributeOldValue:true});
            });
            await page.mouse.move(x+32,y-17,{steps:3});
            const cursors=await page.evaluate(()=>{
                window.cursorObserver.disconnect();
                return [...window.panCursors,window.fixture.views[0].canvas.style.cssText];
            });
            assert.ok(cursors.every(style=>style.includes('cursor: grabbing')),cursors.join(', '));
            await page.mouse.up({button:'right'});
            if(type==='3d')await page.keyboard.up('Shift');
            const pan=await camera();
            assert.deepEqual([pan.panX,pan.panY],[32,-17],type);
            assert.equal(await menu.count(),0);
            const anchor=()=>page.evaluate(({x,y})=>{
                const v=window.fixture.views[0],r=v.canvas.getBoundingClientRect();
                return v.projection.intersect({x:x-r.left,y:y-r.top},v.projection.target);
            },{x,y});
            const before=await anchor();
            await cdp.send('Input.dispatchMouseEvent',{type:'mouseWheel',x,y,deltaX:0,deltaY:-100,modifiers:2});
            await page.waitForFunction(()=>window.fixture.views[0].camera.zoom>1);
            const after=await anchor();
            for(const axis of ['x','y','z'])near(before[axis],after[axis]);
            await page.keyboard.press('0');
            await page.keyboard.press('ArrowRight');
            assert.equal((await camera()).panX,20);
            if(type!=='3d'){
                await cdp.send('Input.dispatchMouseEvent',{type:'mouseWheel',x,y,deltaX:0,deltaY:60,modifiers:8});
                await page.waitForFunction(()=>window.fixture.views[0].camera.panX===-40);
                assert.equal((await camera()).panY,0);
            }
        }
        assert.deepEqual(await page.evaluate(()=>{
            const {session}=window.fixture;return [session.project,session.roomSelection,session.canUndo];
        }),[original,null,false]);
        await page.mouse.click(120,150,{button:'right'});
        await menu.waitFor();
    }finally{await browser.close();}
});

test('3D wall openings show glass, wood or a clear passage and remain selectable',async()=>{
    const browser=await chromium.launch({args:['--enable-unsafe-swiftshader']});
    try{
        const page=await browser.newPage({viewport:{width:1100,height:650}});
        await openEditor(page);
        const pixels=await page.evaluate(()=>{
            const {session,views:[,view]}=window.fixture;
            session.project.objects=[];
            session.setTab('room');
            Object.assign(view.camera,{azimuth:0,elevation:.2});
            const gl=view.gl.gl,rgba=new Uint8Array(4);
            const opening={id:'test',faceId:'room/wall2',u:2,v:1.2,width:.9,height:1.6};
            return ['window','door','open'].map(type=>{
                session.project.room.openings=[{...opening,type}];
                view.render();
                const p=view.projection.project(view.scene.openings[0].center);
                gl.readPixels(Math.floor(p.x*gl.drawingBufferWidth/view.projection.width),
                    Math.floor((1-p.y/view.projection.height)*gl.drawingBufferHeight),1,1,gl.RGBA,gl.UNSIGNED_BYTE,rgba);
                return {pixel:[...rgba],hit:view.roomHit(p)?.id};
            });
        });
        const [glass,door,passage]=pixels.map(p=>p.pixel);
        assert.ok(glass[2]>glass[0] && glass[3]===255);
        assert.ok(door[0]>door[2] && door[3]===255);
        assert.equal(passage[3],0);
        assert.ok(pixels.every(p=>p.hit==='test'));
    }finally{await browser.close();}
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
            const center=floor.scene.entries.find(e=>e.object.id===sofa.id).center;
            return {top:session.project.room.solids[0].tops[0],model:session.project,
                wall:point(floor,{x:4,y:2.1,z:0}),sofa:point(floor,center),screen:floor.projection.project(center),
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
        assert.ok(await page.locator('#a .rt-room-hover').isVisible());
        await drag(initial.sofa,24,-14);
        const moved=await page.evaluate(()=>{
            const {session,views:[view]}=window.fixture;
            const room=session.project.room.solids[0];
            return {room,selection:session.roomSelection,pixels:view.projection.pixels,
                sofa:view.projection.project(view.scene.entries.find(e=>e.object.subtype==='sofa').center)};
        });
        const before=initial.model.room.solids[0];
        assert.deepEqual(moved.selection,{kind:'solid',solidId:'room',id:'room'});
        assert.deepEqual(moved.room,{...before,position:moved.room.position});
        near((moved.room.position.x-before.position.x)*moved.pixels,24);
        near((moved.room.position.y-before.position.y)*moved.pixels,14);
        near(moved.room.position.z,before.position.z);
        near(moved.sofa.x,initial.screen.x);
        near(moved.sofa.y,initial.screen.y);
        await page.keyboard.press('Control+z');
        assert.deepEqual(await page.evaluate(()=>window.fixture.session.project),initial.model);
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
test('Mouse and touch keep the selected overlapping object and allow explicit selection changes',async()=>{
    const browser=await chromium.launch({args:['--enable-unsafe-swiftshader']});
    try{
        const page=await browser.newPage({viewport:{width:1100,height:650}});
        await openEditor(page);
        const {touch,tap}=await touchInput(page);
        const fixture=await page.evaluate(()=>{
            const {session,views:[view],addObject}=window.fixture;
            let upper,lower;
            session.edit(p=>{
                [upper]=addObject(p,'current','furniture','cabinet');
                [lower]=addObject(p,'current','furniture','cabinet');
                for(const [id,height] of [[upper,.9],[lower,.6]]) {
                    Object.assign(p.objects.find(o=>o.id===id),{width:.65,depth:.65,height});
                    Object.assign(p.current[id],{x:2,y:2.4,z:0,yaw:0});
                }
            });
            session.setSelection([lower]);
            const rect=view.canvas.getBoundingClientRect();
            const absolute=p=>({x:rect.left+p.x,y:rect.top+p.y});
            const middle=view.projection.project(view.scene.entries.find(e=>e.object.id===lower).center);
            const speaker=view.scene.entries.find(e=>e.object.channel==='L');
            const corners=speaker.corners.map(view.projection.project);
            const xs=corners.map(p=>p.x),ys=corners.map(p=>p.y);
            return {upper,lower,speaker:speaker.object.id,center:absolute(middle),
                overlap:view.objectHits(middle),handle:Boolean(view.handleAt(middle,true)),
                blank:absolute({x:20,y:20}),speakerCenter:absolute(view.projection.project(speaker.center)),
                marqueeStart:absolute({x:Math.min(...xs)-12,y:Math.min(...ys)-12}),
                marqueeEnd:absolute({x:Math.max(...xs)+12,y:Math.max(...ys)+12})};
        });
        const {upper,lower,speaker,center,blank,speakerCenter,marqueeStart,marqueeEnd}=fixture;
        assert.deepEqual(fixture.overlap,[upper,lower]);
        assert.equal(fixture.handle,false);
        const selected=()=>page.evaluate(()=>window.fixture.session.selection);
        const positions=()=>page.evaluate(ids=>ids.map(id=>window.fixture.session.project.current[id].x),[upper,lower,speaker]);
        const menu=page.getByRole('menu');
        const before=await positions();
        await page.mouse.move(center.x,center.y);
        await page.mouse.down();
        await page.mouse.move(center.x+35,center.y,{steps:4});
        await page.mouse.up();
        const mouseMoved=await positions();
        assert.deepEqual(await selected(),[lower]);
        assert.equal(mouseMoved[0],before[0]);
        assert.ok(mouseMoved[1]>before[1]+.1);
        await page.keyboard.press('Control+z');
        assert.deepEqual(await positions(),before);
        await page.evaluate(id=>window.fixture.session.setSelection([id]),lower);
        await page.mouse.click(center.x,center.y,{button:'right'});
        await menu.waitFor();
        assert.deepEqual(await selected(),[lower]);
        await page.keyboard.press('Escape');
        const cycleKey=process.platform==='darwin'?'Meta':'Control';
        await page.keyboard.down(cycleKey);
        await page.mouse.click(center.x,center.y);
        assert.deepEqual(await selected(),[upper]);
        await page.mouse.click(center.x,center.y);
        await page.keyboard.up(cycleKey);
        assert.deepEqual(await selected(),[lower]);

        await touch('touchStart',center);
        await touch('touchMove',{...center,x:center.x+6});
        await menu.waitFor();
        assert.deepEqual(await selected(),[lower]);
        const sameMenu=await page.evaluate(point=>{
            const view=window.fixture.views[0],opened=view.menu;
            const event=new MouseEvent('contextmenu',{bubbles:true,cancelable:true,clientX:point.x,clientY:point.y});
            view.canvas.dispatchEvent(event);
            return event.defaultPrevented&&opened===view.menu;
        },center);
        assert.equal(sameMenu,true);
        assert.equal(await menu.count(),1);
        await touch('touchMove',{...center,x:center.x+42});await touch('touchEnd');
        assert.deepEqual(await positions(),before,'moving after the menu opens leaves the object in place');

        await touch('touchStart',center);await touch('touchMove',{...center,x:center.x+35});
        await new Promise(resolve=>setTimeout(resolve,550));
        assert.equal(await menu.count(),0);
        await touch('touchEnd');
        const moved=await positions();
        assert.equal(moved[0],before[0]);assert.ok(moved[1]>before[1]+.1);
        assert.deepEqual(await selected(),[lower]);

        await touch('touchStart',blank);
        assert.deepEqual(await selected(),[lower]);
        await touch('touchMove',{x:blank.x+30,y:blank.y+20});await touch('touchEnd');
        assert.deepEqual(await page.evaluate(()=>{
            const {panX,panY}=window.fixture.views[0].camera;return [panX,panY];
        }),[30,20]);
        assert.deepEqual(await selected(),[lower]);
        await tap(blank);
        assert.deepEqual(await selected(),[]);

        await page.evaluate(id=>{
            const {session,views:[view]}=window.fixture;
            view.fit();session.setSelection([id]);session.multiSelect=true;
        },lower);
        await touch('touchStart',speakerCenter);
        assert.deepEqual(await selected(),[lower]);
        await touch('touchEnd');assert.deepEqual(await selected(),[lower,speaker]);
        await touch('touchStart',speakerCenter);
        assert.deepEqual(await selected(),[lower,speaker]);
        await touch('touchEnd');assert.deepEqual(await selected(),[lower]);
        await touch('touchStart',marqueeStart);await touch('touchMove',marqueeEnd);await touch('touchEnd');
        assert.deepEqual(await selected(),[lower,speaker]);
        await touch('touchStart',speakerCenter);
        await touch('touchMove',{...speakerCenter,x:speakerCenter.x+32});await touch('touchEnd');
        const group=await positions();
        assert.equal(group[0],moved[0]);
        assert.ok(group[2]>moved[2]+.1);near(group[1]-moved[1],group[2]-moved[2]);
        assert.deepEqual(await selected(),[lower,speaker]);

        const mouse=await page.evaluate(id=>{
            const {session,views:[view]}=window.fixture;
            session.multiSelect=false;session.setSelection([]);
            const entry=view.scene.entries.find(e=>e.object.id===id),p=view.projection.project(entry.center);
            const {left,top}=view.canvas.getBoundingClientRect();
            return {x:left+p.x,y:top+p.y,project:JSON.stringify(session.project),history:session.history.index};
        },lower);
        await page.mouse.move(mouse.x,mouse.y);await page.mouse.down();
        await page.mouse.move(mouse.x+25,mouse.y,{steps:4});
        assert.notEqual(await page.evaluate(()=>JSON.stringify(window.fixture.session.project)),mouse.project);
        await page.evaluate(({x,y})=>window.fixture.views[0].canvas.dispatchEvent(new MouseEvent('contextmenu',{
            clientX:x,clientY:y,bubbles:true,cancelable:true
        })),mouse);
        await menu.waitFor();
        await page.mouse.up();
        assert.deepEqual(await page.evaluate(()=>{
            const {session,views:[view]}=window.fixture;
            return [JSON.stringify(session.project),session.history.index,view.drag];
        }),[mouse.project,mouse.history,null]);
    }finally{await browser.close();}
});

test('Touch contacts spanning the split views cancel the pending or active edit',async()=>{
    const browser=await chromium.launch({args:['--enable-unsafe-swiftshader']});
    try{
        const page=await browser.newPage({viewport:{width:1100,height:650}});
        await openEditor(page);
        const {touch,tap}=await touchInput(page);
        const [primary,secondary]=await page.evaluate(()=>{
            const {session,views}=window.fixture;
            views[1].setType('plan');session.setSelection([]);
            return views.map((view,i)=>{
                const entry=view.scene.entries.find(e=>i===0?e.object.channel==='L':e.object.subtype==='sofa');
                const p=view.projection.project(entry.center),r=view.canvas.getBoundingClientRect();
                return {x:p.x+r.left,y:p.y+r.top,id:i+1};
            });
        });
        const state=()=>page.evaluate(()=>{
            const {session,views}=window.fixture;
            return [JSON.stringify(session.project),session.history.index,session.selection,views.map(view=>view.drag?.mode||null)];
        });
        const before=await state();
        for(const activeEdit of [false,true]){
            const first=activeEdit?{...primary,x:primary.x+32}:primary;
            await touch('touchStart',primary);
            if(activeEdit){
                await touch('touchMove',first);
                assert.notEqual((await state())[0],before[0]);
            }
            await touch('touchStart',first,secondary);
            assert.deepEqual(await state(),before);
            await new Promise(resolve=>setTimeout(resolve,550));
            assert.equal(await page.getByRole('menu').count(),0);
            await touch('touchEnd',first);
            await touch('touchMove',{...secondary,x:secondary.x+35});
            await touch('touchEnd');
            assert.deepEqual(await state(),before);
        }
        await tap(primary);
        assert.equal((await state())[2].length,1,'a new single contact edits normally after the gesture ends');
    }finally{await browser.close();}
});

test('Touch picks nearby room walls and keeps their label, while pen and mouse use the original radius',async()=>{
    const browser=await chromium.launch({args:['--enable-unsafe-swiftshader']});
    try{
        const page=await browser.newPage({viewport:{width:1100,height:650}});
        await openEditor(page);
        const {cdp,touch,tap}=await touchInput(page);
        const wall=await page.evaluate(()=>{
            const {session,views:[view]}=window.fixture;
            session.setTab('room');session.setRoomSelection(null);
            const p=view.projection.project({x:4,y:2.1,z:0}),r=view.canvas.getBoundingClientRect();
            return {line:{x:r.left+p.x,y:r.top+p.y},near:{x:r.left+p.x+15,y:r.top+p.y}};
        });
        const roomPart=()=>page.evaluate(()=>window.fixture.session.roomSelection);
        const label=page.locator('#a .rt-room-hover');
        await page.mouse.click(wall.near.x,wall.near.y);
        assert.equal(await roomPart(),null);
        await tap(wall.near);
        assert.deepEqual(await roomPart(),{kind:'wall',solidId:'room',id:'wall1'});
        await label.waitFor();assert.equal(await label.innerText(),'Right wall');
        await page.evaluate(()=>window.fixture.views[0].canvas.dispatchEvent(new Event('pointerleave')));
        assert.equal(await label.isVisible(),true);
        const doubleClick=await page.evaluate(point=>{
            const {session,views:[view]}=window.fixture;
            const count=session.project.room.solids[0].vertices.length;
            const event=new MouseEvent('dblclick',{bubbles:true,cancelable:true,clientX:point.x,clientY:point.y});
            view.canvas.dispatchEvent(event);
            return [event.defaultPrevented,count,session.project.room.solids[0].vertices.length];
        },wall.line);
        assert.equal(doubleClick[0],true);assert.equal(doubleClick[1],doubleClick[2]);

        const pen=(type,point,buttons)=>cdp.send('Input.dispatchMouseEvent',{
            type,pointerType:'pen',button:'left',buttons,clickCount:1,...point
        });
        await pen('mousePressed',wall.near,1);
        assert.equal(await page.evaluate(()=>window.fixture.views[0].lastPointerDown),'pen');
        await new Promise(resolve=>setTimeout(resolve,550));
        assert.equal(await page.getByRole('menu').count(),0);
        await pen('mouseReleased',wall.near,0);
        assert.equal(await roomPart(),null);assert.equal(await label.isHidden(),true);
        await pen('mousePressed',wall.line,1);await pen('mouseReleased',wall.line,0);
        assert.equal((await roomPart()).id,'wall1');
        await page.mouse.click(wall.line.x,wall.line.y,{button:'right'});
        await page.getByRole('menuitem',{name:labels['view.insertVertex']}).waitFor();
        await page.keyboard.press('Escape');

        await touch('touchStart',wall.line);await touch('touchCancel');
        await new Promise(resolve=>setTimeout(resolve,550));
        assert.equal(await page.getByRole('menu').count(),0);
    }finally{await browser.close();}
});
function near(a,b){assert.ok(Math.abs(a-b)<1e-6,a+' != '+b);}
