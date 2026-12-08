import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import { chromium } from 'playwright';
import { THEME_MIRROR_KEY, THEME_PRESETS } from '../../js/theme-registry.mjs';

const entry = new URL('../../features/room-tuning/room-tuning.html', import.meta.url).href;
const click = (page, name) => page.getByRole('button', { name, exact: true }).click();
async function fillNumber(container, name, value) {
    const input = container.getByRole('spinbutton', { name, exact: true });
    await input.fill(String(value));
    await input.press('Enter');
}
async function createRoom(page) {
    await page.goto(entry);
    const popup = page.getByRole('dialog');
    await fillNumber(popup, 'Width (cm)', 400);
    await fillNumber(popup, 'Depth (cm)', 500);
    await click(popup, 'Next');
    await click(popup, 'Next');
    await click(popup, 'Create room');
    await page.waitForFunction(() => document.querySelector('#metrics').textContent.includes('dB'));
}
async function exportedProject(page) {
    const pending=page.waitForEvent('download');
    await page.locator('#projects').selectOption('export');
    return JSON.parse(await readFile(await (await pending).path(),'utf8'));
}
async function importProject(page,project) {
    await page.locator('#import-file').setInputFiles({name:'room.json',mimeType:'application/json',buffer:Buffer.from(JSON.stringify(project))});
    await page.waitForFunction(name=>document.querySelector('#projects').selectedOptions[0].text===name,project.name);
}

test('native dropdown rows follow the shared theme in the app and the room wizard', async () => {
    const browser = await chromium.launch({ args: ['--allow-file-access-from-files'] });
    try {
        const page = await browser.newPage();
        await page.goto(new URL('../../effetune.html', import.meta.url).href);
        await page.waitForFunction(() => window.app?.initialized);
        await page.evaluate(() => {
            const select = document.createElement('select');
            select.id = 'plain-select';
            const group = document.createElement('optgroup');
            group.label = 'Group';
            group.append(new Option('First'), new Option('Second'));
            select.append(group);
            document.body.append(select);
        });
        async function checkRows(select, elements, theme) {
            for (const selector of elements) {
                const row = select.locator(selector).first();
                const colors = await row.evaluate(node => {
                    const sample = document.createElement('span');
                    sample.style.color = node.tagName === 'OPTGROUP' ? 'var(--et-text-secondary)' : 'var(--et-text-primary)';
                    sample.style.backgroundColor = 'var(--et-surface-14)';
                    document.body.append(sample);
                    const pair = element => {
                        const style = getComputedStyle(element);
                        return [style.color, style.backgroundColor];
                    };
                    const result = { actual: pair(node), expected: pair(sample) };
                    sample.remove();
                    return result;
                });
                assert.deepEqual(colors.actual, colors.expected, theme + ' ' + selector);
                assert.notEqual(colors.actual[1], 'rgba(0, 0, 0, 0)', theme + ' requires an opaque popup surface');
            }
        }
        const plain = page.locator('#plain-select');
        for (const { id } of THEME_PRESETS) {
            await page.evaluate(theme => window.uiManager.setThemePreference(theme), id);
            await checkRows(plain, ['option:not(:checked)', 'optgroup'], id);
        }
        // Feature pages read the saved theme before their stylesheets load.
        await page.addInitScript(key => localStorage.setItem(key, 'paper'), THEME_MIRROR_KEY);
        await page.goto(entry);
        const wizard = page.getByRole('dialog').locator('select').first();
        await wizard.waitFor();
        assert.equal(await page.locator('html').getAttribute('data-theme'), 'paper');
        for (const { id } of THEME_PRESETS) {
            await page.evaluate(theme => { document.documentElement.dataset.theme = theme; }, id);
            await checkRows(wizard, ['option:not(:checked)'], id);
        }
    } finally {
        await browser.close();
    }
});

test('Room Tuning creates a room model, compares layouts and exports the completed plan', { timeout: 180000 }, async () => {
    const browser = await chromium.launch({ args: ['--allow-file-access-from-files','--enable-unsafe-swiftshader'] });
    try {
        const page = await browser.newPage({ viewport: { width: 1460, height: 860 } });
        const errors = [];
        page.on('pageerror', error => errors.push(error.message));
        await createRoom(page);
        const tabs = page.locator('#tabs'), inspector = page.locator('#inspector');
        assert.equal(await tabs.locator('.active').innerText(), 'Layout');
        await click(tabs, 'Plan');
        await inspector.getByText('There are no steps to carry out.').waitFor();
        const verify = inspector.getByRole('button', { name: 'Verify with a measurement' });
        assert.equal(await verify.isDisabled(), true);
        assert.match(await verify.getAttribute('title'), /Acoustic Measurement/);
        await click(inspector, 'Try a layout in Plan');
        for (const type of ['subwoofer:subwoofer','panel:panel','furniture:table']) {
            await inspector.getByLabel('Add', {exact:true}).selectOption(type);
            await click(inspector, 'Add');
            if(type==='furniture:table')await fillNumber(inspector,'X (cm)',320);
        }
        // Open a persisted diverged Plan after the initial predictions have already finished.
        await page.reload();
        await page.waitForFunction(()=>document.querySelector('#status').textContent.startsWith('Ready'));
        assert.equal(await tabs.locator('.active').innerText(), 'Layout');
        await click(tabs, 'Plan');
        await inspector.getByRole('button', {name:'Done',exact:true}).first().waitFor({ timeout: 45000 });
        assert.ok(await inspector.locator('article').count() >= 3);
        await inspector.getByRole('button',{name:'Done',exact:true}).first().click();
        await inspector.getByRole('button',{name:'Enter actual position',exact:true}).first().click();
        const actualInput=page.getByRole('dialog').getByRole('spinbutton').first();
        await actualInput.fill((Number(await actualInput.inputValue())+.001).toFixed(3));
        assert.ok(await actualInput.evaluate(input=>input.checkValidity()));
        await click(page.getByRole('dialog'), 'Save');
        await inspector.getByRole('button',{name:'Skip',exact:true}).first().click();
        await inspector.getByText('There are no steps to carry out.').waitFor();
        await page.locator('#undo').click();
        await inspector.getByRole('button',{name:'Complete all steps'}).click();
        await page.locator('#recommend').click();
        await page.waitForFunction(() => document.querySelector('#inspector article') || document.querySelector('#status').textContent.includes('No better'));
        await click(tabs,'Optimize');
        await click(inspector,'Search');
        const apply = inspector.getByRole('button',{name:'Apply to Plan'}).first();
        await apply.waitFor({ timeout: 60000 });
        await apply.hover();
        await page.locator('#graph-host .graph-readout-legend').getByText('Preview',{exact:true}).waitFor();
        await apply.click();
        assert.equal(await page.locator('#layout').inputValue(),'plan');
        const downloadEvent = page.waitForEvent('download');
        await page.locator('#projects').selectOption('export');
        const download = await downloadEvent;
        const data = JSON.parse(await readFile(await download.path(),'utf8'));
        assert.equal(data.format,'effetune-room-tuning-1');
        assert.ok(data.room.solids.length && data.objects.length >= 4);
        assert.deepEqual(errors,[]);
    } finally { await browser.close(); }
});

test('Room Tuning presents a single mobile view and graphs with the same project controls', { timeout: 45000 }, async () => {
    const browser = await chromium.launch({args:['--allow-file-access-from-files','--disable-webgl']});
    try {
        const page=await browser.newPage({viewport:{width:390,height:844},isMobile:true,hasTouch:true});
        await createRoom(page);
        assert.equal(await page.locator('#secondary-frame').isVisible(),false);
        await page.locator('#primary-kind').selectOption('3d');
        await page.locator('#primary-view').getByText('3D is unavailable here. Choose a 2D view to edit the room.').waitFor();
        await page.locator('#primary-kind').selectOption('section');
        assert.equal(await page.locator('#metrics').isVisible(),false);
        const primary=page.locator('#primary-kind'),secondary=page.locator('#secondary-kind');
        assert.ok(await primary.locator('option[value="ceiling"]').isDisabled());
        await click(page.locator('#tabs'),'Room');
        await primary.selectOption({label:'Ceiling plan'});
        assert.ok(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth));
        await click(page.locator('#tabs'),'Graphs');
        assert.equal(await primary.inputValue(),'plan');
        assert.equal(await page.locator('#metrics .metric').first().isVisible(),true);
        assert.match(await page.locator('#metrics').innerText(),/Reverberation time[\s\S]*?\d+\.\d+–\d+\.\d+ s/);
        await click(page.locator('#graph-tabs'),'Bass decay');
        assert.equal(await page.locator('#graph-host canvas').isVisible(),true);
        assert.ok(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth));
        await page.setViewportSize({width:1400,height:800});
        await page.locator('#secondary-frame').waitFor({state:'visible'});
        assert.equal(await secondary.inputValue(),'front');
        await click(page.locator('#tabs'),'Room');
        await secondary.selectOption('ceiling');
        await page.locator('#swap').click();
        assert.deepEqual([await primary.inputValue(),await secondary.inputValue()],['ceiling','plan']);
        await secondary.selectOption('ceiling');
        await click(page.locator('#tabs'),'Layout');
        assert.deepEqual([await primary.inputValue(),await secondary.inputValue()],['plan','plan']);
        assert.ok(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth));
    } finally {await browser.close();}
});

test('Room wizard and speaker inspector align related fields at desktop and mobile widths', async () => {
    const browser = await chromium.launch({ args: ['--allow-file-access-from-files'] });
    try {
        for (const [width, height] of [[1680, 26], [390, 40]]) {
            const page = await browser.newPage({ viewport: { width, height: 820 }, hasTouch: width === 390 });
            await page.goto(entry);
            const wizard = page.getByRole('dialog');
            await wizard.waitFor();
            async function checkSelects(panel, labels) {
                const boxes = await Promise.all(labels.map(name => panel.getByLabel(name, { exact: true }).boundingBox()));
                const [first, second] = boxes;
                assert.equal(first.height, height);
                assert.deepEqual([first.x, first.width, first.height], [second.x, second.width, second.height], labels.join(' / '));
                if (width === 1680) assert.equal(first.width, 200);
                const bounds = await panel.boundingBox();
                assert.ok(first.x >= bounds.x && first.x + first.width <= bounds.x + bounds.width);
            }
            await checkSelects(wizard, ['Room type', 'Ceiling shape']);
            assert.equal((await wizard.getByRole('spinbutton').first().boundingBox()).height, height);
            const cancel = wizard.getByRole('button', { name: 'Cancel', exact: true });
            assert.equal((await cancel.boundingBox()).height, height);
            await cancel.click();
            await click(page.locator('#tabs'), 'Layout');
            const inspector = page.locator('#inspector');
            await inspector.getByRole('button', { name: '1. Speaker · Left', exact: true }).click();
            await checkSelects(inspector, ['Speaker direction', 'Movement']);
            assert.equal((await inspector.getByLabel('X (cm)', { exact: true }).boundingBox()).height, height);
            assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
            await page.close();
        }
    } finally {
        await browser.close();
    }
});

test('Room Tuning updates results while a key is held and reports invalid geometry without losing the edit history', async () => {
    const browser=await chromium.launch({args:['--allow-file-access-from-files']});
    try{
        const page=await browser.newPage({viewport:{width:1360,height:800}});
        await createRoom(page);
        const inspector=page.locator('#inspector');
        await click(page.locator('#tabs'),'Room');
        await page.locator('#primary-kind').selectOption('ceiling');
        await inspector.locator('.object-list button').first().click();
        const parts=inspector.locator('select').filter({has:page.locator('option[value="top:roof0"]')});
        const name=await parts.locator('option[value="top:roof0"]').innerText();
        assert.match(name,/Ceiling.*0°/);
        await parts.selectOption('top:roof0');
        await inspector.getByRole('heading',{name:'Inspector · '+name,exact:true}).waitFor();
        const x2=inspector.getByRole('spinbutton',{name:/X2|X₂|End X/i});
        const original=await x2.inputValue();
        const frame=await page.locator('#primary-view .rt-overlay').boundingBox();
        const x=frame.x+frame.width/2,y=frame.y+frame.height/2;
        await page.mouse.move(x,y);await page.mouse.down();await page.mouse.move(x+24,y+16,{steps:4});await page.mouse.up();
        assert.equal(await x2.inputValue(),original,'dragging the flat ceiling interior leaves its baseline in place');
        assert.ok(await page.locator('#undo').isDisabled());
        await x2.fill('0');await x2.press('Enter');
        await page.waitForFunction(()=>document.querySelector('#status').textContent.includes('crossed walls'));
        assert.equal(await x2.inputValue(),original);
        await click(page.locator('#tabs'),'Layout');
        await inspector.locator('.object-list button').first().click();
        const painted=await page.evaluate(async()=>{
            let count=0;
            const observer=new MutationObserver(()=>count++);
            observer.observe(document.querySelector('#metrics'),{childList:true});
            const canvas=document.querySelector('#primary-view .rt-overlay');
            for(let i=0;i<100;i++){
                canvas.dispatchEvent(new KeyboardEvent('keydown',{key:i%2?'ArrowLeft':'ArrowRight',bubbles:true}));
                await new Promise(r=>setTimeout(r,8));
            }
            observer.disconnect();
            canvas.dispatchEvent(new KeyboardEvent('keyup',{key:'ArrowRight',bubbles:true}));
            return count;
        });
        assert.ok(painted>=2,'the results should repaint during continuous motion');
        const tabs=page.locator('#tabs');
        await click(tabs,'Optimize');
        const symmetry=inspector.getByRole('checkbox').first();await symmetry.uncheck();
        await click(tabs,'Layout');
        await inspector.locator('.object-list button').nth(0).click();
        await inspector.locator('.object-list button').nth(1).click({modifiers:['Shift']});
        assert.equal(await page.locator('#overlay').inputValue(),'layout');
        await inspector.locator('.object-list button').nth(0).click();
        await fillNumber(inspector,'X (cm)',-80);
        await page.locator('#metrics').getByText('Move the speaker or subwoofer into the listening space.').waitFor();
        await page.locator('#undo').click();
        await page.waitForFunction(()=>document.querySelector('#metrics').textContent.includes('dB'));
        const data=await page.evaluate(async()=>{
            const {graphData}=await import('./graphs.js');
            const prediction={frequencies:[40,100],responses:[
                {source:'L',seatId:'one',levels:[2,-6],low:[0,-9],high:[5,-4]},
                {source:'L',seatId:'two',levels:[-3,8],low:[-7,2],high:[-1,10]}],
                reflections:[{source:'L',faceId:'room/wall2',delayMs:7.2,levelDb:-9}]};
            const ds=[{name:'Current',prediction}], opts={source:'L',faceName:()=> 'Back wall'};
            return [graphData('seatGraph',ds,opts).lines.find(l=>l.spread),graphData('reflectionGraph',ds,opts).lines[0].faces];
        });
        assert.deepEqual(data[0].low,[-3,-6]);assert.deepEqual(data[0].high,[2,8]);
        assert.deepEqual(data[1],['Back wall']);
    }finally{await browser.close();}
});

test('Room Tuning pairs a saved response with its seat and removes the overlay when the speaker moves', async () => {
    const browser = await chromium.launch({args:['--allow-file-access-from-files']});
    try {
        const page = await browser.newPage({viewport:{width:1400,height:800}});
        await createRoom(page);
        await page.evaluate(async () => {
            const db = await new Promise((resolve,reject) => {
                const open = indexedDB.open('frequencyResponseDB', 1);
                open.onupgradeneeded = () => {
                    open.result.createObjectStore('measurements',{keyPath:'id'});
                    const ir = open.result.createObjectStore('impulseResponses',{keyPath:['measurementId','pointId']});
                    ir.createIndex('measurementId','measurementId');
                };
                open.onsuccess = () => resolve(open.result);
                open.onerror = () => reject(open.error);
            });
            await new Promise((resolve,reject) => {
                const tx=db.transaction(['measurements','impulseResponses'],'readwrite');
                const response=[[25,-12],[50,-4],[100,-3],[200,1],[400,3],[800,4]];
                tx.objectStore('measurements').put({id:'saved',name:'Left at sofa',averageFrequencyResponse:response,
                    points:[{pointId:1,frequencyResponse:response}],outputChannel:'left'});
                tx.objectStore('measurements').put({id:'with-ir',name:'With impulse',averageFrequencyResponse:response,
                    points:[{pointId:1,frequencyResponse:response}],outputChannel:'left'});
                let seed=42;
                const impulse=Float32Array.from({length:48000},(_,i)=>{
                    seed=(Math.imul(seed,1664525)+1013904223)>>>0;
                    return (seed/2**31-1)*Math.exp(-i/2600);
                });
                tx.objectStore('impulseResponses').put({measurementId:'with-ir',pointId:1,sampleRate:48000,data:impulse});
                tx.oncomplete=resolve;tx.onerror=()=>reject(tx.error);
            });
            db.close();
        });
        await page.reload();
        const inspector=page.locator('#inspector');
        await click(page.locator('#tabs'),'Room');
        await click(inspector,'Verify with a measurement');
        const popup=page.getByRole('dialog');
        await popup.getByLabel('Measurement',{exact:true}).selectOption('saved');
        await popup.getByLabel('Source',{exact:true}).selectOption('L');
        assert.equal(await popup.getByRole('button',{name:'Calibrate materials'}).isDisabled(),true);
        await click(popup,'Assign measurement');
        const legend=page.locator('#graph-host .graph-readout-legend');
        await page.waitForFunction(()=>!document.querySelector('#dialog').open || document.querySelector('#status').textContent.includes('could not'));
        assert.equal(await popup.isVisible(),false,await page.locator('#status').innerText());
        await page.waitForFunction(()=>document.querySelector('#status').textContent.startsWith('Ready'));
        assert.match(await legend.innerText(),/Measured.*Left at sofa/,await page.locator('#results').innerText());
        await legend.getByText(/Measured.*Left at sofa/).waitFor();
        await click(page.locator('#tabs'),'Layout');
        await inspector.locator('.object-list button').first().click();
        await fillNumber(inspector,'X (cm)',65);
        await legend.getByText(/Measured.*Left at sofa/).waitFor({state:'hidden'});
        await page.locator('#undo').click();
        await legend.getByText(/Measured.*Left at sofa/).waitFor();
        await fillNumber(inspector,'Height (cm)',67.5);
        await legend.getByText(/Measured.*Left at sofa/).waitFor({state:'hidden'});
        await page.locator('#undo').click();
        await legend.getByText(/Measured.*Left at sofa/).waitFor();
        await click(page.locator('#tabs'),'Room');
        await click(inspector,'Verify with a measurement');
        await popup.getByLabel('Measurement',{exact:true}).selectOption('with-ir');
        await click(popup,'Calibrate materials');
        await inspector.getByText('Calibrated',{exact:true}).waitFor();
        await click(inspector,'Verify with a measurement');
        await click(popup,'Clear calibration');
        assert.equal(await inspector.getByText('Calibrated',{exact:true}).count(),0);
    } finally {await browser.close();}
});

test('Treatment cards refresh after a Plan edit and apply the displayed cumulative result', async () => {
    const browser=await chromium.launch({args:['--allow-file-access-from-files']});
    try{
        const page=await browser.newPage();
        await createRoom(page);
        await page.evaluate(async()=>{
            const {RoomEngine}=await import('./engine.js'),{addObject}=await import('./model.js');
            const recommendations=project=>{
                project=structuredClone(project);
                const treatments=['panel','rug'].map(type=>{
                    const [id]=addObject(project,'plan',type);
                    return {object:project.objects.find(o=>o.id===id),placement:project.plan[id],score:70,physical:{}};
                });
                return {treatments,returns:[60,65,70]};
            };
            RoomEngine.prototype.optimize=async project=>{
                const placements=Object.fromEntries(project.objects.filter(o=>o.type==='speaker').map(o=>[o.id,
                    {...project.plan[o.id],x:project.plan[o.id].x+(o.channel==='L'?-.10:.10)}]));
                return {candidates:[{placements,physical:{},robust:true,score:60}],relaxations:[],...recommendations(project)};
            };
            RoomEngine.prototype.treatments=async project=>{window.treatmentRefreshes++;return recommendations(project);};
            window.treatmentRefreshes=0;
        });
        const tabs=page.locator('#tabs'),inspector=page.locator('#inspector');
        await click(tabs,'Optimize');await click(inspector,'Search');
        const rug=inspector.locator('article').filter({has:page.getByRole('heading',{name:'Rug',exact:true})}).getByRole('button',{name:'Apply to Plan'});
        await rug.waitFor();
        await page.locator('#layout').selectOption('plan');await click(tabs,'Layout');
        await inspector.locator('.object-list button').first().click();
        await fillNumber(inspector,'X (cm)',80);
        await click(tabs,'Optimize');await rug.waitFor();
        assert.ok(await page.evaluate(()=>window.treatmentRefreshes)>0);
        await rug.click();
        const candidate=inspector.locator('article').filter({has:page.getByRole('heading',{name:/Candidate 1/i})});
        await candidate.getByRole('button',{name:'Apply to Plan'}).hover();
        await page.locator('#graph-host .graph-readout-legend').getByText('Preview',{exact:true}).waitFor();
        await click(candidate,'Apply to Plan');
        const json=await exportedProject(page);
        assert.deepEqual(json.objects.filter(o=>['panel','rug'].includes(o.type)&&json.plan[o.id]&&!json.current[o.id]).map(o=>o.type),['panel','rug']);
        const left=json.objects.find(o=>o.channel==='L');
        assert.equal(json.plan[left.id].x,json.current[left.id].x-.10);
    }finally{await browser.close();}
});

test('Room Tuning recommends placement against the latest Plan edits',async()=>{
    const browser=await chromium.launch({args:['--allow-file-access-from-files','--disable-webgl']});
    try{
        const page=await browser.newPage({viewport:{width:1320,height:800}});await createRoom(page);
        await page.evaluate(async()=>{
            const {RoomEngine}=await import('./engine.js');
            window.placementSearches=0;
            window.placementRescores=0;
            RoomEngine.prototype.optimize=project=>new Promise(resolve=>{
                const speakers=project.objects.filter(o=>o.type==='speaker');
                const candidates=[.06,.09].map((offset,index)=>({
                    placements:Object.fromEntries(speakers.map(o=>[o.id,{...project.plan[o.id],y:project.plan[o.id].y+offset}])),
                    gain:2-index,physical:{},robust:true,score:60-index
                }));
                window.finishPlacementSearch=()=>resolve({candidates,relaxations:[],treatments:[],returns:[]});
                window.placementSearches++;
            });
            RoomEngine.prototype.candidates=(_project,candidates)=>new Promise(resolve=>{
                window.finishPlacementRescore?.(null);
                window.finishPlacementRescore=gains=>resolve(gains?.map((gain,index)=>({...candidates[index],gain}))??null);
                window.placementRescores++;
            });
            RoomEngine.prototype.treatments=async()=>({treatments:[],returns:[]});
        });
        const tabs=page.locator('#tabs'),inspector=page.locator('#inspector');
        await page.locator('#layout').selectOption('plan');
        await inspector.locator('.object-list button').first().click();
        const y=inspector.getByRole('spinbutton',{name:'Y (cm)',exact:true});
        const editedY=Number(await y.inputValue())+3;
        await page.locator('#recommend').click();
        await page.waitForFunction(()=>window.placementSearches===1);
        await fillNumber(inspector,'Y (cm)',editedY);
        const edited=await exportedProject(page);
        assert.notDeepEqual(edited.plan,edited.current);
        await page.evaluate(()=>window.finishPlacementSearch());
        await page.waitForFunction(()=>window.placementRescores===1);
        await page.evaluate(()=>window.finishPlacementRescore([.01,-.1]));
        await page.waitForFunction(()=>document.querySelector('#status').textContent.includes('No better placement was found.'));
        assert.deepEqual((await exportedProject(page)).plan,edited.plan);
        assert.equal(await tabs.locator('.active').innerText(),'Layout');
        await click(tabs,'Optimize');
        assert.equal(await inspector.getByRole('heading',{name:/^Candidate \d+$/}).count(),2);

        await click(tabs,'Layout');
        await page.locator('#recommend').click();
        await page.waitForFunction(()=>window.placementSearches===2);
        await fillNumber(inspector,'Y (cm)',editedY+1);
        await page.evaluate(()=>window.finishPlacementSearch());
        await page.waitForFunction(()=>window.placementRescores===2);
        await fillNumber(inspector,'Y (cm)',editedY+2);
        await page.waitForFunction(()=>window.placementRescores===3);
        assert.match(await page.locator('#status').innerText(),/^Finding recommendations/);
        await page.evaluate(()=>window.finishPlacementRescore([2,-.1]));
        await page.waitForFunction(()=>document.querySelector('#tabs .active').textContent==='Plan');
        const applied=await exportedProject(page);
        for(const {id} of edited.objects.filter(o=>o.type==='speaker')){
            assert.equal(applied.plan[id].y,edited.plan[id].y+.06);
        }
    }finally{await browser.close();}
});

test('Room Tuning can finish or skip coordinated moves and discard an invalid or unavailable Plan',async()=>{
    const browser=await chromium.launch({args:['--allow-file-access-from-files']});
    try{
        const page=await browser.newPage({viewport:{width:1320,height:800}});await createRoom(page);
        const swap=await page.evaluate(async()=>{
            const {createProject,addObject,setPlacement}=await import('./model.js');
            const p=createProject({name:'Exchange positions'}),left=p.objects.find(o=>o.channel==='L');
            p.optimization.symmetry=false;
            const [cabinet]=addObject(p,'current','furniture','cabinet');
            const original=p.current[left.id],dest={x:2.8,y:1.6};
            setPlacement(p,'current',cabinet,{...p.current[cabinet],...dest});
            setPlacement(p,'plan',left.id,{...original,...dest});
            setPlacement(p,'plan',cabinet,{...p.current[cabinet],x:original.x,y:original.y});
            return p;
        });
        const tabs=page.locator('#tabs'),inspector=page.locator('#inspector');
        await importProject(page,swap);await click(tabs,'Plan');
        await inspector.getByText('Carry out these changes together.').waitFor();
        assert.equal(await inspector.locator('article').count(),1);
        await click(inspector,'Skip');await inspector.getByText('There are no steps to carry out.').waitFor();
        await page.locator('#undo').click();await click(inspector,'Done');
        await inspector.getByText('There are no steps to carry out.').waitFor();
        const final=await exportedProject(page);
        assert.deepEqual(final.current,swap.plan);
        const left=swap.objects.find(o=>o.channel==='L');
        swap.plan[left.id].x=-1;swap.name='Invalid destination';
        await importProject(page,swap);await click(tabs,'Plan');
        await inspector.getByText('Move the speaker or subwoofer into the listening space.').waitFor();
        await click(inspector,'Discard Plan');await inspector.getByText('There are no steps to carry out.').waitFor();
        await page.evaluate(async()=>{const {RoomEngine}=await import('./engine.js');RoomEngine.prototype.actions=async()=>[];});
        swap.plan[left.id].x=2.8;swap.name='Unavailable sequence';await importProject(page,swap);
        await click(tabs,'Plan');await inspector.getByText(/No sequence of moves is available/).waitFor();
        await click(inspector,'Discard Plan');
        await inspector.getByText('There are no steps to carry out.').waitFor();
    }finally{await browser.close();}
});

test('Movement limits apply to every member of the sofa and stereo units and changing a trap remounts it',async()=>{
    const browser=await chromium.launch({args:['--allow-file-access-from-files']});
    try{
        const page=await browser.newPage();await createRoom(page);
        const tabs=page.locator('#tabs'),inspector=page.locator('#inspector');await click(tabs,'Optimize');
        const sofa=inspector.locator('details').filter({has:page.locator('summary',{hasText:'Sofa'})});
        await sofa.locator('summary').click();await sofa.getByLabel('Movement',{exact:true}).selectOption('free');
        await sofa.locator('summary').click();await sofa.getByLabel('Allow height changes').check();
        await sofa.locator('summary').click();await fillNumber(sofa,'Minimum height (cm)',15);
        await page.evaluate(async()=>{
            const {RoomEngine}=await import('./engine.js');
            RoomEngine.prototype.optimize=async p=>({candidates:[],treatments:[],returns:[],relaxations:[{
                id:p.objects.find(o=>o.channel==='L').id,setting:'mobility',value:'free',physical:{} }]});
        });
        await click(inspector,'Search');await inspector.getByRole('button',{name:/Movement → Free/}).click();
        await click(tabs,'Layout');
        await inspector.getByLabel('Add',{exact:true}).selectOption('trap:triangular');await click(inspector,'Add');
        await inspector.getByLabel('Type',{exact:true}).selectOption('trihedral');
        const p=await exportedProject(page),seat=p.objects.find(o=>o.type==='seat'),couch=p.objects.find(o=>o.subtype==='sofa');
        assert.ok([seat,couch].every(o=>o.mobility==='free'&&o.varyHeight));
        assert.equal(couch.minHeight,.15);assert.ok(Math.abs(seat.minHeight-couch.minHeight-(p.plan[seat.id].z-p.plan[couch.id].z))<1e-8);
        assert.ok(p.objects.filter(o=>o.type==='speaker').every(o=>o.mobility==='free'));
        const trap=p.objects.find(o=>o.type==='trap');
        assert.equal(p.current[trap.id].kind,'corner');assert.equal(p.plan[trap.id].kind,'corner');
    }finally{await browser.close();}
});

test('Each map legend follows the active map scale, including the placement zero crossing',async()=>{
    const browser=await chromium.launch({args:['--allow-file-access-from-files']});
    try{
        const page=await browser.newPage({viewport:{width:1320,height:820}});await createRoom(page);
        await page.evaluate(async()=>{
            const {RoomEngine}=await import('./engine.js'),{mapGradient}=await import('./view-drawing.js');
            const ranges={placement:[-3,9],seats:[1,6],pressure:[0,1]};
            RoomEngine.prototype.map=async(p,layout,{kind})=>{
                const [min,max]=ranges[kind];return {rows:2,columns:2,values:[min,min,max,max],min,max};
            };
            window.legendMatches=kind=>{
                const expected=document.createElement('span');expected.style.background=mapGradient(kind,...ranges[kind]);
                return document.querySelector('#map-legend .map-scale')?.style.background===expected.style.background;
            };
        });
        const inspector=page.locator('#inspector');await click(page.locator('#tabs'),'Layout');
        await inspector.locator('.object-list button').first().click();
        await page.waitForFunction(()=>window.legendMatches('placement'));
        assert.match(await page.locator('#map-legend .map-scale').getAttribute('style'),/25%/);
        await inspector.getByLabel('Add',{exact:true}).selectOption('seat:seat');await click(inspector,'Add');
        const tabs=page.locator('#graph-tabs');await click(tabs,'Seats');
        await page.waitForFunction(()=>window.legendMatches('seats'));
        await click(tabs,'Bass decay');await page.locator('#graph-controls').getByLabel('Bass pressure').selectOption({index:1});
        await page.waitForFunction(()=>window.legendMatches('pressure'));
    }finally{await browser.close();}
});
