import { initI18n, t } from '../measurement/i18n.js';
import { returnToEffeTune, takeFeatureContext } from '../measurement/return-to-effetune.js';
import { installAndroidFileDownloads } from '../../js/android/file-downloads.js';
import { measurementRecordId } from '../../js/measurement-store/client.js';
import { createProject, RoomSession, setPlacement, seatsOnSofa } from './model.js';
import { ProjectStore } from './storage.js';
import { RoomView, disabledCommands, hasWebGL } from './views.js';
import { mapGradient, renderPlanImage } from './view-drawing.js';
import { RoomEngine, optimizationKey } from './engine.js';
import { actions, button, byId, check, choices, dialog, element, infoTip, label, lengthField, number, objectName, select, setTabs, wizard } from './controls.js';
import { layoutPanel, mobilityControls, roomPanel, updateUnitConstraint } from './inspectors.js';
import { absorptionShortfallText, actionDetails, candidateMoves, completionHistory, measure, physicalSummary, planActions, planPanel, sameLayouts, stepLines, treatmentDetails } from './plan-panel.js';
import { copyGraphImage } from '../measurement/ui/graph-image-copy.js';
import { Measurements } from './measurement.js';
import { Dashboard } from './dashboard.js';
import { graphData, RoomGraph } from './graphs.js';
import { displayDelta, displayText } from './display-values.js';
import { activeObjects, isActive, mainSeat } from './placement.js';
import { absorptionShortfall } from './acoustics.js';
import { displacesAir } from './materials.js';
import { METRICS, METRIC_LABELS, WEIGHT_PRESETS } from './prediction.js';
import { countSteps } from './search.js';

const mobile=()=>document.body.classList.contains('layout-mobile');
const nextFrame=()=>new Promise(resolve=>requestAnimationFrame(resolve));
const clone=data=>structuredClone(data);

class RoomPage {
    constructor(){
        this.store=new ProjectStore();this.measurements=new Measurements();this.engine=new RoomEngine();
        this.views=[];this.types=['plan',hasWebGL()?'3d':'front'];this.secondary=true;
        this.results={};this.epoch=0;this.mapEpoch=0;this.previewEpoch=0;this.optimizeEpoch=0;
        this.overlay='layout';this.overlayManual=false;this.mapFine=false;this.busy=false;this.reported='';
        this.graph=new Dashboard(this);
        this.menuActions=['newRoom','duplicate','rename','delete','export','worksheetExport','import'];
    }
    async start() {
        this.bind();
        const request=takeFeatureContext('room-tuning');
        const saved=(request&&this.store.load(request.projectId))||this.store.loadFirstAvailable();
        document.body.hidden=false;
        this.open(saved);
        try{
            await this.measurements.open();
            const session=this.session;
            if(!session)return;
            const ids=[...new Set(session.project.assignments.map(a=>a.measurementId))];
            await Promise.all(ids.map(id=>this.measurements.data(id)));
            if(session!==this.session)return;
            this.renderPanel();this.graph.render();
            if(request?.measurementId && saved?.id===request.projectId){
                await this.openingPrediction;
                const entry=this.measurements.list.find(item=>measurementRecordId(item.id)===request.measurementId);
                if(session===this.session && entry)this.showMeasurement({measurementId:entry.id});
            }
        }catch(e){console.warn('Measurement store unavailable',e);}
    }
    createRoom() {
        const name=this.store.uniqueName(label('untitled'));
        wizard(null,options=>{
            this.open(createProject({...options,name:this.store.uniqueName(options?.name.trim() || name)}),true);
            if(!options)this.report('startedDefaultRoom');
        },{name,first:!this.session});
    }
    report(key,error){
        if(key==='calculationError' && error?.code==='roomMemory')key='roomMemory';
        if(error)console.error('Room Tuning:',key,error);
        this.reported=key;this.status();
    }
    status(){
        if(!this.session){
            byId('status').textContent=this.reported?label(this.reported):'';
            byId('next-step').hidden=byId('progress').hidden=byId('cancel-work').hidden=true;
            return;
        }
        const room=this.session.project.room;
        const placements=this.session?.project[this.session.layout];
        const hint=this.reported || this.visiblePrediction()?.invalidReason || (placements&&Object.values(placements).some(p=>p.detached)?'detachedHint':
            room?.openings.some(o=>o.type==='open')?'openHint':'');
        const activity=this.busy||(this.calculating?'computing':'ready');
        const next=byId('next-step'),p=this.session?.project;
        next.hidden=true;
        const hints=[label(activity),hint&&label(hint)].filter(Boolean);
        if(p && !this.busy && !this.calculating){
            const objects=activeObjects(p,'current');
            const valid=this.results.current&&!this.results.current.invalidReason&&!this.results.plan?.invalidReason&&!this.predictionError;
            if(!objects.some(o=>o.type==='speaker')||!objects.some(o=>o.type==='seat')){
                if(hint!=='noSpeaker'&&hint!=='noSeat')hints.push(label('nextAddObjects'));
            }else if(valid){
                if(sameLayouts(p)){
                    hints.push(label('nextCreatePlan'));
                }else{
                    if(this.stepCountEpoch!==this.epoch){
                        this.stepCountEpoch=this.epoch;this.stepCount=countSteps(p);
                    }
                    const count=this.steps?.length??this.stepCount;
                    next.textContent=label('remainingSteps',{count});next.hidden=!count;
                }
            }
        }
        byId('status').textContent=hints.join(' · ');
        const progress=byId('progress');progress.hidden=!this.calculating&&!this.busy;
        const ratio=this.busy?this.searchProgress:this.workProgress;
        if(Number.isFinite(ratio))progress.value=ratio;else progress.removeAttribute('value');
        byId('cancel-work').hidden=!this.busy;
    }
    dirty(){this.pendingSave=true;clearTimeout(this.saveTimer);this.saveTimer=setTimeout(()=>this.flush(),240);}
    flush(){
        clearTimeout(this.saveTimer);if(!this.pendingSave)return true;
        try{this.store.save(this.session.project);this.pendingSave=false;this.projectMenu();}
        catch(e){this.report('saveError',e);}
        return !this.pendingSave;
    }
    open(p,save=false) {
        this.epoch++;this.mapEpoch++;this.previewEpoch++;this.optimizeEpoch++;
        clearTimeout(this.computeTimer);this.computeTimer=null;this.queuedPreview=false;
        this.calculating=false;this.dragging=false;
        this.previewEngine?.dispose();this.previewEngine=null;
        this.engine.dispose();this.engine=new RoomEngine();
        this.views.forEach(view=>view.dispose());this.views=[];
        this.results={};this.steps=null;this.stepsEpoch=null;this.searchResult=null;this.searchKey=null;this.busy=false;
        this.searchIds=[];this.compositeKey=null;this.searchRefresh=null;this.refreshingCandidates=false;
        this.calibrationReadout=null;
        this.preview=null;this.previewPrediction=null;this.previewedCandidate=null;this.pinnedCandidate=null;this.hoveredCandidate=null;
        this.map=null;this.mapperKey=null;this.reported='';
        this.graph.mode=null;this.graph.comparison='byLayout';this.setPressureOverlay(false);
        const clipboard=this.session?.clipboard||[];
        this.unsubscribe?.();
        document.querySelector('main').hidden=byId('projects').hidden=byId('project-actions').hidden=!p;
        byId('empty-room').hidden=Boolean(p);
        if(!p){
            this.session=null;
            byId('projects').replaceChildren();
            if(this.store.list().length)this.report('savedRoomError');
            else {this.status();this.createRoom();}
            return;
        }
        this.session=new RoomSession(p);this.session.clipboard=clipboard;this.predictionError=false;
        this.activeView=0;
        this.unsubscribe=this.session.subscribe((s,reason)=>this.changed(reason));
        this.views=['primary-view','secondary-view'].map((id,i)=>new RoomView(byId(id),this.session,{
            type:this.types[i],primary:i===0,t:label,onViewChange:()=>this.scheduleMap(),
            onMeshChange:choice=>{this.mapFine=choice==='mapFine';this.updateOverlay();},
            onInvalid:error=>this.report(error.code||'invalidShape',error)
        }));
        this.projectMenu();this.layout();this.renderPanel();this.graph.render();this.updateOverlay();
        this.openingPrediction=this.calculate(false);
        if(save)this.dirty();
        const assign=p.assignments.at(-1);
        if(assign){this.graph.seat=assign.seatId;this.graph.source=assign.source;}
        Promise.all(p.assignments.map(a=>this.measurements.data(a.measurementId))).then(()=>{
            if(this.session?.project===p)this.graph.render();
        }).catch(e=>console.warn('Could not read the assigned measurement',e));
    }
    bind(){
        const goBack=async()=>{if(this.flush())await returnToEffeTune('../../effetune.html');};
        byId('back').onclick=goBack;
        byId('create-room').onclick=()=>this.createRoom();
        byId('import-room').onclick=()=>byId('import-file').click();
        byId('projects').setAttribute('aria-label',label('project'));
        const projects=byId('projects'),projectMenu=byId('project-menu'),projectActions=byId('project-actions');
        projects.setAttribute('aria-label',label('project'));
        projects.onchange=e=>this.projectAction(e.target.value);
        projectMenu.replaceChildren(...this.menuActions.map(key=>button(key,()=>{
            projectMenu.hidePopover();this.projectAction(key);
        })));
        projectMenu.addEventListener('beforetoggle',e=>{
            if(e.newState!=='open')return;
            const {left,bottom}=projectActions.getBoundingClientRect();
            projectMenu.style.left=Math.max(4,Math.min(left,document.documentElement.clientWidth-174))+'px';
            projectMenu.style.top=(bottom+4)+'px';
        });
        byId('next-step').onclick=()=>this.openPlanTab();
        byId('import-file').onchange=async e=>{
            const file=e.target.files[0];e.target.value='';if(!file)return;
            try{
                const text=await file.text();
                if(this.flush())this.open(this.store.import(text));
            }catch(error){this.report('loadError',error);}
        };
        byId('recommend').onclick=()=>this.optimize(true);
        byId('cancel-work').onclick=()=>this.engine.cancelOptimization();
        const activeView=()=>this.views[byId('secondary-frame').hidden?0:this.activeView];
        this.commandButtons=document.querySelectorAll('#toolbar [data-command]');
        for(const button of this.commandButtons){
            const key=button.dataset.command;
            button.title=(['undo','redo'].includes(key)?'':label('objects')+' · ')+label('view.'+key);
            button.setAttribute('aria-label',button.title);
            button.onclick=()=>{
                const view=activeView();
                view.command(key);
                view.canvas.focus({preventScroll:true});
            };
        }
        for(const key of ['swap','split'])byId(key).setAttribute('aria-label',label(key));
        const editMenu=byId('edit-menu');
        editMenu.setAttribute('aria-label',label('view.editMenu'));
        editMenu.onclick=()=>{
            const opened=this.views.find(view=>view.menu);
            if(opened){opened.closeMenu();return;}
            const view=activeView();
            const {left,bottom}=editMenu.getBoundingClientRect();
            view?.showEditMenu(left,bottom,editMenu);
        };
        byId('multi-select').onclick=()=>{
            this.session.multiSelect=!this.session.multiSelect;
            this.layout();
        };
        const layout=byId('layout');layout.setAttribute('aria-label',label('editingLayout'));
        layout.replaceChildren(...['current','plan'].map(key=>{
            const control=button(key,()=>this.session.setLayout(key));control.dataset.layout=key;
            return control;
        }));
        const overlay=byId('overlay');choices(overlay,[['layout',label('overlayNone')],'placement','reflections','pressure'],'layout');overlay.setAttribute('aria-label',label('view'));
        overlay.onchange=()=>{
            this.overlay=overlay.value;this.overlayManual=true;
            if(this.pressureRequested)this.graph.display('decay');
            else this.updateOverlay();
        };
        byId('two-views').onclick=()=>{this.secondary=!this.secondary;this.layout();};
        byId('swap').onclick=()=>{this.types.reverse();this.types.forEach((k,i)=>this.views[i].setType(k));this.layout();this.scheduleMap();};
        const kinds=[['plan',label('topView')],['ceiling',label('ceilingPlan')],['front',label('front')],
            ['side',label('side')],['section',label('section')],['3d','3D']];
        ['primary-kind','secondary-kind'].forEach((id,i)=>{
            const node=choices(byId(id),kinds,this.types[i]);node.setAttribute('aria-label',label('view'));
            node.onchange=()=>{this.types[i]=node.value;this.views[i].setType(node.value);this.scheduleMap();};
            const frame=node.closest('.view-frame');
            const activate=()=>{this.activeView=i;};
            for(const event of ['pointerdown','focusin','wheel'])
                frame.addEventListener(event,activate,{passive:true,capture:event==='wheel'});
        });
        const split=byId('split'),views=byId('views');
        const resize=f=>views.style.setProperty('--primary-size',Math.max(20,Math.min(80,f)));
        split.onpointerdown=event=>{split.setPointerCapture(event.pointerId);};
        split.onpointermove=event=>{
            if(!split.hasPointerCapture(event.pointerId))return;
            const b=views.getBoundingClientRect(),bar=matchMedia('(any-pointer:coarse)').matches?split.offsetHeight:0;
            if(b.height>bar)resize(100*(event.clientY-b.top-bar/2)/(b.height-bar));
        };
        split.onkeydown=event=>{
            if(['ArrowDown','ArrowUp'].includes(event.key)){
                event.preventDefault();resize(parseFloat(getComputedStyle(views).getPropertyValue('--primary-size'))+(event.key==='ArrowDown'?3:-3));
            }
        };
        new MutationObserver(()=>{if(this.session){this.layout();this.renderPanel();this.graph.render();this.scheduleMap();}})
            .observe(document.body,{attributes:true,attributeFilter:['class']});
        new MutationObserver(()=>{window.ThemePalette?.refresh?.();this.views.forEach(v=>v.render());this.graph.graph.draw();this.returnsGraph?.draw();
            this.paintLegend();})
            .observe(document.documentElement,{attributes:true,attributeFilter:['data-theme']});
        window.addEventListener('pagehide',()=>this.flush());
        const viewport=window.visualViewport;
        const fitMobileView=()=>{
            if(!mobile()||!viewport)return;
            const root=document.documentElement;
            root.style.setProperty('--rt-mobile-view-height',Math.min(540,Math.max(120,viewport.height*.42))+'px');
            const focused=document.activeElement;
            if(focused?.matches('#inspector input:not([type="checkbox"]), #inspector textarea')){
                const bounds=focused.getBoundingClientRect();
                if(bounds.bottom>viewport.offsetTop+viewport.height||bounds.top<byId('views').getBoundingClientRect().bottom)
                    focused.scrollIntoView({block:'center'});
            }
        };
        viewport?.addEventListener('resize',fitMobileView);
        document.addEventListener('focusin',fitMobileView);
        installAndroidFileDownloads(window,e=>this.report('filesError',e),label);
    }
    projectMenu(){
        const p=this.session.project,items=this.store.list().filter(o=>o.id!==p.id);
        choices(byId('projects'),[[p.id,p.name],...items.map(o=>[o.id,o.name])],p.id);
    }
    async projectAction(value){
        const p=this.session.project;
        this.projectMenu();
        try{
            if(value==='newRoom'){if(this.flush())this.createRoom();}
            else if(value==='duplicate'){if(this.flush())this.open(this.store.duplicate(p));}
            else if(value==='delete')dialog(label('deleteConfirm'),(host,close)=>actions(host,button('cancel',close),button('delete',()=>{
                this.pendingSave=false;
                this.store.remove(p.id);
                close();
                this.open(this.store.loadFirstAvailable());
            })));
            else if(value==='rename')dialog(label('name'),(host,close)=>{
                const field=element('input');field.type='text';field.value=p.name;field.maxLength=128;field.required=true;
                field.setAttribute('aria-label',label('name'));host.append(field);
                actions(host,button('cancel',close),button('save',()=>{if(field.value.trim()){this.session.edit(p=>{p.name=this.store.uniqueName(field.value,p.id);});close();}}));
            });
            else if(value==='import')byId('import-file').click();
            else if(value==='export')this.download(new Blob([this.store.export(p)],{type:'application/json'}),p.name+'.json');
            else if(value==='worksheetExport')await this.exportWorksheet(p);
            else if(this.flush()){
                const next=this.store.load(value);
                if(next)this.open(next);else this.report('savedRoomError');
            }
        }catch(e){this.report(value==='worksheetExport'?'filesError':'saveError',e);}
    }
    download(blob,name){
        const url=URL.createObjectURL(blob),anchor=element('a');
        anchor.href=url;anchor.download=name;document.body.append(anchor);
        anchor.click();anchor.remove();setTimeout(()=>URL.revokeObjectURL(url),1000);
    }
    async exportWorksheet(project){
        const snapshot=clone(project),epoch=this.epoch,same=sameLayouts(snapshot);
        if(!same&&this.steps===null)await this.loadSteps(snapshot,epoch);
        if(epoch!==this.epoch || this.session.project!==project || JSON.stringify(project)!==JSON.stringify(snapshot) ||
            (!same&&!this.steps?.length)){
            this.report('stepsUnavailable');return;
        }
        const steps=same?[]:this.steps,plan=renderPlanImage(snapshot,label,{steps});
        const title=snapshot.name+' · '+label('worksheetTitle');
        const sheet=document.implementation.createHTMLDocument(title);
        sheet.documentElement.lang=document.documentElement.lang;
        sheet.documentElement.dir=document.documentElement.dir;
        const charset=element('meta'),viewport=element('meta');
        charset.setAttribute('charset','utf-8');
        viewport.name='viewport';viewport.content='width=device-width, initial-scale=1';
        sheet.head.prepend(charset,viewport);
        sheet.head.append(element('style',`
            @page { margin: 15mm }
            body { max-width: 180mm; margin: auto; font: 11pt/1.5 sans-serif; overflow-wrap: anywhere }
            @media screen { body { padding: 1rem } }
            h1 { font-size: 16pt; margin: 0 0 4mm }
            img { display: block; width: 100% }
            header, section, p { break-inside: avoid }
            section { border-top: 1px solid; margin-top: 5mm; padding-top: 3mm }
            h2 { font-size: 13pt; margin: 0; break-after: avoid }
            p { margin: 1mm 0 0 }
        `));
        const header=element('header'),image=element('img');
        image.alt=label('topView');
        image.src=plan.toDataURL();
        // Keep the plan light on paper while retaining marker hues.
        if(getComputedStyle(document.documentElement).colorScheme==='dark')image.style.filter='invert(1) hue-rotate(180deg)';
        header.append(element('h1',title),image);
        sheet.body.append(header);
        const addSection=(heading,lines)=>{
            const section=element('section');
            section.append(element('h2',heading),...lines.map(line=>element('p',line)));
            sheet.body.append(section);
        };
        steps.forEach((step,index)=>addSection(label('stepLabel',{number:index+1}),stepLines(snapshot,step.ids)));
        const additions=activeObjects(snapshot,'plan').filter(o=>!isActive(snapshot.current[o.id]));
        if(additions.length)addSection(label('worksheetAdditions'),additions.map(o=>objectName(snapshot,o)));
        const blob=new Blob(['<!doctype html>',sheet.documentElement.outerHTML],{type:'text/html'});
        this.download(blob,snapshot.name+'-room-tuning.html');
    }
    layout(){
        const show=this.secondary&&!mobile();
        byId('views').classList.toggle('secondary',show);
        byId('views').classList.toggle('is-plan',this.session.layout==='plan');
        byId('secondary-frame').hidden=byId('split').hidden=!show;
        byId('two-views').setAttribute('aria-pressed',String(show));byId('swap').disabled=!show;
        const editingRoom=this.session.tab==='room';
        ['primary-kind','secondary-kind'].forEach((id,i)=>{
            const menu=byId(id),ceiling=menu.querySelector('option[value="ceiling"]');
            ceiling.hidden=ceiling.disabled=!editingRoom;
            if(!editingRoom&&this.types[i]==='ceiling'){
                this.types[i]='plan';this.views[i]?.setType('plan');
            }
            menu.value=this.types[i];
        });
        const current=this.session.layout;
        for(const node of byId('layout').children)node.setAttribute('aria-pressed',String(node.dataset.layout===current));
        const status=sameLayouts(this.session.project)?label('plan')+' · '+label('sameAsCurrent'):'';
        document.querySelectorAll('.plan-band').forEach(band=>{
            band.textContent=status?(current==='plan'?status:label(current)+' | '+status):label(current);
        });
        byId('results').hidden=mobile()&&this.session.tab!=='graphs';
        byId('inspector').hidden=mobile()&&this.session.tab==='graphs';
        byId('multi-select').setAttribute('aria-pressed',String(this.session.multiSelect));
        byId('toolbar').classList.toggle('editing-room',editingRoom);
        const disabled=disabledCommands(this.session);
        for(const button of this.commandButtons)button.disabled=disabled[button.dataset.command];
    }
    changed(reason){
        if(reason==='grid'||reason==='listHover')return;
        if(reason==='clipboard'){this.layout();return;}
        this.dragging=reason==='preview';
        if(reason==='preview'||reason==='commit'){
            this.engine.update(this.session.project);
            const key=this.searchKey;
            if(key && key!==optimizationKey(this.session.project,this.searchIds)){
                this.optimizeEpoch++;this.engine.cancelOptimization();this.searchKey=null;this.searchResult=null;this.busy=false;
                this.clearCandidatePreview();
            }
            this.reported='';this.steps=null;
            if(reason==='commit'){
                this.session.stepPreview=null;
                this.dirty();if(this.preview)this.clearCandidatePreview();
                this.epoch++;this.calculating=false;this.queuedPreview=false;
                clearTimeout(this.computeTimer);
                this.computeTimer=setTimeout(()=>{this.computeTimer=null;this.calculate(false);},0);
                if(this.searchResult)this.refreshSearch();
            }else if(this.session.tab!=='room'){
                this.queuedPreview=true;this.schedulePreview();
            }else byId('results').classList.add('stale');
        }
        this.layout();
        if(reason!=='preview'){this.renderPanel();this.graph.render();}
        this.updateOverlay();this.status();
    }
    visiblePrediction(){return this.session.layout==='plan'?this.results.plan||this.results.current:this.results.current;}
    schedulePreview(){
        if(!this.queuedPreview || this.calculating || this.computeTimer!=null)return;
        this.computeTimer=setTimeout(()=>{
            this.computeTimer=null;this.queuedPreview=false;this.calculate(true);
        },24);
    }
    async calculate(dragging){
        const epoch=++this.epoch,p=clone(this.session.project),same=sameLayouts(p);
        this.calculating=true;this.workProgress=null;this.status();byId('results').classList.add('stale');
        const opts={mobile:mobile(),dragging,onProgress:v=>{if(epoch===this.epoch){this.workProgress=v;this.status();}}};
        try{
            const current=await this.engine.predict(p,'current',opts);
            if(epoch!==this.epoch || !current)return;
            const plan=same?null:await this.engine.predict(p,'plan',opts);
            if(epoch!==this.epoch || (!same&&!plan))return;
            this.results={current,plan};this.predictionError=false;this.graph.render();this.updateOverlay();
            if(!dragging && this.calibrationReadout){
                const {selection,review}=this.calibrationReadout;
                this.calibrationReadout=null;
                if(!current.invalidReason)this.showMeasurement(selection,{...review,after:current.reverb.map(band=>band.seconds)});
            }
            if(!dragging && this.session.tab==='plan'){
                if(same || current.invalidReason || plan?.invalidReason)this.renderPanel();
                else await this.loadSteps(p,epoch);
            }
        }catch(e){
            if(epoch===this.epoch){this.predictionError=e.code==='roomMemory'?'roomMemory':'calculationError';
                this.report(this.predictionError,e);this.graph.render();}
        }finally{
            if(epoch===this.epoch){this.calculating=false;this.status();byId('results').classList.toggle('stale',Boolean(this.predictionError));this.schedulePreview();}
        }
    }
    loadSteps(p,epoch){
        if(this.stepsEpoch===epoch)return this.stepsLoading;
        this.stepsEpoch=epoch;
        this.stepsLoading=this.engine.actions(p,{mobile:mobile()}).then(steps=>{
            if(epoch===this.epoch){this.steps=steps||[];this.renderPanel();}
        }).catch(error=>{
            if(epoch===this.epoch){this.steps=[];this.report('calculationError',error);this.renderPanel();}
        }).finally(()=>{if(this.stepsEpoch===epoch)this.stepsEpoch=null;});
        return this.stepsLoading;
    }
    unitSelection() {
        const s=this.session,ids=s.selection;
        if(s.tab==='room'||!ids.length)return null;
        if(ids.length===1)return ids[0];
        const objects=s.project.objects.filter(o=>ids.includes(o.id));
        if(s.project.optimization.symmetry && objects[0]?.pairId && objects.every(o=>o.pairId===objects[0].pairId))return objects[0].id;
        const sofa=objects.find(o=>o.subtype==='sofa');
        if(sofa && objects.every(o=>o===sofa || seatsOnSofa(s.project,s.layout,sofa).includes(o)))return sofa.id;
        return null;
    }
    overlayKind(){
        if(this.overlayManual)return this.overlay;
        if((!mobile() || this.session.tab==='graphs')&&this.graph.kind==='seatGraph')return 'seats';
        const id=this.unitSelection();
        return id&&isActive(this.session.project[this.session.layout][id])?'placement':'layout';
    }
    get pressureRequested(){return this.overlayManual&&this.overlay==='pressure';}
    setPressureOverlay(enabled){
        if(enabled){this.overlay='pressure';this.overlayManual=true;}
        else if(this.overlay==='pressure'){this.overlay='layout';this.overlayManual=false;}
    }
    scheduleMap(){clearTimeout(this.mapTimer);this.mapTimer=setTimeout(()=>this.updateOverlay(),60);}
    paintLegend(){
        const scale=byId('map-legend').querySelector('.map-scale');
        if(scale&&this.map)scale.style.background=mapGradient(this.map.kind,this.map.min,this.map.max);
    }
    mapLegend(kind,map,frequency){
        const legend=byId('map-legend'),scale=element('span',null,'map-scale');
        const quantity=kind==='placement'?'score':'decibels';
        const range=element('span',null,'map-range');
        range.append(element('span',displayText(quantity,map.min),'map-min'),scale,
            element('span',displayText(quantity,map.max),'map-max'));
        const title=label(({placement:'mapScore',seats:'mapSeats',pressure:'mapPressure'})[kind]);
        const value=title+(Number.isFinite(frequency)?' · '+displayText('frequency',frequency)+' Hz':'');
        legend.replaceChildren();
        if(kind==='placement'){
            const unavailable=element('span',null,'map-unavailable');
            unavailable.append(element('span',null,'map-empty'),document.createTextNode(label('mapUnavailable')+
                (map.reason?' · '+label(map.reason):'')));
            if(map.best)legend.append(element('span','★ '+label('mapBest'),'map-best'));
            legend.append(unavailable);
        }
        legend.append(element('span',value),range);
        if(kind==='placement'){
            legend.append(element('span',label('mapHigher')),element('span',label('mapOutsideRange')));
            if(map.symmetric)legend.append(element('span',label('mapSymmetric')));
            if(map.solidMap)legend.append(element('span',label('mapSolidMesh')));
        }
        this.paintLegend();
        if(kind==='pressure'){
            if(Number.isFinite(map.seatPressure))legend.append(element('span',label('bassPressureAtSeat',{level:displayText('decibels',map.seatPressure)})));
            legend.append(button('close',()=>this.graph.selectMode(null)));
        }
    }
    updateOverlay(){
        if(!this.views.length)return;
        const kind=this.overlayKind(),id=this.unitSelection(),prediction=this.visiblePrediction();
        const placement=kind==='placement'&&id&&this.session.project[this.session.layout][id];
        const guidance=kind==='placement'&&(!id||!isActive(placement));
        const show=['placement','seats','pressure'].includes(kind) && !guidance && prediction && !prediction.invalidReason &&
            (kind!=='pressure'||this.graph.mode!=null);
        const plain=kind==='placement'||show?kind:kind==='reflections'?'reflections':'layout';
        byId('overlay').value=this.pressureRequested?'pressure':['layout','reflections','placement'].includes(plain)?plain:'layout';
        byId('views').classList.toggle('is-preview',Boolean(this.preview));
        const step=this.session.tab==='plan'?this.session.stepPreview:null;
        const results={prediction,preview:this.preview,step,map:null,overlay:plain,hoveredReflection:this.graph.hoveredReflection};
        const matching=show&&this.map?.kind===kind&&this.map.id===id&&this.map.layout===this.session.layout&&
            (kind!=='pressure'||this.map.modeIndex===this.graph.mode);
        const object=show&&kind==='placement'?this.session.project.objects.find(o=>o.id===id):null;
        const meshChoice=object&&!displacesAir(object,this.session.project[this.session.layout][id])?(this.mapFine?'mapFine':'mapStandard'):null;
        this.views[0].setMeshChoice(meshChoice);
        this.views.forEach((view,i)=>view.setResults({...results,map:!i&&matching?this.map:null}));
        const legend=byId('map-legend');
        legend.hidden=!(show||guidance);
        if(!show){
            if(guidance)legend.textContent=label(id?'mapEnableObject':'mapSelectObject');
            this.mapEpoch++;this.map=null;this.mapperKey=null;return;
        }
        if(this.dragging)return;
        const plane=this.views[0].mapPlane(id);
        if(!plane)return;
        const options={...plane,kind,id,modeIndex:this.graph.mode,mobile:mobile(),fine:kind==='placement'&&this.mapFine};
        const key=JSON.stringify([this.epoch,this.session.layout,options]);
        if(key===this.mapperKey)return;
        this.mapperKey=key;this.map=null;
        if(!matching)legend.textContent=label('computing');
        const epoch=++this.mapEpoch;
        const layout=this.session.layout;
        this.engine.map(clone(this.session.project),layout,options).then(map=>{
            if(epoch!==this.mapEpoch||!map)return;
            this.map={...plane,...map,kind,id,layout,modeIndex:options.modeIndex};
            const step=this.session.tab==='plan'?this.session.stepPreview:null;
            this.views[0].setResults({...results,step,map:this.map});
            const frequency=kind==='pressure'?prediction.modes.find(mode=>mode.index===options.modeIndex)?.frequency:null;
            this.mapLegend(kind,map,frequency);
        }).catch(e=>{if(epoch===this.mapEpoch)console.warn('Could not evaluate the map',e);});
    }
    showMeasurement(selection,review){
        this.measurements.show(this.session,this.engine,this.results.current,(seat,source)=>{
            const session=this.session;
            if(session.layout==='plan'){
                const project=session.project;
                const sourceAvailable=source==='combined'||activeObjects(project,'plan').some(object=>
                    source==='Sub'?object.type==='subwoofer':object.type==='speaker'&&object.channel===source);
                if(!isActive(project.plan[seat])||!sourceAvailable||this.results.plan?.invalidReason){
                    session.setLayout('current');
                    this.report('currentEditing');
                }
            }
            this.graph.overlay=null;this.graph.comparison='byLayout';this.graph.seat=seat;this.graph.source=source;
            if(mobile())session.setTab('graphs');this.graph.display('response');
        },(key,error)=>this.report(key,error),{selection,review,onCalibration:(selection,review)=>{
            this.calibrationReadout={selection,review};
        }});
    }
    measureControls(host){
        const project=this.session.project;
        const reason=!this.measurements.list.length?'needMeasurement':!mainSeat(project,'current')?'noSeat':null;
        const verify=button('verify',()=>this.showMeasurement(),{disabled:Boolean(reason),title:reason});
        const open=button('openMeasurement',async()=>{
            if(!this.flush())return;
            open.disabled=true;
            try{await returnToEffeTune('../../effetune.html',{feature:{page:'measurement',projectId:project.id}});}
            catch(error){this.report('openMeasurementError',error);}
            finally{open.disabled=false;}
        });
        const check=element('div',null,'verify-action');
        check.append(verify);
        if(reason)check.append(infoTip(label(reason)));
        planActions(host,'measurement',check,open);
    }
    renderPanel(){
        const s=this.session,host=byId('inspector');if(!s)return;
        this.returnsGraph?.dispose();this.returnsGraph=null;
        let tab=s.tab;
        if(!mobile()&&tab==='graphs')tab='layout';
        setTabs(byId('tabs'),['room','layout','optimize','plan',...(mobile()?['graphs']:[])].map((key,index)=>{
            const control=button(key,()=>{if(key==='plan')this.openPlanTab();else s.setTab(key);},{className:key===tab?'active':''});
            if(key!=='graphs'){
                const stage=element('span',String(index+1));
                stage.setAttribute('aria-hidden','true');
                control.dataset.stage=stage.textContent;
                control.prepend(stage,' ');
            }
            return control;
        }));
        const focusedWeight=document.activeElement?.dataset.weight;
        // Replacing a hovered row does not fire pointerleave.
        s.listHover=null;
        host.replaceChildren();
        if(tab==='room')host.append(element('small',label('sharedRoom'),'shared-room'));
        else if(mobile()&&tab!=='graphs')host.append(element('small',label('editingLayout')+' · '+label(s.layout),'editing-layout'));
        const shared=()=>{if(s.layout==='plan')this.report('sharedHint');};
        if(tab==='room')roomPanel(host,s,{shared,invalid:error=>{
            this.renderPanel();this.report('invalidShape',error);
        }});
        if(tab==='layout')layoutPanel(host,s,{shared,report:key=>this.report(key)});
        if(tab==='optimize')this.optimizePanel(host,focusedWeight);
        const invalid=this.results.plan?.invalidReason||this.results.current?.invalidReason;
        if(tab==='plan'){
            const copySteps=planPanel(host,s,this.steps,{
            invalid,absorptionShortfall:this.recommendationShortfall,currentScore:this.results.current?.score,
            search:()=>this.optimize(true),
            findCandidates:()=>{s.setTab('optimize');this.optimize(false);},
            busy:Boolean(this.busy),relaxations:h=>this.relaxations(h),
            tryPlan:()=>{s.setLayout('plan');s.setTab('layout');this.report('planEditing');},
            renderReturns:(h,values)=>this.renderReturns(h,[this.results.current?.score||0,...values]),report:(k,e)=>this.report(k,e)
            });
            planActions(host,'view.copy',...(copySteps?[copySteps]:[]),button('copyPlanImage',async()=>{
                try{await copyGraphImage(renderPlanImage(s.project,label,{layout:s.layout}));this.report('copied');}
                catch(error){this.report('clipboardError',error);}
            }));
            this.measureControls(host);
            completionHistory(host,s.project);
        }
    }
    openPlanTab(){
        const {session:s}=this;
        s.setTab('plan');
        if(!sameLayouts(s.project)&&this.steps===null&&!this.calculating&&!this.results.current?.invalidReason&&!this.results.plan?.invalidReason)
            this.loadSteps(clone(s.project),this.epoch).catch(e=>this.report('calculationError',e));
    }
    renderReturns(host,returns){
        if(!returns?.length)return;
        const graphHost=element('div',null,'returns-graph');host.append(graphHost);
        this.returnsGraph=new RoomGraph(graphHost);
        this.returnsGraph.update(graphData('returns',[],{returns}),label('returns'));
    }
    optimizePanel(host,focusedWeight){
        const s=this.session,p=s.project, opt=p.optimization;
        const presets=Object.keys(WEIGHT_PRESETS);
        const preset=presets.find(name=>METRICS.every(key=>opt.weights[key]===WEIGHT_PRESETS[name][key]));
        if(!preset)presets.push('custom');
        select(host,label('preset'),presets,preset??'custom',name=>s.edit(p=>{p.optimization.weights={...WEIGHT_PRESETS[name]};}));
        for(const key of METRICS){
            const input=number(host,label(METRIC_LABELS[key]),opt.weights[key],
                value=>s.edit(p=>{p.optimization.weights[key]=value;}),{min:0,max:100,quantity:'weight',slider:true});
            const slider=input.parentElement.querySelector('input[type="range"]');
            slider.dataset.weight=key;
            if(key===focusedWeight)slider.focus({preventScroll:true});
        }
        select(host,label('changesAllowed'),['allowAdditions','moveOnly'],opt.moveOnly?'moveOnly':'allowAdditions',
            value=>s.edit(p=>{p.optimization.moveOnly=value==='moveOnly';}));
        check(host,label('symmetry'),opt.symmetry,v=>s.edit(p=>{p.optimization.symmetry=v;}));
        if(p.room.type==='living')lengthField(host,p,'frontLimit',opt.frontWallMax??.6,
            v=>s.edit(p=>{p.optimization.frontWallMax=v;}),{min:.1,max:5});
        if(activeObjects(p,'plan').some(o=>o.type==='subwoofer'))number(host,label('crossover')+' (Hz)',p.system.crossover,
            v=>s.edit(p=>{p.system.crossover=v;}),{min:20,max:250,quantity:'wholeFrequency',slider:true});
        const groupedSeats=new Set(p.objects.filter(o=>o.subtype==='sofa').flatMap(o=>seatsOnSofa(p,'plan',o).map(seat=>seat.id)));
        for(const obj of p.objects.filter(o=>p.plan[o.id]&&!['exclusion','rug','curtain'].includes(o.type))){
            if((obj.channel==='R'&&opt.symmetry)||groupedSeats.has(obj.id))continue;
            const block=element('details',null,'card');block.append(element('summary',objectName(p,obj)+' · '+label(obj.mobility)));
            mobilityControls(block,s,obj,'plan');host.append(block);
        }
        actions(host,button('run',()=>this.optimize(false),{className:'primary',disabled:this.busy}));
        const result=this.searchResult;
        if(!result)return;
        if(!result.candidates.length&&!result.treatments?.length)
            host.append(element('p',label(this.refreshingCandidates?'computing':'noImprovement')));
        result.candidates.forEach((c,i)=>{
            const card=element('article',null,'card'),title=label('candidate',{number:i+1});
            const gain=displayDelta('score',c.beforeScore,c.score);
            const effort=p.objects.some(obj=>c.placements[obj.id]&&obj.type==='furniture')?'effortHeavy':'effortMove';
            const score=label('score')+' '+displayText('score',c.score)+'/100';
            const heading=element('h3',title+' · '+(gain>0?'+':'')+displayText('score',gain)+' · '+label(effort)+' · '+
                label(c.robust?'robust':'uncertain'));
            heading.append(infoTip(score+' · '+label(c.robust?'robustHelp':'uncertainHelp')));
            card.append(heading,element('p',candidateMoves(p,c.placements)),element('p',label('fromPlan',{change:physicalSummary(c)})));
            const preview=button('preview',()=>{
                this.pinnedCandidate=this.pinnedCandidate===c?null:c;
                for(const node of host.querySelectorAll('.candidate-preview'))node.setAttribute('aria-pressed','false');
                preview.setAttribute('aria-pressed',String(this.pinnedCandidate===c));
                this.previewCandidate(this.pinnedCandidate);
            },{className:'candidate-preview'});
            preview.setAttribute('aria-pressed',String(this.pinnedCandidate===c));
            actions(card,preview,button('apply',()=>this.applyCandidate(c)));
            card.onpointerenter=e=>{
                if(e.pointerType==='mouse'&&!this.pinnedCandidate){this.hoveredCandidate=c;this.previewCandidate(c);}
            };
            card.onpointerleave=()=>{
                if(this.hoveredCandidate===c){this.hoveredCandidate=null;if(!this.pinnedCandidate)this.previewCandidate(null);}
            };
            host.append(card);
        });
        this.relaxations(host);
        if(result.treatments?.length){
            host.append(element('h2',label('treatments')));
            for(const [index,treatment] of result.treatments.entries()){
                const card=element('article',null,'card');
                const removing=treatment.placement.off;
                const object=removing?p.objects.find(o=>o.id===treatment.object.id):treatment.object;
                card.append(element('h3',(removing?label('remove')+' · ':'')+objectName(p,object,treatment.placement)),
                    ...treatmentDetails(p,treatment).map(line=>element('p',line)),
                    element('p',label(index?'afterPreviousTreatment':'fromPlan',{change:physicalSummary(treatment)})),
                    actionDetails(treatment,removing));
                actions(card,button(index?'applyThroughStep':'apply',()=>s.edit(p=>this.applyTreatments(p,result.treatments.slice(0,index+1)))));
                host.append(card);
            }
            this.renderReturns(host,result.returns);
        }
        const shortfall=absorptionShortfallText(result.absorptionShortfall,result.treatments?.find(item=>!item.placement.off&&item.object.subtype==='panel')?.object);
        if(shortfall)host.append(element('p',shortfall));
    }
    planKey(p){
        return JSON.stringify([p.plan,p.objects.filter(o=>!this.searchIds.includes(o.id))]);
    }
    get recommendationShortfall(){
        const last=this.recommendation;
        return last && last.session===this.session && last.searchKey===this.searchKey && last.planKey===this.planKey(this.session.project)?last.shortfall:0;
    }
    refreshSearch(){
        const result=this.searchResult,p=this.session.project,key=this.planKey(p);
        if(!result)return;
        if(key===this.compositeKey)return this.searchRefresh;
        this.compositeKey=key;
        Object.assign(result,{treatments:[],returns:[],absorptionShortfall:0,candidates:[]});
        result.relaxations=key===this.relaxedPlanKey?this.originalRelaxations:[];
        const current=()=>this.searchResult===result && this.searchRefresh===pending;
        this.refreshingCandidates=true;
        const snapshot=clone(p),opts={mobile:mobile()};
        const refresh=async(promise,accept)=>{
            try{const data=await promise;if(data&&current())accept(data);}
            catch(error){if(current())this.report('calculationError',error);}
            finally{if(current())this.renderPanel();}
        };
        const pending=Promise.all([
            refresh(this.planTreatments(snapshot,opts),data=>Object.assign(result,data)),
            this.originalCandidates.length && refresh(this.engine.candidates(snapshot,this.originalCandidates,opts),data=>{
                result.candidates=data;
            })
        ]).finally(()=>{if(current()){this.refreshingCandidates=false;this.renderPanel();}});
        this.searchRefresh=pending;
        return pending;
    }
    async planTreatments(project,options){
        if(!project.optimization.moveOnly)return this.engine.treatments(project,options);
        const prediction=await this.engine.predict(project,'plan',options);
        return prediction?{treatments:[],returns:[],absorptionShortfall:absorptionShortfall(prediction)}:null;
    }
    relaxations(host){
        for(const r of this.searchResult?.relaxations || []){
            const obj=this.session.project.objects.find(o=>o.id===r.id);
            const node=button('changeConstraint',()=>{
                this.session.edit(p=>{
                    if(r.setting==='mobility'&&obj)updateUnitConstraint(p,'plan',obj,'mobility',r.value);
                    if(r.setting==='frontWallMax')p.optimization.frontWallMax=r.value;
                });
                this.optimize(false);
            });
            node.textContent=(obj?objectName(this.session.project,obj)+' · ':'')+
                (r.setting==='mobility'?label('mobility')+' → '+label(r.value):label('frontLimit')+' → '+measure(this.session.project,r.value))+
                ' · '+label('fromRecommended',{change:physicalSummary(r)});
            host.append(node);
        }
    }
    async previewCandidate(c){
        if(c===this.previewedCandidate)return;
        const generation=++this.previewEpoch;this.previewedCandidate=c;this.previewPrediction=null;
        const p=c?clone(this.session.project):null;
        if(p)Object.assign(p.plan,clone(c.placements));
        this.preview=p?{layout:p.plan}:null;
        this.updateOverlay();
        if(c){
            try{
                this.previewEngine??=new RoomEngine();
                const prediction=await this.previewEngine.predict(p,'plan',{mobile:mobile()});
                if(generation!==this.previewEpoch)return;
                this.previewPrediction=prediction;
            }catch(e){if(generation===this.previewEpoch)console.warn('Could not preview the candidate',e);}
        }
        this.graph.render();
    }
    clearCandidatePreview(){
        this.pinnedCandidate=null;this.hoveredCandidate=null;this.previewCandidate(null);
    }
    placeCandidate(p,c){
        for(const [id,place] of Object.entries(c.placements))if(p.plan[id])setPlacement(p,'plan',id,place);
    }
    applyTreatments(p,treatments){
        for(const {object,placement} of treatments){
            if(!p.objects.some(o=>o.id===object.id))p.objects.push(clone(object));
            setPlacement(p,'plan',object.id,placement);
        }
    }
    applyCandidate(c,treatments=[],shortfall=0){
        const s=this.session;this.clearCandidatePreview();
        if(c||treatments.length)s.edit(p=>{
            if(c)this.placeCandidate(p,c);
            this.applyTreatments(p,treatments);
        });
        this.recommendation=shortfall?{session:s,searchKey:this.searchKey,planKey:this.planKey(s.project),shortfall}:null;
        s.setLayout('plan');this.openPlanTab();this.report('planActive');
    }
    async optimize(apply){
        if(this.busy)return;
        const epoch=++this.optimizeEpoch,p=clone(this.session.project);this.searchIds=p.objects.map(o=>o.id);this.searchKey=optimizationKey(p,this.searchIds);
        this.busy=apply?'optimizing':'searchingCandidates';this.searchProgress=0;this.searchResult=null;this.reported='';
        this.renderPanel();this.status();await nextFrame();
        try{
            const result=await this.engine.optimize(p,{mobile:mobile(),recommendation:apply,onProgress:v=>{
                if(epoch===this.optimizeEpoch){this.searchProgress=v;this.status();}
            }});
            if(epoch!==this.optimizeEpoch||!result)return;
            const initialPlanKey=this.planKey(p);
            this.searchResult=result;this.originalCandidates=result.candidates.slice();this.compositeKey=initialPlanKey;
            this.searchRefresh=null;this.refreshingCandidates=false;
            this.originalRelaxations=result.relaxations;
            this.relaxedPlanKey=this.planKey({...p,plan:{...p.plan,...result.candidates[0]?.placements}});
            while(epoch===this.optimizeEpoch){
                const pending=this.refreshSearch();
                await pending;
                if(epoch!==this.optimizeEpoch)return;
                if(pending!==this.searchRefresh)continue;
                if(!apply){if(!result.candidates.length&&!result.treatments.length)this.report('noImprovement');break;}
                const candidate=result.candidates[0],project=this.session.project,key=this.planKey(project);
                let recommendation=result;
                if(key!==initialPlanKey){
                    const next=clone(project);
                    if(candidate)this.placeCandidate(next,candidate);
                    recommendation=await this.planTreatments(next,{mobile:mobile()});
                    if(epoch!==this.optimizeEpoch)return;
                    if(key!==this.planKey(this.session.project)||pending!==this.searchRefresh)continue;
                    if(!recommendation)return;
                }
                const {treatments,absorptionShortfall}=recommendation;
                if(candidate||treatments.length||absorptionShortfall)this.applyCandidate(candidate,treatments,absorptionShortfall);
                if(!candidate&&!treatments.length)this.report('noImprovement');
                break;
            }
        }catch(e){if(epoch===this.optimizeEpoch)this.report('calculationError',e);}
        finally{if(epoch===this.optimizeEpoch){this.busy=false;this.renderPanel();this.status();}}
    }
}

async function initialize(){
    window.electronAPI?.hideApplicationMenu?.();
    await initI18n();
    document.documentElement.dir=document.documentElement.lang==='ar'?'rtl':'ltr';
    document.title=label('title')+' · EffeTune';
    const page=new RoomPage();await page.start();
}
initialize().catch(error=>{
    console.error('Room Tuning initialization failed',error);document.body.hidden=false;
    byId('status').textContent=t('loadError')||'This room project could not be opened.';
    byId('back').onclick=()=>returnToEffeTune('../../effetune.html');
});
