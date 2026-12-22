import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import { chromium } from 'playwright';
import { THEME_MIRROR_KEY, THEME_PRESETS } from '../../js/theme-registry.mjs';
import { addObject, addSolid, createProject, roomGeometry, setActive, setObjectPlacement, wallMeasurements } from '../../features/room-tuning/model.js';
import { attachPlacement, worldPose } from '../../features/room-tuning/placement.js';

const entry = new URL('../../features/room-tuning/room-tuning.html', import.meta.url).href;
const labels=JSON.parse(await readFile(new URL('../../features/room-tuning/locales/en.json5',import.meta.url),'utf8'));
const layoutTab=labels.layoutTab??labels.layout;
const newEnglishPage = (browser, options = {}) => browser.newPage({ ...options, locale: 'en-US' });
const click = (page, name) => page.getByRole('button', { name, exact: true }).click();
const activeTab=(page,name)=>page.locator('#tabs .active').and(page.getByRole('button',{name,exact:true}));
const layoutMode=(page,name)=>page.locator('#layout').getByRole('button',{name,exact:true});
async function projectAction(page,action) {
    await page.locator('#project-actions').click();
    await click(page,labels[action]);
}
async function fillNumber(container, name, value) {
    const input = container.getByRole('spinbutton', { name, exact: true });
    await input.fill(String(value));
    await input.press('Enter');
}
async function completeRoomWizard(popup) {
    const next=popup.getByRole('button',{name:labels.next,exact:true});
    for(let step=0;step<3 && await next.isVisible();step++){
        await next.click();
        if(await popup.getByRole('alert').isVisible())return;
    }
    await click(popup,labels.create);
}
async function createRoom(page) {
    await page.goto(entry);
    const popup = page.getByRole('dialog');
    await fillNumber(popup, 'Width (cm)', 400);
    await fillNumber(popup, 'Depth (cm)', 500);
    await completeRoomWizard(popup);
    await page.waitForFunction(() => document.querySelector('#metrics').textContent.includes('dB'));
}
async function exportedProject(page) {
    const pending=page.waitForEvent('download');
    await projectAction(page,'export');
    return JSON.parse(await readFile(await (await pending).path(),'utf8'));
}
async function importProject(page,project) {
    await page.locator('#import-file').setInputFiles({name:'room.json',mimeType:'application/json',buffer:Buffer.from(JSON.stringify(project))});
    await page.waitForFunction(name=>document.querySelector('#projects').selectedOptions[0].text===name,project.name);
}

test('Room Tuning wraps each tab group together and restores single lines when widened', async t => {
    const browser=await chromium.launch({args:['--allow-file-access-from-files']});
    t.after(()=>browser.close());
    const page=await browser.newPage({locale:'ja',viewport:{width:1440,height:900}});
    await page.goto(entry);
    await page.locator('dialog .actions button').first().click();
    await page.locator('#graph-tabs button').first().waitFor();
    await page.addStyleTag({content:'#tabs { width:260px } #graph-tabs { width:300px }'});
    const groups=page.locator('nav');
    const sizes=()=>groups.evaluateAll(navs=>navs.map(nav=>Array.from(nav.children,button=>{
        const range=document.createRange();
        range.selectNodeContents(button);
        return {height:button.offsetHeight,textHeight:range.getBoundingClientRect().height};
    })));
    await page.waitForFunction(()=>document.querySelectorAll('nav.two-lines').length===2);
    assert.deepEqual(await page.locator('#tabs button').allInnerTexts(),['1\n部屋','2\n物の配置','3\n最適化','4\n計画']);
    const narrow=await sizes();
    for(const group of narrow)assert.equal(new Set(group.map(b=>b.height)).size,1);
    assert.ok(narrow[1][0].textHeight>narrow[1][1].textHeight);
    await page.addStyleTag({content:'#tabs, #graph-tabs { width:500px }'});
    await page.waitForFunction(()=>!document.querySelector('nav.two-lines'));
    assert.deepEqual(await page.locator('#tabs button').allInnerTexts(),['1 部屋','2 物の配置','3 最適化','4 計画']);
    (await sizes()).forEach((group,i)=>assert.ok(group.every(b=>b.height<narrow[i][0].height)));
});

test('the desktop prediction graph fills the available height and subwoofer controls survive reload', async t => {
    const browser=await chromium.launch({args:['--allow-file-access-from-files']});
    t.after(()=>browser.close());
    const page=await newEnglishPage(browser,{viewport:{width:1920,height:1080},deviceScaleFactor:1});
    await createRoom(page);
    const graphSize=()=>page.locator('#graph-host').evaluate(graph=>{
        const rect=graph.getBoundingClientRect(),pane=graph.closest('#results');
        return {height:rect.height,gap:pane.getBoundingClientRect().bottom-rect.bottom,
            scroll:pane.scrollHeight-pane.clientHeight};
    });
    await page.waitForFunction(()=>document.querySelector('#graph-host').clientHeight>250);
    assert.ok(Math.abs((await graphSize()).gap)<=2);
    await page.setViewportSize({width:1920,height:560});
    await page.waitForFunction(()=>document.querySelector('#graph-host').clientHeight===250);
    assert.ok((await graphSize()).scroll>0);
    await page.setViewportSize({width:1920,height:1080});
    const inspector=page.locator('#inspector');
    await click(page.locator('#tabs'),layoutTab);
    const category=inspector.getByLabel(labels.itemCategory,{exact:true});
    const query=inspector.getByRole('searchbox');
    const picker=inspector.getByLabel(labels.add,{exact:true});
    await category.selectOption('acousticItems');
    await query.fill('REFLECT');
    assert.equal(await picker.inputValue(),'panel:reflector');
    await query.fill('TV');
    assert.ok(await inspector.getByRole('button',{name:labels.add,exact:true}).isDisabled());
    await category.selectOption('equipment');
    assert.equal(await picker.locator('option').count(),2);
    await query.fill('');
    await category.selectOption('allItems');
    await picker.selectOption('subwoofer:subwoofer');
    await click(inspector,labels.add);
    const alignment=inspector.getByLabel(labels.subwooferAlignment);
    assert.equal(await alignment.inputValue(),'subwooferAutoDelay');
    await alignment.selectOption('subwooferManualDelay');
    await fillNumber(inspector,labels.subwooferDelayMs,3.5);
    await fillNumber(inspector,labels.subwooferGainDb,-4);
    await inspector.getByLabel(labels.subwooferPolarity).selectOption('-1');
    const saved=await exportedProject(page);
    const sub=saved.objects.find(o=>o.type==='subwoofer');
    assert.deepEqual([sub.delayMs,sub.gainDb,sub.polarity],[3.5,-4,-1]);
    await page.reload();
    await click(page.locator('#tabs'),layoutTab);
    await inspector.getByRole('button',{name:/^\d+\. Subwoofer$/}).click();
    assert.equal(await inspector.getByLabel(labels.subwooferDelayMs).inputValue(),'3.5');
    assert.equal(await inspector.getByLabel(labels.subwooferGainDb).inputValue(),'-4.0');
    assert.equal(await inspector.getByLabel(labels.subwooferPolarity).inputValue(),'-1');
});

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
        const page = await newEnglishPage(browser, { viewport: { width: 1460, height: 860 } });
        const errors = [];
        page.on('pageerror', error => errors.push(error.message));
        await createRoom(page);
        const tabs = page.locator('#tabs'), inspector = page.locator('#inspector');
        for(const [index,name] of [labels.room,layoutTab,labels.optimize,labels.plan].entries()){
            const stage=tabs.getByRole('button',{name,exact:true});
            assert.equal(await stage.getAttribute('data-stage'),String(index+1));
            const number=stage.locator('[aria-hidden="true"]');
            assert.equal(await number.innerText(),String(index+1));
            assert.ok(await number.isVisible());
        }
        const legend=page.locator('#graph-host .graph-readout-legend');
        await legend.getByText(labels.current,{exact:true}).waitFor();
        assert.equal(await legend.getByText(labels.plan,{exact:true}).count(),0);
        assert.equal(await layoutMode(page,labels.current).getAttribute('aria-pressed'),'true');
        await activeTab(page,layoutTab).waitFor();
        await click(tabs,labels.plan);
        assert.equal(await layoutMode(page,labels.current).getAttribute('aria-pressed'),'true');
        await inspector.getByText(labels.noSteps).waitFor();
        const verify = inspector.getByRole('button', { name: 'Verify with a measurement' });
        assert.equal(await verify.isDisabled(), true);
        assert.match(await verify.getAttribute('title'), /Acoustic Measurement/);
        await page.evaluate(async()=>{
            const {RoomEngine}=await import('./engine.js'),original=RoomEngine.prototype.optimize;
            RoomEngine.prototype.optimize=async function(project,options){
                RoomEngine.prototype.optimize=original;
                window.candidateEntryRequested=options.recommendation===false;
                return {candidates:[],relaxations:[],...await this.treatments(project,options)};
            };
        });
        await click(inspector,labels.run);
        await page.waitForFunction(()=>window.candidateEntryRequested===true);
        await activeTab(page,labels.optimize).waitFor();
        await inspector.getByRole('heading',{name:labels.treatments,exact:true}).waitFor();
        assert.equal(await inspector.getByText(labels.noImprovement).count(),0);
        assert.ok(!(await page.locator('#status').innerText()).includes(labels.noImprovement));
        assert.equal(await layoutMode(page,labels.current).getAttribute('aria-pressed'),'true');
        await click(tabs,labels.plan);
        await click(inspector,labels.tryPlan);
        assert.equal(await layoutMode(page,labels.plan).getAttribute('aria-pressed'),'true');
        await click(tabs,labels.room);
        assert.equal(await layoutMode(page,labels.plan).getAttribute('aria-pressed'),'true');
        await click(tabs,layoutTab);
        for (const type of ['subwoofer:subwoofer','panel:panel','furniture:table']) {
            await inspector.getByLabel('Add', {exact:true}).selectOption(type);
            await click(inspector, 'Add');
            if(type==='furniture:table')await fillNumber(inspector,'X (cm)',320);
        }
        // Open a persisted diverged Plan after the initial predictions have already finished.
        await page.reload();
        await page.waitForFunction(()=>document.querySelector('#status').textContent.startsWith('Ready'));
        await activeTab(page,layoutTab).waitFor();
        const graphField=key=>page.locator('#graph-controls').getByLabel(labels[key],{exact:true});
        await graphField('source').selectOption('R');
        await graphField('compare').selectOption('byChannel');
        assert.equal(await graphField('source').count(),0);
        for(const layout of ['current','plan']){
            await graphField('graphLayout').selectOption(layout);
            for(const channel of ['L','R']){
                await legend.getByText(labels[layout]+' · '+labels[channel],{exact:true}).waitFor();
            }
        }
        await graphField('compare').selectOption('byLayout');
        assert.equal(await graphField('source').inputValue(),'R');
        await legend.getByText(labels.plan,{exact:true}).waitFor();
        await page.evaluate(async()=>{
            const {RoomEngine}=await import('./engine.js'),actions=RoomEngine.prototype.actions;
            RoomEngine.prototype.actions=async function(...args){
                window.rankedSteps=await actions.apply(this,args);
                return window.rankedSteps;
            };
        });
        const remaining=page.locator('#next-step');
        await remaining.waitFor();
        assert.match(await remaining.innerText(),/\(\d+\)/);
        await remaining.click();
        await activeTab(page,labels.plan).waitFor();
        assert.equal(await layoutMode(page,labels.current).getAttribute('aria-pressed'),'true');
        await inspector.getByRole('button', {name:labels.done,exact:true}).first().waitFor({ timeout: 45000 });
        assert.ok(await inspector.locator('article').count() >= 3);
        const cards=inspector.locator('article');
        const tableStep=page.getByText(/\bTable$/);
        const later=cards.filter({hasNot:tableStep}).last();
        const order=await later.evaluate(card=>[...card.parentElement.querySelectorAll('article')].indexOf(card));
        assert.ok(order>0);
        const forecast=await page.evaluate(index=>{
            const {beforeScore,score}=window.rankedSteps[index];
            return {beforeScore,delta:score-beforeScore};
        },order);
        await click(later,labels.done);
        await click(cards.filter({has:tableStep}),labels.actual);
        const actualInput=page.getByRole('dialog').getByRole('spinbutton',{name:'Right wall (cm)',exact:true});
        await actualInput.fill((Number(await actualInput.inputValue())+.001).toFixed(3));
        await click(page.getByRole('dialog'), 'Save');
        await page.getByRole('dialog').waitFor({state:'hidden'});
        const saved=await exportedProject(page),table=saved.objects.find(o=>o.subtype==='table');
        assert.ok(Math.abs(saved.current[table.id].x-(3.2-.001/100))<1e-10);
        assert.deepEqual(saved.completedSteps.map(step=>step.estimated),[true,true]);
        assert.ok(saved.completedSteps.every(step=>Number.isFinite(step.before)&&Number.isFinite(step.after)));
        const standalone=saved.completedSteps[0];
        assert.notEqual(standalone.before,forecast.beforeScore);
        assert.ok(Math.abs(standalone.after-standalone.before-forecast.delta)<1e-6);
        await inspector.getByRole('button',{name:labels.stepCancel,exact:true}).first().click();
        await inspector.getByText(labels.noSteps).waitFor();
        await page.locator('#undo').click();
        await click(inspector,labels.completeAll);
        await page.locator('#recommend').click();
        await inspector.locator('article').first().waitFor();
        // Compare candidates from the same starting layout. The recommendation can exhaust placement gains.
        await page.locator('#undo').click();
        await inspector.getByText(labels.noSteps).waitFor();
        await click(tabs,labels.optimize);
        await click(inspector,labels.run);
        const card=inspector.locator('article').filter({has:page.getByRole('button',{name:labels.preview,exact:true})}).first();
        const apply = card.getByRole('button',{name:labels.apply,exact:true});
        await apply.waitFor({ timeout: 60000 });
        const heading=await card.getByRole('heading').innerText();
        assert.match(heading,/· [+−-]?\d+(?:\.\d+)? ·/);
        assert.ok([labels.robust,labels.uncertain].some(name=>heading.includes(name)));
        assert.ok([labels.effortMove,labels.effortHeavy].some(name=>heading.includes(name)));
        const frameStyles=()=>page.locator('#views,#primary-frame').evaluateAll(elements=>elements.map(el=>{
            const style=getComputedStyle(el);
            return [style.borderColor,style.outline,style.boxShadow];
        }));
        const beforePreview=await frameStyles(), preview=card.getByRole('button',{name:labels.preview,exact:true});
        await preview.click();
        await page.mouse.move(2,2);
        await legend.getByText(labels.preview,{exact:true}).waitFor();
        assert.equal(await preview.getAttribute('aria-pressed'),'true');
        assert.notDeepEqual(await frameStyles(),beforePreview);
        await preview.click();
        await page.mouse.move(2,2);
        await legend.getByText(labels.preview,{exact:true}).waitFor({state:'hidden'});
        await apply.click();
        assert.equal(await layoutMode(page,labels.plan).getAttribute('aria-pressed'),'true');
        const pendingSheet=page.waitForEvent('download');
        await projectAction(page,'worksheetExport');
        const worksheet=await pendingSheet;
        assert.equal(worksheet.suggestedFilename(),saved.name+'-room-tuning.html');
        const sheet=await browser.newPage();
        await sheet.emulateMedia({media:'print'});
        await sheet.setContent(await readFile(await worksheet.path(),'utf8'));
        assert.equal(await sheet.locator('h1').textContent(),saved.name+' · '+labels.worksheetTitle);
        assert.ok(await sheet.locator('img').evaluate(img=>img.naturalWidth>0));
        assert.equal(await sheet.locator('h2').first().textContent(),labels.stepLabel.replace('{number}','1'));
        assert.ok(await sheet.locator('section p').count()>0);
        assert.equal(await sheet.locator('section').first().evaluate(node=>getComputedStyle(node).breakInside),'avoid');
        await sheet.close();
        const data=await exportedProject(page);
        assert.equal(data.format,'effetune-room-tuning-1');
        assert.ok(data.room.solids.length && data.objects.length >= 4);
        assert.deepEqual(errors,[]);
    } finally { await browser.close(); }
});

test('Room Tuning presents a single mobile view and graphs with the same project controls', { timeout: 45000 }, async () => {
    const browser = await chromium.launch({args:['--allow-file-access-from-files','--disable-webgl']});
    try {
        const page=await newEnglishPage(browser,{viewport:{width:390,height:844},isMobile:true,hasTouch:true});
        await createRoom(page);
        assert.equal(await page.locator('#secondary-frame').isVisible(),false);
        const views=page.locator('#views');
        assert.equal(await views.evaluate(el=>getComputedStyle(el).position),'sticky');
        const tools=page.locator('#primary-view .rt-viewport-tools button');
        const areTouchSized=await tools.evaluateAll(buttons=>buttons.length>0 && buttons.every(button=>{
            const {width,height}=button.getBoundingClientRect();return width>=44 && height>=44;
        }));
        assert.ok(areTouchSized);
        const summary=page.locator('#mobile-summary > button');
        assert.ok(await summary.locator('.score-indicator').count()>=4);
        await summary.click();
        await activeTab(page,labels.graphs).waitFor();
        const graphRows=await page.locator('#graph-tabs button').evaluateAll(buttons=>buttons.map(button=>button.offsetTop));
        assert.equal(new Set(graphRows).size,1);
        await click(page.locator('#tabs'),layoutTab);
        await page.locator('#inspector .object-row button:first-child').first().click();
        const dimensions=page.locator('#inspector .object-dimensions');
        assert.equal(await dimensions.evaluate(el=>el.open),false);
        await dimensions.locator('summary').click();
        await dimensions.getByRole('spinbutton').last().scrollIntoViewIfNeeded();
        const sticky=await views.boundingBox();
        assert.ok(sticky.y>=0 && sticky.y<844);
        await page.evaluate(()=>window.scrollTo(0,0));
        await page.locator('#primary-kind').selectOption('3d');
        await page.locator('#primary-view').getByText('3D is unavailable here. Choose a 2D view to edit the room.').waitFor();
        await page.locator('#primary-kind').selectOption('section');
        assert.equal(await page.locator('#metrics').isVisible(),false);
        const primary=page.locator('#primary-kind'),secondary=page.locator('#secondary-kind');
        assert.ok(await primary.locator('option[value="ceiling"]').isDisabled());
        await click(page.locator('#tabs'),'Room');
        await primary.selectOption({label:'Ceiling plan'});
        await page.locator('#overlay').selectOption('placement');
        const legend=page.locator('#map-legend');
        await legend.waitFor();
        await page.locator('#primary-view .rt-overlay').tap();
        const part=page.locator('#primary-view .rt-room-hover');
        await part.waitFor();
        const partBounds=await part.boundingBox(),legendBounds=await legend.boundingBox();
        assert.ok(legendBounds.y>=partBounds.y+partBounds.height,'The placement legend leaves the selected part name readable');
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
        await click(page.locator('#tabs'),layoutTab);
        assert.deepEqual([await primary.inputValue(),await secondary.inputValue()],['plan','plan']);
        assert.ok(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth));
    } finally {await browser.close();}
});

test('Desktop touch controls support multi-selection and editing across projects', {timeout:60000}, async()=>{
    const browser=await chromium.launch({args:['--allow-file-access-from-files','--disable-webgl']});
    try {
        const page=await newEnglishPage(browser,{viewport:{width:1280,height:800},hasTouch:true});
        await createRoom(page);
        assert.ok(await page.evaluate(()=>matchMedia('(any-pointer:coarse)').matches));
        assert.equal(await page.locator('body').evaluate(body=>body.classList.contains('layout-mobile')),false);

        const edit=page.locator('#edit-menu'), multi=page.locator('#multi-select'), menu=page.getByRole('menu');
        const command=key=>menu.getByRole('menuitem',{name:labels['view.'+key],exact:true}).tap();
        const list=page.locator('#inspector .object-row'), items=list.locator('button:first-child');
        const selected=items.and(page.locator('.active'));
        const initialCount=await list.count();
        await items.first().tap();
        await multi.tap();
        assert.equal(await multi.getAttribute('aria-pressed'),'true');
        await items.nth(1).tap();
        assert.equal(await selected.count(),2);
        await items.first().tap();
        assert.deepEqual(await selected.allTextContents(),[await items.nth(1).textContent()]);
        await multi.tap();
        const required=list.locator('.object-toggle[aria-disabled="true"]').first();
        await required.tap({force:true});
        await page.locator('#status').filter({hasText:labels.objectRequired}).waitFor();
        await items.filter({hasText:labels.sofa}).first().tap();
        await edit.tap();
        await menu.waitFor();
        const undersized=await page.locator('#toolbar :is(button,select):visible, .rt-viewport-tools :is(button,select):visible, .info-tip > button:visible, #inspector select:visible, [role=menuitem]:visible').evaluateAll(elements=>elements.flatMap(el=>{
            const {width,height}=el.getBoundingClientRect();
            return width>=44 && height>=44?[]:[el.outerHTML+' '+width+'×'+height];
        }));
        assert.deepEqual(undersized,[]);
        assert.ok((await page.locator('#split').boundingBox()).height>=44);
        await edit.tap();
        await menu.waitFor({state:'hidden'});

        await edit.tap();
        await command('duplicate');
        assert.equal(await list.count(),initialCount+1);
        assert.match(await selected.textContent(),new RegExp(labels.sofa));
        await edit.tap();
        await command('all');
        assert.equal(await selected.count(),await list.count());
        const projects=page.locator('#projects'),destinationId=await projects.inputValue();
        const source=createProject({name:'Room with a column'}),column=addSolid(source,'column');
        const geometry=roomGeometry(source.room);
        const [panel]=addObject(source,'current','panel'),[diffuser]=addObject(source,'current','diffuser');
        const columnFace=geometry.faces.find(face=>face.id.startsWith(column+'/wall'));
        const commonFace=geometry.faces.find(face=>face.id==='room/wall0');
        setObjectPlacement(source,'current',panel,attachPlacement(geometry,'face',[columnFace.id],columnFace.center,{angle:12}));
        setObjectPlacement(source,'current',diffuser,attachPlacement(geometry,'face',[commonFace.id],commonFace.center));
        setActive(source,'current',panel,false);
        const pose=(project,obj)=>worldPose(project,obj,project.current[obj.id],roomGeometry(project.room),'current');
        const originalPose=pose(source,source.objects.find(obj=>obj.id===panel));
        await importProject(page,source);
        await multi.tap();
        for(const name of [labels.panel,labels.diffuser,labels.sofa])await items.filter({hasText:name}).first().tap();
        await edit.tap();await command('copy');
        await edit.tap();await command('paste');
        const sameRoom=await exportedProject(page);
        const panelCopy=sameRoom.objects.find(obj=>obj.type==='panel'&&obj.id!==panel);
        assert.deepEqual(sameRoom.current[panelCopy.id].faces,[columnFace.id]);

        await projects.selectOption(destinationId);
        const beforePaste=await list.count();
        await edit.tap();await command('paste');
        assert.equal(await list.count(),beforePaste+3);
        const destination=await exportedProject(page);
        const pastedPanel=destination.objects.find(obj=>obj.type==='panel');
        const free=destination.current[pastedPanel.id],pastedPose=pose(destination,pastedPanel);
        assert.deepEqual([free.kind,free.detached,free.off],['free',true,true]);
        for(const key of ['x','y','z','yaw','pitch','roll']){
            const shift=(key==='x'||key==='y') ? 0.05 : 0;
            assert.ok(Math.abs(pastedPose[key]-originalPose[key]-shift)<1e-6,key);
        }
        const pastedDiffuser=destination.objects.find(obj=>obj.type==='diffuser');
        assert.deepEqual(destination.current[pastedDiffuser.id].faces,[commonFace.id]);

        await page.locator('#tabs').getByRole('button',{name:labels.room,exact:true}).tap();
        const kind=page.locator('#primary-kind');
        await kind.selectOption('ceiling');
        await page.locator('#primary-view .rt-overlay').tap();
        const part=page.locator('#primary-view .rt-room-hover');
        await part.waitFor();
        const selectorBox=await kind.boundingBox(), partBox=await part.boundingBox();
        assert.ok(partBox.y>=selectorBox.y+selectorBox.height,'The selected room part is readable below the view selector');
    } finally {await browser.close();}
});

test('The touch split keeps both toolbars usable and the edit menu follows the active view',async()=>{
    const browser=await chromium.launch({args:['--allow-file-access-from-files','--disable-webgl']});
    try {
        const page=await newEnglishPage(browser,{viewport:{width:1280,height:800},hasTouch:true});
        await createRoom(page);
        await page.locator('#tabs').getByRole('button',{name:labels.room,exact:true}).tap();
        await page.locator('#secondary-kind').selectOption('ceiling');
        await page.locator('#secondary-view .rt-overlay').tap();
        const edit=page.locator('#edit-menu'), add=page.getByRole('menuitem',{name:labels['view.addTop'],exact:true});
        const ceilingCount=async()=>(await exportedProject(page)).room.solids[0].tops.length;
        const count=await ceilingCount();
        await edit.tap();
        await add.tap();
        assert.equal(await ceilingCount(),count+1,'The command runs in the secondary ceiling view');
        await page.locator('#primary-view').getByRole('button',{name:labels['view.fit'],exact:true}).tap();
        await edit.tap();
        assert.equal(await add.count(),0,'The same ceiling selection has no add-plane command in the floor view');
        await edit.tap();

        await page.locator('#tabs').getByRole('button',{name:layoutTab,exact:true}).tap();
        await page.locator('#inspector .object-row button:first-child').first().tap();
        await page.locator('#overlay').selectOption('placement');
        const mesh=page.locator('#primary-view').getByLabel(labels.mapMesh,{exact:true});
        await mesh.waitFor();
        const checkTools=async()=>{
            const covered=await page.locator('#primary-view .rt-viewport-tools :is(button,select)').evaluateAll(controls=>
                controls.filter(control=>{
                    const r=control.getBoundingClientRect();
                    return !control.contains(document.elementFromPoint(r.x+r.width/2,r.y+r.height/2));
                }).map(control=>control.title));
            assert.deepEqual(covered,[],'Placement legend leaves the view controls tappable');
        };
        await page.locator('#two-views').tap();
        await checkTools();
        const zoomText=page.locator('#primary-view .rt-zoom'),beforeZoom=await zoomText.textContent();
        await page.locator('#primary-view').getByRole('button',{name:labels['view.zoomIn'],exact:true}).tap();
        assert.notEqual(await zoomText.textContent(),beforeZoom);
        await page.locator('#two-views').tap();

        const split=page.locator('#split'),views=page.locator('#views');
        const cdp=await page.context().newCDPSession(page);
        const touch=(type,...touchPoints)=>cdp.send('Input.dispatchTouchEvent',{type,touchPoints});
        const viewBounds=await views.boundingBox(),heights=[];
        for(const y of [viewBounds.y+2,viewBounds.y+viewBounds.height-2,viewBounds.y+viewBounds.height/2]){
            const bar=await split.boundingBox(),x=bar.x+bar.width/2;
            await touch('touchStart',{x,y:bar.y+bar.height/2});
            await touch('touchMove',{x,y});
            await touch('touchEnd');
            const boxes=await views.locator('.view-frame').evaluateAll(frames=>frames.map(frame=>{
                const bounds=frame.getBoundingClientRect(),selector=frame.querySelector('.view-select').getBoundingClientRect();
                const tools=frame.querySelector('.rt-viewport-tools').getBoundingClientRect();
                return {height:bounds.height,overlap:selector.bottom-tools.top,clipped:tools.bottom-bounds.bottom};
            }));
            assert.ok(boxes.every(box=>box.overlap<=0&&box.clipped<=0),JSON.stringify(boxes));
            await checkTools();
            heights.push(boxes[0].height);
        }
        assert.ok(heights[0]<heights[2]&&heights[2]<heights[1],'Dragging the divider resizes the drawings: '+heights.join(', '));
    }finally{await browser.close();}
});

test('Measurement returns through EffeTune and opens the originating room with the saved result selected', {timeout:90000}, async()=>{
    const browser=await chromium.launch({args:['--allow-file-access-from-files']});
    try{
        for(const mobile of [false,true]){
            const page=await newEnglishPage(browser,{
                viewport:mobile?{width:390,height:844}:{width:1320,height:820},isMobile:mobile,hasTouch:mobile,
            }),visited=[];
            page.on('framenavigated',frame=>{if(frame===page.mainFrame())visited.push(new URL(frame.url()).pathname);});
            await createRoom(page);
            const projects=page.locator('#projects'),projectId=await projects.inputValue();
            const panel=page.locator('#inspector'),tabs=page.locator('#tabs');
            await click(tabs,labels.room);
            assert.equal(await panel.getByRole('button',{name:labels.verify}).count(),0);
            await click(tabs,labels.plan);
            assert.ok(await panel.getByRole('button',{name:labels.verify}).isDisabled());
            await click(panel,labels.infoTip);
            await panel.getByText(labels.needMeasurement,{exact:true}).waitFor();
            await page.keyboard.press('Escape');
            await click(panel,labels.openMeasurement);
            await page.waitForURL('**/features/measurement/measurement.html',{timeout:60000});
            await page.waitForFunction(()=>window.app?.measurementController && getComputedStyle(document.body).visibility==='visible');
            await page.evaluate(()=>window.app.uiManager.syncEffectPipelineControls());
            assert.ok(await page.locator('#effectPipeline').isDisabled());
            await page.evaluate(multi=>{
                const {measurementController,uiManager}=window.app;
                const response=[[25,-12],[50,-4],[100,-3],[200,1],[400,3],[800,4]];
                const outputChannels=['left','right'];
                const routing=multi?{outputChannel:'multi',outputChannels}:{outputChannel:'left'};
                Object.assign(measurementController,{
                    currentMeasurement:{id:'saved-from-room',name:'New Room Tuning measurement',
                        timestamp:new Date().toISOString(),...routing,sampleRate:48000,points:[],nextPointId:multi?4:2},
                    currentPoint:multi?{pointId:1,channels:outputChannels.map((channel,i)=>({
                        channel,irId:i+2,frequencyResponse:response
                    }))}:{pointId:1,frequencyResponse:response},
                    measurementConfig:routing,
                });
                uiManager.showScreen('sweepMeasurementScreen');
                measurementController.performSweepMeasurement=()=>{};
                document.querySelector(multi?'#saveAndFinishBtn':'#saveAndContinueBtn').style.display='inline-block';
            },mobile);
            if(mobile){
                await page.locator('#saveAndFinishBtn').click();
                await page.locator('#room-tuning-return').click();
            }else{
                await page.locator('#saveAndContinueBtn').click();
                await page.waitForFunction(()=>window.app.measurementController.currentPoint===null);
                await page.locator('#back-button').click();
            }
            await page.waitForURL('**/features/room-tuning/room-tuning.html',{timeout:60000});
            const popup=page.getByRole('dialog');
            await popup.waitFor();
            assert.equal(await projects.inputValue(),projectId);
            const selection=popup.getByLabel(labels.measurement,{exact:true});
            assert.equal(await selection.inputValue(),mobile?'saved-from-room::ch=left':'saved-from-room');
            if(mobile){
                await selection.selectOption('saved-from-room::ch=right');
                assert.equal(await selection.inputValue(),'saved-from-room::ch=right');
            }
            const route=visited.map(path=>path.split('/').at(-1)).filter((name,i,names)=>names[i-1]!==name);
            assert.deepEqual(route.slice(-4),['effetune.html','measurement.html','effetune.html','room-tuning.html']);
            await page.reload();
            await page.waitForFunction(()=>document.querySelector('#metrics').textContent.includes('dB'));
            assert.equal(await popup.isVisible(),false);
            if(!mobile){
                await click(tabs,labels.plan);
                assert.ok(await panel.getByRole('button',{name:labels.verify}).isEnabled());
                await click(panel,labels.openMeasurement);
                await page.waitForURL('**/features/measurement/measurement.html');
                await page.locator('#back-button').click();
                await page.waitForURL('**/features/room-tuning/room-tuning.html');
                await page.waitForFunction(()=>document.querySelector('#metrics').textContent.includes('dB'));
                assert.equal(await projects.inputValue(),projectId);
                assert.equal(await popup.isVisible(),false);
            }
            await page.close();
        }
    }finally{await browser.close();}
});

test('The gabled listening-room wizard produces a feasible recommendation with cumulative steps and absorption guidance', {timeout:180000}, async()=>{
    const browser=await chromium.launch({args:['--allow-file-access-from-files']});
    try{
        const page=await newEnglishPage(browser,{viewport:{width:1460,height:860}}), popup=page.getByRole('dialog');
        await page.goto(entry);
        assert.equal(await page.locator('#projects option').count(),0);
        await popup.getByLabel('Project name').fill('Gabled listening room');
        await popup.getByLabel(labels.roomType).selectOption('dedicated');
        await popup.getByLabel(labels.roof).selectOption('gable');
        const planDrawing=popup.getByRole('img',{name:labels.topView});
        const ridge=planDrawing.locator('path[stroke-dasharray]');
        const perpendicular=await ridge.getAttribute('d');
        await popup.getByLabel(labels.roofDirection).selectOption('parallelWall');
        assert.notEqual(await ridge.getAttribute('d'),perpendicular);
        const diagram=planDrawing.locator('rect').first();
        const initial=await diagram.getAttribute('width');
        await fillNumber(popup,labels.width+' (cm)',450);
        assert.notEqual(await diagram.getAttribute('width'),initial);
        await fillNumber(popup,labels.depth+' (cm)',600);
        await fillNumber(popup,labels.lowHeight+' (cm)',240);
        await fillNumber(popup,labels.highHeight+' (cm)',360);
        await click(popup,labels.next);await click(popup,labels.next);
        await popup.getByLabel(labels.homeType).selectOption('homeTimber');
        await completeRoomWizard(popup);
        const inspector=page.locator('#inspector'), metrics=page.locator('#metrics');
        await metrics.locator('.metric').first().waitFor();
        assert.equal(await page.locator('#projects option[value^="project-"]').count(),1);
        const indicators=metrics.locator('.metric .score-indicator');
        assert.ok(await indicators.count()>=5);
        assert.ok((await indicators.allTextContents()).every(symbol=>['●','◆','▲'].includes(symbol)));
        const score=metrics.locator('.metric').filter({hasText:labels.scoreHelp});
        await score.locator('.info-tip button').click();
        await score.locator('.info-tip-panel').getByText(labels.scoreHelp,{exact:true}).waitFor();
        assert.ok(await score.locator('.info-tip-panel li').count()>=4);
        assert.match(await score.locator(':scope > span').last().innerText(),/\d+(?:\.\d+)?\/100/);
        await page.keyboard.press('Escape');
        const guide=metrics.getByRole('link');
        assert.equal(await guide.getAttribute('target'),'_blank');
        assert.equal(await guide.getAttribute('href'),'https://effetune.frieve.com/docs/room-tuning.html');
        await page.locator('#graph-controls input[type=checkbox]').check();
        const bandText=await page.locator('#graph-host canvas').getAttribute('title');
        assert.match(bandText,/transition/i);assert.match(bandText,/shading/i);
        await page.locator('#recommend').click();
        await inspector.getByRole('button',{name:labels.done,exact:true}).first().waitFor({timeout:120000});
        assert.ok(await inspector.getByText('Purchase and install',{exact:true}).first().isVisible());
        assert.match(await inspector.innerText(),/\d+.*panels?/i);
        const project=await exportedProject(page), seat=project.objects.find(o=>o.type==='seat');
        assert.equal(project.name,'Gabled listening room');
        const listener=project.plan[seat.id], yaw=listener.yaw*Math.PI/180;
        for(const speaker of project.objects.filter(o=>o.type==='speaker')){
            const p=project.plan[speaker.id];
            const side=(p.x-listener.x)*Math.cos(yaw)+(p.y-listener.y)*Math.sin(yaw);
            assert.ok(speaker.channel==='L'?side<0:side>0);
        }
        const cumulative=await inspector.locator('article p').filter({hasText:'Through this step'}).allTextContents();
        assert.ok(cumulative.length>1);
        const metricValues=await metrics.locator('.metric').evaluateAll(rows=>Object.fromEntries(
            rows.map(row=>[[...row.firstElementChild.childNodes].find(node=>node.nodeType===Node.TEXT_NODE)?.textContent,
                row.lastElementChild.textContent])));
        const steps=cumulative.map(line=>{
            const [, metric, before, after, rest]=line.match(/Through this step · (.*?) (-?[\d.]+) → (-?[\d.]+)(.*)/);
            return {metric,before:Number(before),after:Number(after),angle:rest.trimStart().startsWith('°')};
        });
        for(const [index,key] of [[0,'before'],[steps.length-1,'after']]){
            const step=steps[index],pair=metricValues[step.metric].split(' · ')[step.angle?1:0].match(/-?\d+(?:\.\d+)?/g);
            assert.equal(step[key],Number(pair[key==='before'?0:1]));
        }
        for(let i=1;i<steps.length;i++)if(steps[i-1].metric===steps[i].metric && steps[i-1].angle===steps[i].angle)
            assert.equal(steps[i-1].after,steps[i].before);
    }finally{await browser.close();}
});

test('Deleting the last room, cancelling setup and importing an exported room does not recreate the deleted entry',async()=>{
    const browser=await chromium.launch({args:['--allow-file-access-from-files']});
    try{
        const page=await newEnglishPage(browser),errors=[];
        page.on('pageerror',error=>errors.push(error.message));
        await createRoom(page);
        const original=await exportedProject(page),popup=page.getByRole('dialog'),projects=page.locator('#projects');
        await projectAction(page,'delete');
        await click(popup,labels.cancel);
        assert.equal(await projects.inputValue(),original.id);
        await projectAction(page,'delete');
        await click(popup,labels.delete);
        await popup.getByRole('button',{name:labels.startDefaultRoom}).waitFor();
        await page.keyboard.press('Escape');
        await page.locator('#empty-room').waitFor();
        assert.equal(await projects.locator('option').count(),0);
        assert.deepEqual(await page.evaluate(()=>JSON.parse(localStorage.getItem('effetune_room_tuning_projects'))),[]);
        const picker=page.waitForEvent('filechooser');
        await click(page,labels.import);
        await (await picker).setFiles({name:'room.json',mimeType:'application/json',buffer:Buffer.from(JSON.stringify(original))});
        await projects.waitFor();
        const imported=await exportedProject(page);
        assert.notEqual(imported.id,original.id);
        assert.deepEqual({...imported,id:original.id},original);
        await page.reload();
        await projects.waitFor();
        assert.equal(await projects.inputValue(),imported.id);
        assert.equal(await projects.locator('option').count(),1);
        assert.deepEqual(errors,[]);
    }finally{await browser.close();}
});

test('A failed save keeps the edited room open until switching can save it',async()=>{
    const browser=await chromium.launch({args:['--allow-file-access-from-files']});
    try{
        const page=await newEnglishPage(browser),projects=page.locator('#projects'),popup=page.getByRole('dialog');
        await createRoom(page);
        const original=await projects.inputValue();
        await projectAction(page,'duplicate');
        const copy=await projects.inputValue();
        await page.evaluate(async()=>{
            const {ProjectStore}=await import('./storage.js');
            const save=ProjectStore.prototype.save;
            ProjectStore.prototype.save=function(p){
                if(window.storageFull)throw new DOMException('Full','QuotaExceededError');
                return save.call(this,p);
            };
            window.storageFull=true;
        });
        await projectAction(page,'rename');
        await popup.getByRole('textbox').fill('Unsaved edit');
        await click(popup,labels.save);
        await projects.selectOption(original);
        assert.equal(await projects.inputValue(),copy);
        assert.ok((await page.locator('#status').innerText()).includes(labels.saveError));
        assert.equal((await exportedProject(page)).name,'Unsaved edit');
        await page.evaluate(()=>{window.storageFull=false;});
        await projects.selectOption(original);
        assert.equal(await projects.inputValue(),original);
        await projects.selectOption(copy);
        assert.equal((await exportedProject(page)).name,'Unsaved edit');
    }finally{await browser.close();}
});

test('Deleting a room skips unreadable projects and preserves their data when none can be opened',async()=>{
    const browser=await chromium.launch({args:['--allow-file-access-from-files']});
    try{
        const page=await newEnglishPage(browser),errors=[];
        page.on('pageerror',error=>errors.push(error.message));
        await createRoom(page);
        const projects=page.locator('#projects'),popup=page.getByRole('dialog');
        const original=await projects.inputValue();
        const missing=await page.evaluate(async()=>{
            const {ProjectStore}=await import('./storage.js');
            const store=new ProjectStore(),current=store.load(document.querySelector('#projects').value);
            const missing=store.duplicate(current,'Missing data');
            localStorage.removeItem('effetune_room_tuning_project_'+missing.id);
            store.duplicate(current,'Delete me');
            return missing.id;
        });
        await page.reload();
        await projects.locator('option:checked').filter({hasText:'Delete me'}).waitFor({state:'attached'});
        const remove=async()=>{
            await projectAction(page,'delete');
            await click(popup,labels.delete);
            assert.deepEqual(errors,[]);
        };
        await remove();
        assert.equal(await projects.inputValue(),original);
        await click(page.locator('#tabs'),labels.plan);
        await remove();
        assert.equal(await popup.isVisible(),false);
        assert.equal(await page.locator('#status').textContent(),labels.savedRoomError);
        await click(page,labels.newRoom);
        await popup.getByRole('button',{name:labels.startDefaultRoom}).click();
        assert.notEqual(await projects.inputValue(),original);
        assert.notEqual(await projects.inputValue(),missing);
        assert.equal(await projects.locator('option').count(),2);
        await click(page.locator('#tabs'),layoutTab);
        await page.locator('#primary-view-grid').selectOption('0.1');
        assert.deepEqual(errors,[]);
    }finally{await browser.close();}
});

test('Saved rooms with legacy presets open on startup and switch without losing their layouts',async()=>{
    const browser=await chromium.launch({args:['--allow-file-access-from-files']});
    try{
        const page=await newEnglishPage(browser),errors=[];
        page.on('pageerror',error=>errors.push(error.message));
        const legacy=createProject({name:'Office',width:6});
        legacy.optimization={preset:'imaging',symmetry:false};
        await page.addInitScript(project=>{
            localStorage.setItem('effetune_room_tuning_projects',JSON.stringify([{id:project.id,name:project.name}]));
            localStorage.setItem('effetune_room_tuning_project_'+project.id,JSON.stringify(project));
        },legacy);
        await page.goto(entry);
        const projects=page.locator('#projects');
        await projects.waitFor();
        assert.equal(await page.getByRole('dialog').isVisible(),false);
        assert.equal(await projects.inputValue(),legacy.id);
        await projectAction(page,'duplicate');
        const copy=await projects.inputValue();
        assert.notEqual(copy,legacy.id);
        await projects.selectOption(legacy.id);
        const opened=await exportedProject(page);
        assert.equal(opened.id,legacy.id);
        assert.deepEqual(opened.current,legacy.current);
        assert.equal(opened.optimization.symmetry,false);
        assert.equal(opened.optimization.weights.reflections,50);
        await projects.selectOption(copy);
        assert.equal((await exportedProject(page)).id,copy);
        assert.deepEqual(errors,[]);
    }finally{await browser.close();}
});

test('Escape and Close cancel room creation and explicit creation, copying and renaming use distinct names',async()=>{
    const browser=await chromium.launch({args:['--allow-file-access-from-files']});
    try{
        const page=await newEnglishPage(browser), popup=page.getByRole('dialog'), projects=page.locator('#projects');
        await page.goto(entry);await popup.waitFor();await page.keyboard.press('Escape');
        const errors=[];
        page.on('pageerror',error=>errors.push(error.message));
        assert.equal(await projects.locator('option').count(),0);
        assert.equal(await page.evaluate(()=>localStorage.getItem('effetune_room_tuning_projects')),null);
        await click(page,labels.newRoom);
        await click(popup,labels.close);
        assert.equal(await projects.locator('option').count(),0);
        await click(page,labels.newRoom);
        await click(popup,labels.startDefaultRoom);
        assert.equal(await projects.locator('option:checked').innerText(),'Listening room');
        assert.match(await page.locator('#status').innerText(),/Started with a default room/);
        await projectAction(page,'newRoom');
        assert.equal(await popup.getByLabel('Project name').inputValue(),'Listening room (2)');
        await page.keyboard.press('Escape');
        assert.equal(await projects.locator('option').count(),1);
        await projectAction(page,'newRoom');
        await click(popup,labels.next);
        await click(popup,labels.close);
        assert.equal(await projects.locator('option').count(),1);
        await projectAction(page,'newRoom');
        await popup.getByLabel('Project name').fill('Listening room');
        await completeRoomWizard(popup);
        await projectAction(page,'duplicate');
        assert.equal(await projects.locator('option:checked').innerText(),'Listening room (3)');
        await projectAction(page,'rename');
        await popup.getByRole('textbox').fill('Listening room');await click(popup,'Save');
        assert.deepEqual((await projects.locator('option[value^="project-"]').allTextContents()).sort(),
            ['Listening room','Listening room (2)','Listening room (3)']);
        const japanese=await browser.newPage({locale:'ja'}), context=japanese.context();
        const localizedGuide='https://effetune.frieve.com/docs/i18n/ja/room-tuning.html';
        await context.route(localizedGuide,route=>route.fulfill({contentType:'text/html',body:'<title>Guide</title>'}));
        await japanese.goto(entry);await japanese.locator('dialog .actions button').first().click();
        const opened=japanese.waitForEvent('popup');
        await japanese.locator('#metrics a').click();
        await (await opened).waitForURL(localizedGuide);
        assert.deepEqual(errors,[]);
    }finally{await browser.close();}
});

test('The first room wizard retains invalid geometry for correction and offers opening types when adding a wall opening',async()=>{
    const browser=await chromium.launch({args:['--allow-file-access-from-files']});
    try{
        const page=await newEnglishPage(browser), popup=page.getByRole('dialog'), errors=[];
        page.on('pageerror',error=>errors.push(error.message));
        await page.goto(entry);
        await popup.getByLabel('Project name').fill('Listening room with skylights');
        await popup.getByLabel(labels.roof).selectOption('hip');
        for(const [name,value] of [[labels.width,200],[labels.depth,800],[labels.lowHeight,330],[labels.highHeight,240]])
            await fillNumber(popup,name+' (cm)',value);
        const finish=()=>completeRoomWizard(popup);
        await finish();
        await popup.getByRole('alert').filter({hasText:/upper ceiling height must be greater than the lower ceiling height/i}).waitFor();
        assert.equal(await popup.getByLabel('Project name').inputValue(),'Listening room with skylights');
        assert.equal(Number(await popup.getByLabel('Width (cm)').inputValue()),200);
        assert.equal(await page.locator('#projects option').count(),0);
        await fillNumber(popup,labels.highHeight+' (cm)',390);
        await finish();
        const inspector=page.locator('#inspector');
        await click(page.locator('#tabs'),'Room');await inspector.locator('.object-list button').first().click();
        await inspector.getByLabel(labels.openingWall,{exact:true}).selectOption('wall0');
        await inspector.getByLabel('Add opening').selectOption('window');
        await inspector.getByRole('button',{name:'Add',exact:true}).last().click();
        assert.equal(await inspector.getByLabel('Type',{exact:true}).inputValue(),'window');
        assert.equal((await exportedProject(page)).room.openings.at(-1).type,'window');
        await inspector.locator('.object-list button').first().click();
        await inspector.getByLabel(labels.openingWall,{exact:true}).selectOption('wall2');
        await inspector.getByLabel('Add opening').selectOption('open');
        await inspector.getByRole('button',{name:'Add',exact:true}).last().click();
        await page.waitForFunction(({hint,next})=>{
            const status=document.querySelector('#status').textContent;
            return status.includes(hint) && status.includes(next);
        },{hint:labels.openHint,next:labels.nextCreatePlan});
        assert.deepEqual(errors,[]);
    }finally{await browser.close();}
});

test('New room wizard applies the selected unit, home construction, and wall distances to Current and Plan',async()=>{
    const browser=await chromium.launch({args:['--allow-file-access-from-files']});
    try{
        const page=await newEnglishPage(browser,{viewport:{width:1320,height:820}});
        await page.goto(entry);
        const popup=page.getByRole('dialog');
        await popup.getByLabel(labels.unit,{exact:true}).selectOption('in');
        await fillNumber(popup,labels.width+' (in)',160);
        await click(popup,labels.next);
        await click(popup,labels.next);
        await popup.getByLabel(labels.homeType,{exact:true}).selectOption('homeTimber');
        await click(popup,labels.next);
        await popup.getByRole('heading',{name:labels.wizardLeftSpeaker}).waitFor();
        await popup.getByRole('heading',{name:labels.mainSeat}).waitFor();
        await fillNumber(popup,labels.wallFront+' (in)',25);
        await fillNumber(popup,labels.wallBack+' (in)',48);
        await click(popup,labels.create);
        const project=await exportedProject(page),[room]=project.room.solids;
        assert.equal(project.unit,'in');
        assert.equal(project.room.construction,'light');
        assert.ok(Math.abs(Math.max(...room.vertices.map(vertex=>vertex.x))-160*.0254)<1e-6);
        assert.deepEqual(project.current,project.plan);
        const left=project.objects.find(object=>object.channel==='L'),right=project.objects.find(object=>object.channel==='R');
        const seat=project.objects.find(object=>object.type==='seat');
        const front=wallMeasurements(project,'current',left,['room/wall2'])[0].clearance;
        const back=wallMeasurements(project,'current',seat,['room/wall0'])[0].clearance;
        assert.ok(Math.abs(front-25*.0254)<.04);
        assert.ok(Math.abs(back-48*.0254)<.01);
        const [l,r,s]=[left,right,seat].map(object=>project.current[object.id]);
        assert.ok(Math.abs(l.x+r.x-2*s.x)<1e-6 && Math.abs(l.y-r.y)<1e-6);
    }finally{await browser.close();}
});

test('The wizard accepts independently offset speakers and the toolbar edits objects',async()=>{
    const browser=await chromium.launch({args:['--allow-file-access-from-files']});
    try{
        const page=await newEnglishPage(browser,{viewport:{width:1440,height:900}});
        await page.goto(entry);
        const popup=page.getByRole('dialog');
        for(let i=0;i<3;i++)await click(popup,labels.next);
        await popup.getByLabel(labels.symmetry).uncheck();
        await popup.getByRole('heading',{name:labels.wizardRightSpeaker}).waitFor();
        await fillNumber(popup.getByRole('region',{name:labels.wizardRightSpeaker}),labels.wallRight+' (cm)',45);
        await click(popup,labels.create);
        const project=await exportedProject(page);
        assert.equal(project.optimization.symmetry,false);
        assert.deepEqual(project.current,project.plan);
        const right=project.objects.find(o=>o.channel==='R');
        assert.ok(Math.abs(wallMeasurements(project,'current',right,['room/wall1'])[0].clearance-.45)<.001);
        await click(page.locator('#tabs'),layoutTab);
        const list=page.locator('#inspector .object-row'),count=await list.count();
        await list.locator('button:first-child').filter({hasText:labels.sofa}).first().click();
        assert.equal(await page.locator('#toolbar [data-command] svg').count(),8);
        assert.match(await page.locator('#primary-frame .plan-band').innerText(),new RegExp(labels.sameAsCurrent));
        assert.equal(await page.locator('#layout [data-layout=plan]').innerText(),labels.plan);
        await page.locator('#copy').click();
        await page.locator('#paste').click();
        assert.equal(await list.count(),count+1);
        await page.locator('#undo').click();
        assert.equal(await list.count(),count);
    }finally{await browser.close();}
});

test('Room wizard and speaker inspector align related fields at desktop and mobile widths', async () => {
    const browser = await chromium.launch({ args: ['--allow-file-access-from-files'] });
    try {
        for (const [width, height, actionHeight] of [[1680,26,26],[390,40,44]]) {
            const page = await newEnglishPage(browser, { viewport: { width, height: 820 }, hasTouch: width === 390 });
            await page.goto(entry);
            const wizard = page.getByRole('dialog');
            await wizard.waitFor();
            async function checkSelects(panel, labels) {
                const boxes = await Promise.all(labels.map(name => panel.getByLabel(name, { exact: true }).boundingBox()));
                const [first, second] = boxes;
                assert.equal(first.height, actionHeight);
                assert.deepEqual([first.x, first.width, first.height], [second.x, second.width, second.height], labels.join(' / '));
                if (width === 1680) assert.equal(first.width, 200);
                const bounds = await panel.boundingBox();
                assert.ok(first.x >= bounds.x && first.x + first.width <= bounds.x + bounds.width);
            }
            await checkSelects(wizard,[labels.roomType,labels.roof]);
            assert.equal((await wizard.getByRole('spinbutton').first().boundingBox()).height, height);
            const cancel = wizard.getByRole('button', { name: labels.startDefaultRoom, exact: true });
            assert.equal((await cancel.boundingBox()).height, actionHeight);
            await cancel.click();
            await click(page.locator('#tabs'),layoutTab);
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

test('Room Tuning shows matching control increments and retains typed precision after reopening', async () => {
    const browser = await chromium.launch({args: ['--allow-file-access-from-files']});
    try {
        const page = await newEnglishPage(browser);
        await createRoom(page);
        const tabs = page.locator('#tabs'), inspector = page.locator('#inspector');
        await click(tabs, labels.optimize);
        const objective = inspector.getByLabel(labels.preset, {exact: true});
        const weight = inspector.getByRole('slider', {name: labels.sweetSpotScore, exact: true});
        const values = page.locator('#metrics .metric > span:last-child');
        const before = await values.allTextContents();
        assert.match(before.at(-2), /^\d+ cm$/);
        await weight.press('End');
        await page.keyboard.press('ArrowLeft');
        await page.keyboard.press('ArrowLeft');
        assert.equal(await weight.inputValue(), '98');
        assert.equal(await objective.inputValue(), 'custom');
        await values.last().filter({hasNotText: before.at(-1)}).waitFor();
        assert.deepEqual((await values.allTextContents()).slice(0, -1), before.slice(0, -1));
        await objective.selectOption('imaging');
        assert.equal(await weight.inputValue(), '40');
        await page.locator('#undo').click();
        assert.equal(await weight.inputValue(), '98');

        await click(tabs,layoutTab);
        await click(inspector, '1. Speaker · Left');
        const tilt = 'Tilt (°)', position = 'X (cm)';
        const angle = inspector.getByRole('spinbutton', {name: tilt, exact: true});
        const slider = inspector.getByRole('slider', {name: tilt, exact: true});
        const x = inspector.getByRole('spinbutton', {name: position, exact: true});
        assert.equal(await angle.getAttribute('step'), '1');
        assert.equal(await slider.getAttribute('step'), '1');
        await fillNumber(inspector, tilt, -18.18);
        await fillNumber(inspector, position, 91.234);

        await page.reload();
        await click(tabs,layoutTab);
        await click(inspector, '1. Speaker · Left');
        assert.equal(await angle.inputValue(), '-18');
        assert.equal(await slider.inputValue(), '-18');
        assert.equal(await x.inputValue(), '91.2');
        const project = await exportedProject(page);
        const left = project.current[project.objects.find(o => o.channel === 'L').id];
        assert.equal(left.pitch, -18.18);
        assert.ok(Math.abs(left.x - 0.91234) < 1e-10);
        assert.equal(await x.getAttribute('step'), '0.1');

        await click(tabs, 'Room');
        const grid=page.locator('#primary-view-grid');
        await grid.selectOption('custom');
        await page.locator('#primary-view .rt-grid-custom input').fill('25.4');
        await page.locator('#primary-view .rt-grid-custom input').press('Tab');
        await inspector.getByLabel('Length unit', {exact: true}).selectOption('in');
        assert.equal(await page.locator('#primary-view .rt-grid-custom input').inputValue(),'10');
        assert.match(await page.locator('#primary-view .rt-grid-custom').innerText(),/in/);
        await click(inspector, 'Rebuild from template…');
        const popup = page.getByRole('dialog');
        const width = popup.getByRole('spinbutton', {name: 'Width (in)', exact: true});
        assert.equal(await width.getAttribute('step'), '0.1');
        assert.ok(await width.evaluate(input => input.checkValidity()));
        await fillNumber(popup, 'Width (in)', 7.87);
        await click(popup, 'Next');
        assert.ok(await popup.getByRole('heading', {name: /^1\/3/}).isVisible());
        await width.fill('150.123');
        await click(popup, 'Next');
        await popup.getByRole('heading', {name: /^2\/3/}).waitFor();
        await click(popup, 'Previous');
        assert.equal(await width.inputValue(), '150.1');
    } finally {
        await browser.close();
    }
});

test('Room Tuning updates results while a key is held and reports invalid geometry without losing the edit history', async () => {
    const browser=await chromium.launch({args:['--allow-file-access-from-files']});
    try{
        const page=await newEnglishPage(browser,{viewport:{width:1360,height:800}});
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
        await click(page.locator('#tabs'),layoutTab);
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
        await click(tabs,layoutTab);
        const objectRows=inspector.locator('.object-row button:first-child');
        await objectRows.nth(0).click();
        await objectRows.nth(1).click({modifiers:['Shift']});
        assert.equal(await page.locator('#overlay').inputValue(),'layout');
        await objectRows.nth(0).click();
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
            return [graphData('seatGraph',ds,opts).lines.find(l=>l.spread),graphData('reflectionGraph',ds,opts).lines[0].barLabels];
        });
        assert.deepEqual(data[0].low,[-3,-6]);assert.deepEqual(data[0].high,[2,8]);
        assert.deepEqual(data[1],['Back wall']);
    }finally{await browser.close();}
});

test('Room Tuning pairs a saved response with its seat and removes the overlay when the speaker moves', async () => {
    const browser = await chromium.launch({args:['--allow-file-access-from-files']});
    try {
        const page = await newEnglishPage(browser,{viewport:{width:1400,height:800}});
        await createRoom(page);
        const secondarySeat = await page.evaluate(async () => {
            const {ProjectStore}=await import('./storage.js');
            const {addObject,setActive}=await import('./model.js');
            const store=new ProjectStore(),project=store.loadFirstAvailable();
            const [secondarySeat]=addObject(project,'current','seat','seat');
            const [subwoofer]=addObject(project,'current','subwoofer');
            setActive(project,'plan',secondarySeat,false);
            setActive(project,'plan',subwoofer,false);
            store.save(project);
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
                tx.objectStore('measurements').put({id:'speaker-distortion',name:'Speaker distortion',speakerModel:{},
                    averageFrequencyResponse:response,points:[{pointId:1,frequencyResponse:response}],outputChannel:'left'});
                tx.objectStore('measurements').put({id:'with-ir',name:'With impulse',averageFrequencyResponse:response,
                    points:[{pointId:1,name:'Main point',frequencyResponse:response},
                        {pointId:2,name:'Rear point',frequencyResponse:response}],outputChannel:'left'});
                for(const [id,name] of [['short-decay','Insufficient decay'],['read-error','Unavailable impulse']]){
                    tx.objectStore('measurements').put({id,name,averageFrequencyResponse:response,
                        points:[{pointId:1,frequencyResponse:response}],outputChannel:'left'});
                }
                let seed=42;
                const impulse=Float32Array.from({length:48000},(_,i)=>{
                    seed=(Math.imul(seed,1664525)+1013904223)>>>0;
                    return (seed/2**31-1)*Math.exp(-i/2600);
                });
                tx.objectStore('impulseResponses').put({measurementId:'with-ir',pointId:1,sampleRate:48000,onsetIndex:0,data:impulse});
                const bass=Float32Array.from({length:96000},(_,i)=>
                    .4*impulse[i%impulse.length]*Math.exp(-i/9600)+
                    Math.cos(2*Math.PI*(20*2**(5/3))*i/48000)*Math.exp(-Math.log(1000)*i/48000));
                tx.objectStore('impulseResponses').put({measurementId:'with-ir',pointId:2,sampleRate:48000,onsetIndex:0,data:bass});
                const short=new Float32Array(4000);short[0]=1;
                tx.objectStore('impulseResponses').put({measurementId:'short-decay',pointId:1,sampleRate:48000,data:short});
                tx.oncomplete=resolve;tx.onerror=()=>reject(tx.error);
            });
            db.close();
            return secondarySeat;
        });
        await page.reload();
        const inspector=page.locator('#inspector');
        await click(page.locator('#tabs'),labels.plan);
        await inspector.getByRole('button',{name:labels.openMeasurement}).waitFor();
        await layoutMode(page,labels.plan).click();
        await click(inspector,labels.verify);
        const popup=page.getByRole('dialog');
        assert.equal(await popup.getByLabel(labels.measurement,{exact:true}).locator('option[value="speaker-distortion"]').count(),0);
        await click(popup,labels.showMicrophonePosition);
        assert.equal(await layoutMode(page,labels.current).getAttribute('aria-pressed'),'true');
        assert.ok((await page.locator('#status').innerText()).includes(labels.currentEditing));
        await activeTab(page,layoutTab).waitFor();
        await click(page.locator('#tabs'),labels.plan);
        const overlay=page.locator('#graph-controls').getByLabel(labels.measurementOverlay,{exact:true});
        await overlay.selectOption('measure:with-ir');
        await overlay.selectOption({label:labels.noMeasurementOverlay});
        await layoutMode(page,labels.plan).click();
        await click(inspector,labels.verify);
        await popup.getByLabel('Measurement',{exact:true}).selectOption('saved');
        await popup.getByLabel(labels.seat,{exact:true}).selectOption(secondarySeat);
        await page.evaluate(async()=>{
            const {Measurements}=await import('./measurement.js');
            const original=Measurements.prototype.data;
            window.readAssignment=Promise.withResolvers();
            Measurements.prototype.data=function(){
                Measurements.prototype.data=original;
                return window.readAssignment.promise;
            };
        });
        await click(popup,labels.assign);
        await popup.getByLabel('Source',{exact:true}).selectOption('L');
        await page.evaluate(()=>window.readAssignment.resolve({}));
        assert.equal(await popup.isVisible(),true);
        assert.equal(await popup.getByRole('button',{name:'Calibrate materials'}).isDisabled(),true);
        await click(popup,'Assign measurement');
        const legend=page.locator('#graph-host .graph-readout-legend');
        await page.waitForFunction(()=>!document.querySelector('#dialog').open || document.querySelector('#status').textContent.includes('could not'));
        assert.equal(await popup.isVisible(),false,await page.locator('#status').innerText());
        await page.waitForFunction(()=>document.querySelector('#status').textContent.startsWith('Ready'));
        assert.equal(await layoutMode(page,labels.current).getAttribute('aria-pressed'),'true');
        assert.equal(await page.locator('#graph-controls').getByLabel(labels.seat,{exact:true}).inputValue(),secondarySeat);
        assert.equal(await overlay.inputValue(),'assigned');
        assert.match(await legend.innerText(),/Measured.*Left at sofa/,await page.locator('#results').innerText());
        await legend.getByText(/Measured.*Left at sofa/).waitFor();
        assert.equal(await overlay.locator('option[value="measure:speaker-distortion"]').count(),0);
        await overlay.selectOption({label:'With impulse'});
        await legend.getByText(/Measured.*With impulse/).waitFor();
        await click(page.locator('#graph-tabs'),labels.reflectionGraph);
        await legend.getByText(/Measured.*Main point/).waitFor();
        assert.equal(await overlay.locator('option[value="measure:speaker-distortion"]').count(),0);
        await click(page.locator('#graph-tabs'),labels.reverb);
        await legend.getByText(/Measured.*Main point/).waitFor();
        await click(page.locator('#graph-tabs'),labels.decay);
        await page.locator('#graph-controls').getByLabel(labels.measurementOverlayPoint,{exact:true}).selectOption({label:'Rear point'});
        await legend.getByText(/Measured.*Rear point/).waitFor();
        await overlay.selectOption({label:'Left at sofa'});
        await page.getByText(labels.measurementOverlayNeedsIr,{exact:true}).waitFor();
        await click(page.locator('#graph-tabs'),labels.response);
        await overlay.selectOption({label:labels.noMeasurementOverlay});
        await legend.getByText(/Measured/).waitFor({state:'hidden'});
        await overlay.selectOption({label:labels.assignedMeasurementOverlay});
        await click(page.locator('#tabs'),layoutTab);
        await inspector.locator('.object-list button').first().click();
        await fillNumber(inspector,'X (cm)',65);
        await legend.getByText(/Measured.*Left at sofa/).waitFor({state:'hidden'});
        await page.locator('#undo').click();
        await legend.getByText(/Measured.*Left at sofa/).waitFor();
        await fillNumber(inspector,'Height (cm)',67.5);
        await legend.getByText(/Measured.*Left at sofa/).waitFor({state:'hidden'});
        await page.locator('#undo').click();
        await legend.getByText(/Measured.*Left at sofa/).waitFor();
        await click(page.locator('#tabs'),labels.plan);
        await page.evaluate(async()=>{
            const {RoomEngine}=await import('./engine.js'),{MeasurementStore}=await import('../../js/measurement-store/client.js');
            const calibrate=RoomEngine.prototype.calibrate,predict=RoomEngine.prototype.predict;
            RoomEngine.prototype.calibrate=async function(...args){
                window.calibrationReview=await calibrate.apply(this,args);
                return window.calibrationReview;
            };
            RoomEngine.prototype.predict=async function(project,layout,...options){
                const prediction=await predict.call(this,project,layout,...options);
                if(project.calibration && layout==='current' && prediction)window.calibratedBands=prediction.reverb;
                return prediction;
            };
            const read=MeasurementStore.prototype.getImpulseResponses;
            MeasurementStore.prototype.getImpulseResponses=function(id){
                return id==='read-error'?Promise.reject(new Error('Simulated impulse storage error')):read.call(this,id);
            };
        });
        await click(inspector,labels.verify);
        const microphone=popup.locator('p').filter({hasText:labels.microphonePosition});
        assert.match(await microphone.innerText(),/\d+(?:\.\d+)? cm/);
        await popup.getByLabel('Measurement',{exact:true}).selectOption('with-ir');
        await page.evaluate(async()=>{
            const {RoomEngine}=await import('./engine.js');
            const original=RoomEngine.prototype.calibrate;
            window.pendingCalibration=Promise.withResolvers();
            RoomEngine.prototype.calibrate=function(){
                RoomEngine.prototype.calibrate=original;
                return window.pendingCalibration.promise;
            };
        });
        await click(popup,labels.calibrate);
        await click(popup,labels.close);
        await page.evaluate(()=>window.pendingCalibration.resolve({absorption:[1],damping:[1]}));
        const unchanged=await exportedProject(page);
        assert.equal(unchanged.calibration,null);
        assert.deepEqual(unchanged.assignments.map(a=>[a.measurementId,a.source]),[['saved','L']]);
        await overlay.selectOption('measure:saved');
        await layoutMode(page,labels.plan).click();
        await click(inspector,labels.verify);
        await popup.getByLabel('Measurement',{exact:true}).selectOption('with-ir');
        await popup.getByLabel(labels.seat,{exact:true}).selectOption({index:0});
        await popup.getByLabel(labels.source,{exact:true}).selectOption('Sub');
        await click(popup,labels.calibrate);
        const result=popup.getByRole('table');
        await result.waitFor();
        assert.equal(await layoutMode(page,labels.current).getAttribute('aria-pressed'),'true');
        assert.equal(await overlay.inputValue(),'assigned');
        assert.equal(await page.locator('#graph-controls').getByLabel(labels.source,{exact:true}).inputValue(),'Sub');
        await legend.getByText(/Measured.*With impulse/).waitFor();
        const readings=await page.evaluate(async()=>{
            const {displayText}=await import('./display-values.js');
            const {before,measured}=window.calibrationReview,after=window.calibratedBands.map(band=>band.seconds);
            return before.map((first,i)=>[first,measured[i],after[i]].map(value=>Number.isFinite(value)?
                displayText('seconds',value)+' s':'—'));
        });
        assert.equal(readings.length,6);
        assert.ok(readings.some(row=>row[1]!=='—'));
        assert.deepEqual(await result.locator('tbody tr').evaluateAll(rows=>rows.map(row=>
            [...row.querySelectorAll('td')].map(cell=>cell.textContent))),readings);
        await popup.getByLabel(labels.measurement,{exact:true}).selectOption('short-decay');
        await click(popup,labels.calibrate);
        await popup.getByText(labels.calibrationDecayError,{exact:true}).waitFor();
        assert.equal(await result.isVisible(),false);
        assert.ok(await popup.getByRole('button',{name:labels.clearCalibration}).isEnabled());
        await popup.getByLabel(labels.measurement,{exact:true}).selectOption('read-error');
        await popup.getByText(labels.calibrationReadError,{exact:true}).waitFor();
        assert.equal(await popup.getByRole('button',{name:labels.calibrate,exact:true}).isDisabled(),true);
        await click(popup,labels.clearCalibration);
        assert.equal((await exportedProject(page)).calibration,null);
    } finally {await browser.close();}
});

test('removing excess absorption disables only the planned panel and preserves Current',async t=>{
    const browser=await chromium.launch({args:['--allow-file-access-from-files']});
    t.after(()=>browser.close());
    const page=await newEnglishPage(browser);
    await createRoom(page);
    const p=createProject({name:'Short decay'});
    for(const o of p.objects)o.mobility='fixed';
    const [id]=addObject(p,'current','panel');
    Object.assign(p.objects.find(o=>o.id===id),{width:3.6,height:2.4});
    p.current[id].v=p.plan[id].v=0.05;
    p.calibration={absorption:Array(6).fill(2),damping:1};
    for(const key of Object.keys(p.optimization.weights))p.optimization.weights[key]=key==='reverb'?100:0;
    await importProject(page,p);
    await click(page.locator('#tabs'),labels.optimize);
    await click(page.locator('#inspector'),labels.run);
    const removal=page.locator('#inspector article').filter({hasText:labels.remove}).filter({hasText:labels.panel});
    assert.ok(!(await removal.innerText()).includes(labels.effortMove));
    await click(removal,labels.apply);
    const result=await exportedProject(page);
    assert.deepEqual(result.current[id],p.current[id]);
    assert.deepEqual(result.plan[id],{...p.plan[id],off:true});
    assert.equal(result.objects.length,p.objects.length);
});

test('Treatment cards refresh after a Plan edit and apply the displayed cumulative result', async () => {
    const browser=await chromium.launch({args:['--allow-file-access-from-files']});
    try{
        const page=await newEnglishPage(browser);
        await createRoom(page);
        await page.evaluate(async()=>{
            const {RoomEngine}=await import('./engine.js'),{addObject}=await import('./model.js');
            const recommendations=project=>{
                project=structuredClone(project);
                const treatments=['panel','rug'].map(type=>{
                    const [id]=addObject(project,'plan',type);
                    return {object:project.objects.find(o=>o.id===id),placement:project.plan[id],score:70,physical:{}};
                });
                return {treatments,returns:[60,65,70],absorptionShortfall:18.2};
            };
            RoomEngine.prototype.optimize=async project=>{
                const placements=Object.fromEntries(project.objects.filter(o=>o.type==='speaker').map(o=>[o.id,
                    {...project.plan[o.id],x:project.plan[o.id].x+(o.channel==='L'?-.10:.10)}]));
                return {candidates:[{placements,physical:{},robust:true,score:60}],relaxations:[],...recommendations(project)};
            };
            RoomEngine.prototype.treatments=async project=>{
                if(++window.treatmentRefreshes===1)return new Promise((resolve,reject)=>{
                    window.rejectTreatment=()=>reject(new Error('Test treatment calculation failed'));
                });
                return {...recommendations(project),absorptionShortfall:4.5};
            };
            window.treatmentRefreshes=0;
        });
        const tabs=page.locator('#tabs'),inspector=page.locator('#inspector');
        await click(tabs,labels.optimize);await click(inspector,labels.run);
        const rug=inspector.locator('article').filter({has:page.getByRole('heading',{name:'Rug',exact:true})})
            .getByRole('button',{name:labels.applyThroughStep,exact:true});
        await rug.waitFor();
        const deficit=inspector.getByText(/Additional absorption needed/);
        assert.equal(await deficit.innerText(),labels.absorptionPanelCount.replace('{count}','27'));
        await layoutMode(page,labels.plan).click();await click(tabs,layoutTab);
        await inspector.locator('.object-list button').first().click();
        await fillNumber(inspector,'X (cm)',80);
        await click(tabs,'Optimize');await page.waitForFunction(()=>typeof window.rejectTreatment==='function');
        assert.equal(await deficit.count(),0);
        await page.evaluate(()=>window.rejectTreatment());
        await page.waitForFunction(()=>document.querySelector('#status').textContent.includes('could not be calculated'));
        assert.equal(await deficit.count(),0);
        await click(tabs,layoutTab);await fillNumber(inspector,'X (cm)',81);
        await click(tabs,'Optimize');await rug.waitFor();
        assert.equal(await deficit.innerText(),labels.absorptionPanelCount.replace('{count}','7'));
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
        const page=await newEnglishPage(browser,{viewport:{width:1320,height:800}});await createRoom(page);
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
        await layoutMode(page,labels.plan).click();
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
        await page.evaluate(()=>window.finishPlacementRescore([]));
        await page.waitForFunction(()=>document.querySelector('#status').textContent.includes('No better placement was found.'));
        assert.deepEqual((await exportedProject(page)).plan,edited.plan);
        await activeTab(page,layoutTab).waitFor();
        await click(tabs,'Optimize');
        assert.equal(await inspector.getByRole('heading',{name:/^Candidate \d+/}).count(),0);

        await click(tabs,layoutTab);
        await page.locator('#recommend').click();
        await page.waitForFunction(()=>window.placementSearches===2);
        await fillNumber(inspector,'Y (cm)',editedY+1);
        await page.evaluate(()=>window.finishPlacementSearch());
        await page.waitForFunction(()=>window.placementRescores===2);
        await fillNumber(inspector,'Y (cm)',editedY+2);
        await page.waitForFunction(()=>window.placementRescores===3);
        assert.match(await page.locator('#status').innerText(),/^Finding recommendations/);
        await page.evaluate(()=>window.finishPlacementRescore([2]));
        await activeTab(page,labels.plan).waitFor();
        const applied=await exportedProject(page);
        for(const {id} of edited.objects.filter(o=>o.type==='speaker')){
            assert.equal(applied.plan[id].y,edited.plan[id].y+.06);
        }
    }finally{await browser.close();}
});

test('Room Tuning can finish or skip coordinated moves and discard an invalid or unavailable Plan',async()=>{
    const browser=await chromium.launch({args:['--allow-file-access-from-files']});
    try{
        const page=await newEnglishPage(browser,{viewport:{width:1320,height:800}});await createRoom(page);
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
        await importProject(page,swap);await click(tabs,labels.plan);
        await inspector.getByText('Carry out these changes together.').waitFor();
        assert.equal(await inspector.locator('article').count(),1);
        await page.evaluate(()=>{
            const dash=CanvasRenderingContext2D.prototype.setLineDash;
            window.stepOutlineCount=0;
            CanvasRenderingContext2D.prototype.setLineDash=function(pattern){
                if(this.canvas.closest('#primary-view') && pattern.join(',')==='4,3')window.stepOutlineCount++;
                return dash.call(this,pattern);
            };
        });
        const preview=inspector.getByRole('button',{name:labels.showStep,exact:true});
        await preview.click();
        assert.equal(await preview.getAttribute('aria-pressed'),'true');
        await page.waitForFunction(()=>window.stepOutlineCount>=2);
        await preview.click();
        assert.equal(await preview.getAttribute('aria-pressed'),'false');
        await click(inspector,labels.stepCancel);await inspector.getByText(labels.noSteps).waitFor();
        await page.locator('#undo').click();await click(inspector,labels.done);
        await inspector.getByText(labels.noSteps).waitFor();
        const final=await exportedProject(page);
        assert.deepEqual(final.current,swap.plan);
        const left=swap.objects.find(o=>o.channel==='L');
        swap.plan[left.id].x=-1;swap.name='Invalid destination';
        await importProject(page,swap);await click(tabs,labels.plan);
        await inspector.getByText('Move the speaker or subwoofer into the listening space.').waitFor();
        await click(inspector,labels.discard);await inspector.getByText(labels.noSteps).waitFor();
        await page.evaluate(async()=>{const {RoomEngine}=await import('./engine.js');RoomEngine.prototype.actions=async()=>[];});
        swap.plan[left.id].x=2.8;swap.name='Unavailable sequence';await importProject(page,swap);
        await click(tabs,labels.plan);await inspector.getByText(labels.stepsUnavailable).waitFor();
        await click(inspector,labels.discard);
        await inspector.getByText(labels.noSteps).waitFor();
    }finally{await browser.close();}
});

test('Movement limits apply to every member of the sofa and stereo units and changing a trap remounts it',async()=>{
    const browser=await chromium.launch({args:['--allow-file-access-from-files']});
    try{
        const page=await newEnglishPage(browser);await createRoom(page);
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
        await click(inspector,labels.run);await inspector.getByRole('button',{name:/Movement → Free/}).click();
        await click(tabs,layoutTab);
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

test('Hovering room and object rows locates each item in both views without changing the selection',async t=>{
    // Repeated pixel reads can switch the canvas from GPU to CPU rasterization mid-comparison.
    const browser=await chromium.launch({args:['--allow-file-access-from-files','--disable-accelerated-2d-canvas']});
    t.after(()=>browser.close());
    const page=await newEnglishPage(browser,{viewport:{width:1500,height:920}}),errors=[];
    page.on('pageerror',error=>errors.push(error.message));
    await createRoom(page);
    await importProject(page,createProject({name:'Two rooms',connected:true}));
    await page.locator('#overlay').selectOption('layout');
    const tabs=page.locator('#tabs'),list=page.locator('#inspector .object-list');
    const items=list.locator('button:not(.object-toggle)'),views=page.locator('#views .rt-overlay');
    assert.equal(await page.locator('#secondary-kind').inputValue(),'3d');
    // Compare the positions of the changed pixels for the two speakers and the two rooms.
    const highlightX=(reset=false)=>views.evaluateAll((canvases,reset)=>canvases.map(canvas=>{
        const {width,height}=canvas;
        const pixels=new Uint32Array(canvas.getContext('2d').getImageData(0,0,width,height).data.buffer);
        if(reset)canvas.beforeHover=pixels;
        let sum=0,count=0;
        for(let i=0;i<pixels.length;i++)if(pixels[i]!==canvas.beforeHover[i]){sum+=i%width;count++;}
        return count?sum/count:null;
    }),reset);
    for(const tab of [layoutTab,labels.room]){
        await click(tabs,tab);
        await highlightX(true);
        await items.first().hover();
        const left=await highlightX();
        await items.nth(1).hover();
        const right=await highlightX();
        assert.ok(left.every((x,i)=>x!==null && x<right[i]),tab);
        assert.equal(await list.locator('.active').count(),0);
        await tabs.hover();
        assert.deepEqual(await highlightX(),[null,null]);
        await items.first().click();
        await items.nth(1).hover();
        assert.deepEqual(await list.locator('.active').allTextContents(),[await items.first().textContent()]);
    }
    // A hidden secondary view still has the previous tab's scene.
    await click(tabs,layoutTab);
    await page.locator('#two-views').click();
    await click(tabs,labels.room);
    await items.nth(1).hover();
    assert.deepEqual(errors,[]);
});

test('Hovering a reflection bar highlights its path in the floor plan and 3D until the pointer leaves',async t=>{
    const browser=await chromium.launch({args:['--allow-file-access-from-files']});
    t.after(()=>browser.close());
    const page=await newEnglishPage(browser,{viewport:{width:1500,height:920},deviceScaleFactor:1.5});
    await createRoom(page);
    await page.evaluate(async()=>{
        const {Dashboard}=await import('./dashboard.js'),render=Dashboard.prototype.render;
        Dashboard.prototype.render=function(){
            window.dashboard=this;
            return render.call(this);
        };
    });
    await page.locator('#overlay').selectOption('reflections');
    await click(page.locator('#graph-tabs'),labels.reflectionGraph);
    const {x,top,delay,types}=await page.evaluate(()=>{
        const {page,graph}=window.dashboard;
        const reflections=page.visiblePrediction().reflections;
        const floor=reflections.filter(r=>r.faceId==='room/floor');
        // Equal delays within one channel must still identify the face drawn on top.
        const ceiling=reflections.find(r=>r.source==='L' && r.faceId==='room/roof0');
        ceiling.delayMs=floor[0].delayMs;
        page.visiblePrediction().reflections=[ceiling,...reflections.filter(r=>r!==ceiling)];
        window.dashboard.render();
        // The symmetric speakers have the same delay, but their bars are drawn four pixels apart.
        const {x,y}=graph.transforms;
        for(const view of page.views){
            const ctx=view.context,lineTo=ctx.lineTo,clearRect=ctx.clearRect;
            const points=floor.map(r=>({...view.projection.project(r.point),source:r.source}));
            ctx.clearRect=function(...args){view.highlighted=[];clearRect.apply(this,args);};
            ctx.lineTo=function(x,y){
                const point=points.find(p=>p.x===x && p.y===y);
                if(point && this.lineWidth>2)view.highlighted.push(point.source);
                lineTo.call(this,x,y);
            };
        }
        const {delayMs,levelDb}=floor[0];
        return {x:x(delayMs),top:y(levelDb),delay:delayMs.toFixed(2)+' ms',types:page.views.map(v=>v.type)};
    });
    assert.deepEqual(types,['plan','3d']);
    const graph=page.locator('#graph-host canvas');
    const highlighted=()=>page.evaluate(()=>window.dashboard.page.views.map(v=>v.highlighted));
    await graph.hover({position:{x:x-2,y:top+30}});
    assert.deepEqual(await highlighted(),[['L'],['L']]);
    const leftRow=page.locator('#graph-host .graph-readout-legend .graph-readout-row').filter({hasText:labels.L});
    await leftRow.filter({hasText:/Floor · .* dB/}).waitFor();
    await graph.hover({position:{x:x+2,y:top+30}});
    assert.deepEqual(await highlighted(),[['R'],['R']]);
    assert.equal(await page.locator('#graph-host .graph-readout-active .graph-readout-legend .graph-readout-cursor').textContent(),delay);
    await graph.hover({position:{x:x+2,y:top-20}});
    assert.deepEqual(await highlighted(),[[],[]]);
    await graph.hover({position:{x:x-2,y:top+30}});
    await page.locator('#graph-tabs').hover();
    assert.deepEqual(await highlighted(),[[],[]]);
});

test('Each map legend follows the active map scale, including the placement zero crossing',async()=>{
    const browser=await chromium.launch({args:['--allow-file-access-from-files']});
    try{
        const page=await newEnglishPage(browser,{viewport:{width:1320,height:820}});await createRoom(page);
        await page.evaluate(async()=>{
            const {RoomEngine}=await import('./engine.js'),{mapGradient}=await import('./view-drawing.js');
            const {Dashboard}=await import('./dashboard.js'),render=Dashboard.prototype.render;
            const runMap=RoomEngine.prototype.map,ranges={placement:[-3,9],seats:[1,6]};
            RoomEngine.prototype.map=async function(project,layout,options) {
                if(options.kind==='pressure'){
                    const result=await runMap.call(this,project,layout,options);
                    if(result){
                        window.lastModeMap=options.modeIndex;
                        ranges.pressure=[result.min,result.max];
                    }
                    return result;
                }
                const [min,max]=ranges[options.kind];
                return {rows:2,columns:2,values:[min,min,max,max],min,max};
            };
            Dashboard.prototype.render=function (...args) {
                const result=render.apply(this,args);
                window.graphs={view:this.graph,mode:this.mode};
                return result;
            };
            window.legendMatches=kind=>{
                if(!ranges[kind])return false;
                const expected=document.createElement('span');expected.style.background=mapGradient(kind,...ranges[kind]);
                return document.querySelector('#map-legend .map-scale')?.style.background===expected.style.background;
            };
        });
        const inspector=page.locator('#inspector');await click(page.locator('#tabs'),layoutTab);
        await inspector.locator('.object-list button').first().click();
        await page.waitForFunction(()=>window.legendMatches('placement'));
        assert.equal(await page.locator('#map-legend .map-min').innerText(),'-3');
        assert.equal(await page.locator('#map-legend .map-max').innerText(),'9');
        assert.match(await page.locator('#map-legend .map-scale').getAttribute('style'),/25%/);
        await inspector.getByLabel('Add',{exact:true}).selectOption('seat:seat');await click(inspector,'Add');
        const tabs=page.locator('#graph-tabs');await click(tabs,'Seats');
        await page.waitForFunction(()=>window.legendMatches('seats'));
        for(const mobile of [false,true]){
            if(mobile){
                await page.setViewportSize({width:390,height:844});
                await click(page.locator('#tabs'),'Graphs');
            }
            await click(tabs,'Bass decay');
            const overlay=page.locator('#overlay'),mode=page.locator('#graph-controls select');
            await overlay.selectOption('reflections');
            await mode.selectOption({index:1});
            const first=await mode.inputValue();
            await page.waitForFunction(index=>window.legendMatches('pressure') && window.lastModeMap===Number(index) &&
                window.graphs.mode===Number(index),first);
            assert.equal(await overlay.inputValue(),'pressure');
            assert.match(await mode.locator('option:checked').innerText(),/\d+(?:\.\d+)? Hz\s+.*[A-G][♯#♭b]?\d/);
            assert.match(await page.locator('#map-legend').innerText(),/seat.*dB/is);
            const next=await mode.locator('option').nth(3).evaluate(option=>({index:Number(option.value),
                frequency:Number.parseFloat(option.textContent)}));
            const point=await page.evaluate(frequency=>({x:window.graphs.view.transforms.x(frequency),y:15}),next.frequency);
            await page.locator('#graph-host canvas').click({position:point});
            await page.waitForFunction(index=>window.lastModeMap===index && window.graphs.mode===index,next.index);
            assert.equal(await overlay.inputValue(),'pressure');
            assert.equal(Number(await mode.inputValue()),next.index);
        }
    }finally{await browser.close();}
});

test('The placement legend explains missing cells, preserves the selected map, and controls mesh density',async()=>{
    const browser=await chromium.launch({args:['--allow-file-access-from-files','--disable-webgl']});
    try{
        const page=await newEnglishPage(browser,{viewport:{width:1320,height:820}});await createRoom(page);
        await page.evaluate(async()=>{
            const {RoomEngine}=await import('./engine.js');
            const {RoomView}=await import('./views.js'),setResults=RoomView.prototype.setResults;
            const stroke=CanvasRenderingContext2D.prototype.setLineDash,drawText=CanvasRenderingContext2D.prototype.fillText;
            const rect=CanvasRenderingContext2D.prototype.strokeRect;
            window.placementMapOptions=[];
            window.placementDraw={dash:false,star:false};
            RoomView.prototype.setResults=function (...args) {
                const result=setResults.apply(this,args);
                if(this.primary && this.type==='plan'){
                    const pick=predicate=>this.scene.entries.find(e=>predicate(e.object));
                    const [left,right,seat]=[pick(o=>o.channel==='L'),pick(o=>o.channel==='R'),pick(o=>o.type==='seat')]
                        .map(e=>this.projection.project(e.center));
                    window.placementDraw.oriented=left.x<right.x && left.y<seat.y && right.y<seat.y;
                }
                return result;
            };
            RoomEngine.prototype.map=async(project,layout,{kind,id,origin,fine})=>{
                if(kind!=='placement')return null;
                const object=project.objects.find(o=>o.id===id);
                window.placementMapOptions.push({type:object.type,fine});
                return {rows:2,columns:2,values:[-3,9,NaN,0],min:-3,max:9,best:object.type==='seat'?null:origin,
                    symmetric:object.type==='speaker',outside:new Uint8Array([2]),solidMap:false,
                    movementOrigin:object.mobility==='limited'?project[layout][id]:null};
            };
            CanvasRenderingContext2D.prototype.setLineDash=function(pattern){
                if(this.canvas.closest('#primary-view') && pattern.join(',')==='2,3')window.placementDraw.dash=true;
                return stroke.call(this,pattern);
            };
            CanvasRenderingContext2D.prototype.fillText=function(text,...args){
                if(this.canvas.closest('#primary-view') && text==='★')window.placementDraw.star=true;
                return drawText.call(this,text,...args);
            };
            CanvasRenderingContext2D.prototype.strokeRect=function(x,y,width,height){
                if(this.canvas.closest('#primary-view') && width>50 && height>15)window.placementDraw.frame=true;
                return rect.call(this,x,y,width,height);
            };
        });
        const inspector=page.locator('#inspector'),overlay=page.locator('#overlay');
        const legend=page.locator('#primary-frame #map-legend');
        const mesh=page.locator('#primary-view').getByLabel(labels.mapMesh,{exact:true});
        const viewSize=()=>page.locator('#primary-view .rt-overlay').evaluate(canvas=>{
            const {width,height}=canvas.getBoundingClientRect();
            return {width,height};
        });
        const desktopSize=await viewSize();
        await overlay.selectOption('placement');
        await legend.getByText(labels.mapSelectObject,{exact:true}).waitFor();
        assert.equal(await mesh.isVisible(),false);
        assert.deepEqual(await viewSize(),desktopSize);
        await click(page.locator('#tabs'),layoutTab);
        await inspector.locator('.object-list button').first().click();
        await legend.getByText(labels.mapSymmetric,{exact:true}).waitFor();
        assert.deepEqual(await viewSize(),desktopSize);
        assert.equal(await overlay.inputValue(),'placement');
        assert.match(await legend.innerText(),/★/);
        assert.ok(await legend.getByText(labels.mapOutsideRange,{exact:true}).isVisible());
        assert.ok(await page.evaluate(()=>window.placementDraw.oriented));
        await page.evaluate(()=>{window.placementDraw.frame=false;});
        const selectObject=i=>inspector.locator('.object-row button:first-child').nth(i);
        await selectObject(1).click({modifiers:['Shift']});
        await page.waitForFunction(()=>window.placementDraw.frame);
        const snap=page.locator('#primary-view').getByLabel(labels['view.grid'],{exact:true});
        const [snapBounds,meshBounds]=await Promise.all([snap.boundingBox(),mesh.boundingBox()]);
        assert.ok(meshBounds.x>=snapBounds.x+snapBounds.width);
        assert.equal(await legend.locator('select').count(),0);
        await mesh.selectOption('mapFine');
        await page.waitForFunction(()=>window.placementMapOptions.at(-1)?.fine);
        await page.waitForFunction(()=>window.placementDraw.star && window.placementDraw.dash);
        await page.setViewportSize({width:390,height:844});
        await page.locator('body.layout-mobile').waitFor();
        const mobileSize=await viewSize();
        await inspector.locator('.object-row button:first-child').last().click();
        await page.waitForFunction(()=>window.placementMapOptions.at(-1)?.type==='seat');
        await mesh.waitFor();
        assert.equal(await overlay.inputValue(),'placement');
        assert.equal(await mesh.inputValue(),'mapFine');
        await mesh.scrollIntoViewIfNeeded();
        assert.ok(await mesh.evaluate(control=>{
            const r=control.getBoundingClientRect();
            return document.elementFromPoint(r.x+r.width/2,r.y+r.height/2)===control;
        }));
        assert.doesNotMatch(await legend.innerText(),/★/);
        assert.deepEqual(await viewSize(),mobileSize);
        await overlay.selectOption('layout');
        await legend.waitFor({state:'hidden'});
        assert.deepEqual(await viewSize(),mobileSize);
        assert.ok(await page.evaluate(()=>window.placementDraw.oriented));
    }finally{await browser.close();}
});

test('Feature pages suppress ordinary text selection and preserve editable text fields',async()=>{
    const browser=await chromium.launch({args:['--allow-file-access-from-files']});
    try{
        const page=await browser.newPage();
        for(const [file,ordinary,editable] of [
            ['effetune.html','#effectsTab','#effectSearchInput'],
            ['features/measurement/measurement.html','.parameter-label-text','#measurementName'],
            ['features/room-tuning/room-tuning.html','h1','#dialog input[type="text"]'],
            ['remote.html','.remote-status','#effectSearchInput'],
        ]){
            await page.goto(new URL('../../'+file,import.meta.url).href);
            const body=()=>page.evaluate(()=>getComputedStyle(document.body).userSelect);
            const style=selector=>page.locator(selector).first().evaluate(el=>getComputedStyle(el).userSelect);
            assert.equal(await body(),'none',file);
            assert.ok(['auto','none'].includes(await style(ordinary)),file);
            assert.equal(await style(editable),'text',file);
            assert.equal(await page.evaluate(()=>{
                const input=document.createElement('span');
                input.contentEditable='true';
                document.body.append(input);
                const selection=getComputedStyle(input).userSelect;
                input.remove();
                return selection;
            }),'text',file);
        }
    }finally{await browser.close();}
});
