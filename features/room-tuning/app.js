import { initI18n, t } from '../measurement/i18n.js';
import { returnToEffeTune } from '../measurement/return-to-effetune.js';
import { installAndroidFileDownloads } from '../../js/android/file-downloads.js';
import { createProject, RoomSession, setPlacement, seatsOnSofa } from './model.js';
import { ProjectStore } from './storage.js';
import { RoomView, hasWebGL } from './views.js';
import { mapGradient } from './view-drawing.js';
import { RoomEngine, optimizationKey } from './engine.js';
import { MIN_PLACEMENT_GAIN } from './search.js';
import { actions, button, byId, check, choices, dialog, element, label, lengthField, number, objectName, select, wizard } from './controls.js';
import { layoutPanel, mobilityControls, roomPanel, updateUnitConstraint } from './inspectors.js';
import { actionDetails, planPanel, sameLayouts, physicalSummary } from './plan-panel.js';
import { Measurements } from './measurement.js';
import { Dashboard } from './dashboard.js';
import { graphData, RoomGraph } from './graphs.js';

const mobile=()=>document.body.classList.contains('layout-mobile');
const nextFrame=()=>new Promise(resolve=>requestAnimationFrame(resolve));
const clone=data=>structuredClone(data);

class RoomPage {
    constructor(){
        this.store=new ProjectStore();this.measurements=new Measurements();this.engine=new RoomEngine();
        this.views=[];this.types=['plan',hasWebGL()?'3d':'front'];this.secondary=true;
        this.results={};this.epoch=0;this.mapEpoch=0;this.previewEpoch=0;this.optimizeEpoch=0;
        this.overlay='layout';this.overlayManual=false;this.busy=false;this.reported='';
        this.graph=new Dashboard(this);
        this.menuActions=['newRoom','duplicate','rename','delete','export','import'];
    }
    async start() {
        this.bind();
        const saved=this.store.list().map(o=>this.store.load(o.id)).find(Boolean);
        this.open(saved || this.newProject());
        document.body.hidden=false;
        if(!saved)wizard(null,options=>this.open(this.newProject(options),true));
        try{
            await this.measurements.open();
            const ids=[...new Set(this.session.project.assignments.map(a=>a.measurementId))];
            await Promise.all(ids.map(id=>this.measurements.data(id)));
            this.renderPanel();this.graph.render();
        }catch(e){console.warn('Measurement store unavailable',e);}
    }
    newProject(options={}){return createProject({name:label('untitled'),...options});}
    report(key,error){
        if(key==='calculationError' && error?.code==='roomMemory')key='roomMemory';
        if(error)console.error('Room Tuning:',key,error);
        this.reported=key;this.status();
    }
    status(){
        const room=this.session?.project.room;
        const placements=this.session?.project[this.session.layout];
        const hint=this.reported || this.visiblePrediction()?.invalidReason || (placements&&Object.values(placements).some(p=>p.detached)?'detachedHint':
            room?.openings.some(o=>o.type==='open')?'openHint':'');
        const activity=this.busy?'optimizing':this.calculating?'computing':'ready';
        byId('status').textContent=label(activity)+(hint?' · '+label(hint):'');
        const progress=byId('progress');progress.hidden=!this.calculating&&!this.busy;
        const ratio=this.busy?this.searchProgress:this.workProgress;
        if(Number.isFinite(ratio))progress.value=ratio;else progress.removeAttribute('value');
        byId('cancel-work').hidden=!this.busy;
    }
    dirty(){this.pendingSave=true;clearTimeout(this.saveTimer);this.saveTimer=setTimeout(()=>this.flush(),240);}
    flush(){
        clearTimeout(this.saveTimer);if(!this.pendingSave)return;
        try{this.store.save(this.session.project);this.pendingSave=false;this.projectMenu();}
        catch(e){this.report('saveError',e);}
    }
    open(p,save=false) {
        this.flush();this.epoch++;this.mapEpoch++;this.previewEpoch++;this.optimizeEpoch++;
        clearTimeout(this.computeTimer);this.computeTimer=null;this.queuedPreview=false;
        this.calculating=false;this.dragging=false;
        this.previewEngine?.dispose();this.previewEngine=null;
        this.engine.dispose();this.engine=new RoomEngine();
        this.views.forEach(view=>view.dispose());this.views=[];
        this.results={};this.steps=null;this.stepsEpoch=null;this.searchResult=null;this.searchKey=null;this.busy=false;
        this.searchIds=[];this.compositeKey=null;this.searchRefresh=null;this.refreshingCandidates=false;
        this.preview=null;this.previewPrediction=null;this.map=null;this.mapperKey=null;this.reported='';
        this.session=new RoomSession(p);this.predictionError=false;
        this.unsubscribe?.();this.unsubscribe=this.session.subscribe((s,reason)=>this.changed(reason));
        this.views=['primary-view','secondary-view'].map((id,i)=>new RoomView(byId(id),this.session,{
            type:this.types[i],primary:i===0,t:label,onViewChange:()=>this.scheduleMap(),
            onInvalid:error=>this.report(error.code||'invalidShape',error)
        }));
        this.projectMenu();this.layout();this.renderPanel();this.graph.render();this.updateOverlay();this.calculate(false);
        if(save)this.dirty();
        const assign=p.assignments.at(-1);
        if(assign){this.graph.seat=assign.seatId;this.graph.source=assign.source;}
        Promise.all(p.assignments.map(a=>this.measurements.data(a.measurementId))).then(()=>{
            if(this.session.project===p)this.graph.render();
        }).catch(e=>console.warn('Could not read the assigned measurement',e));
    }
    bind(){
        const goBack=async()=>{this.flush();await returnToEffeTune('../../effetune.html');};
        byId('back').onclick=goBack;
        byId('projects').setAttribute('aria-label',label('project'));
        byId('projects').onchange=e=>this.projectAction(e.target.value);
        byId('import-file').onchange=async e=>{
            const file=e.target.files[0];e.target.value='';if(!file)return;
            try{this.open(this.store.import(await file.text()));}catch(error){this.report('loadError',error);}
        };
        byId('recommend').onclick=()=>this.optimize(true);
        byId('cancel-work').onclick=()=>this.engine.cancelOptimization();
        byId('undo').onclick=()=>this.session.undo();byId('redo').onclick=()=>this.session.redo();
        for(const key of ['undo','redo','swap','split'])byId(key).setAttribute('aria-label',label(key));
        const layout=byId('layout');choices(layout,['current','plan'],'current');layout.setAttribute('aria-label',label('layout'));
        layout.onchange=()=>this.session.setLayout(layout.value);
        const overlay=byId('overlay');choices(overlay,['layout','placement','reflections'],'layout');overlay.setAttribute('aria-label',label('view'));
        overlay.onchange=()=>{this.overlay=overlay.value;this.overlayManual=true;this.updateOverlay();};
        byId('two-views').onclick=()=>{this.secondary=!this.secondary;this.layout();};
        byId('swap').onclick=()=>{this.types.reverse();this.types.forEach((k,i)=>this.views[i].setType(k));this.layout();this.scheduleMap();};
        const kinds=[['plan',label('topView')],['ceiling',label('ceilingPlan')],['front',label('front')],
            ['side',label('side')],['section',label('section')],['3d','3D']];
        ['primary-kind','secondary-kind'].forEach((id,i)=>{
            const node=choices(byId(id),kinds,this.types[i]);node.setAttribute('aria-label',label('view'));
            node.onchange=()=>{this.types[i]=node.value;this.views[i].setType(node.value);this.scheduleMap();};
        });
        const split=byId('split'),views=byId('views');
        const resize=f=>views.style.setProperty('--primary-size',Math.max(20,Math.min(80,f))+'%');
        split.onpointerdown=event=>{split.setPointerCapture(event.pointerId);};
        split.onpointermove=event=>{
            if(split.hasPointerCapture(event.pointerId)){const b=views.getBoundingClientRect();resize(100*(event.clientY-b.top)/b.height);}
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
        installAndroidFileDownloads(window,e=>this.report('filesError',e),label);
    }
    projectMenu(){
        const p=this.session.project,items=this.store.list().filter(o=>o.id!==p.id);
        choices(byId('projects'),[[p.id,p.name],...items.map(o=>[o.id,o.name]),...this.menuActions.map(k=>[k,label(k)])],p.id);
    }
    projectAction(value){
        const p=this.session.project;
        this.projectMenu();
        try{
            if(value==='newRoom')wizard(null,opts=>this.open(this.newProject(opts),true));
            else if(value==='duplicate')this.open(this.store.duplicate(p));
            else if(value==='delete')dialog(label('deleteConfirm'),(host,close)=>actions(host,button('cancel',close),button('delete',()=>{
                this.pendingSave=false;this.store.remove(p.id);close();const next=this.store.list()[0];
                this.open(next?this.store.load(next.id):this.newProject());if(!next)wizard(null,opts=>this.open(this.newProject(opts),true));
            })));
            else if(value==='rename')dialog(label('name'),(host,close)=>{
                const field=element('input');field.type='text';field.value=p.name;field.maxLength=128;field.required=true;
                field.setAttribute('aria-label',label('name'));host.append(field);
                actions(host,button('cancel',close),button('save',()=>{if(field.value.trim()){this.session.edit(p=>{p.name=field.value.trim();});close();}}));
            });
            else if(value==='import')byId('import-file').click();
            else if(value==='export'){
                const url=URL.createObjectURL(new Blob([this.store.export(p)],{type:'application/json'}));
                const anchor=element('a');anchor.href=url;anchor.download=p.name+'.json';document.body.append(anchor);
                anchor.click();anchor.remove();setTimeout(()=>URL.revokeObjectURL(url),1000);
            }else{const next=this.store.load(value);if(next)this.open(next);else this.report('loadError');}
        }catch(e){this.report('saveError',e);}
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
        byId('layout').value=this.session.layout;
        byId('results').hidden=mobile()&&this.session.tab!=='graphs';
        byId('inspector').hidden=mobile()&&this.session.tab==='graphs';
        byId('undo').disabled=!this.session.canUndo;byId('redo').disabled=!this.session.canRedo;
    }
    changed(reason){
        this.dragging=reason==='preview';
        if(reason==='selection' && this.overlay!=='reflections')this.overlayManual=false;
        if(reason==='preview'||reason==='commit'){
            this.engine.update(this.session.project);
            const key=this.searchKey;
            if(key && key!==optimizationKey(this.session.project,this.searchIds)){
                this.optimizeEpoch++;this.engine.cancelOptimization();this.searchKey=null;this.searchResult=null;this.busy=false;
                this.previewCandidate(null);
            }
            this.reported='';this.steps=null;
            if(reason==='commit'){
                this.dirty();if(this.preview)this.previewCandidate(null);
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
    async loadSteps(p,epoch){
        if(this.stepsEpoch===epoch)return;
        this.stepsEpoch=epoch;
        try{
            const steps=await this.engine.actions(p,{mobile:mobile()});
            if(epoch===this.epoch){this.steps=steps||[];this.renderPanel();}
        }catch(error){
            if(epoch===this.epoch){this.steps=[];this.report('calculationError',error);this.renderPanel();}
        }finally{if(this.stepsEpoch===epoch)this.stepsEpoch=null;}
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
        if(this.overlayManual&&this.overlay==='reflections')return 'reflections';
        if((!mobile() || this.session.tab==='graphs')&&this.graph.kind==='seatGraph')return 'seats';
        if((!mobile() || this.session.tab==='graphs')&&this.graph.kind==='decay' && this.graph.mode!=null)return 'pressure';
        return this.overlayManual?this.overlay:this.unitSelection()?'placement':'layout';
    }
    scheduleMap(){clearTimeout(this.mapTimer);this.mapTimer=setTimeout(()=>this.updateOverlay(),60);}
    paintLegend(){
        const scale=byId('map-legend').querySelector('.map-scale');
        if(scale&&this.map)scale.style.background=mapGradient(this.map.kind,this.map.min,this.map.max);
    }
    updateOverlay(){
        if(!this.views.length)return;
        const kind=this.overlayKind(),id=this.unitSelection(),prediction=this.visiblePrediction();
        const show=['placement','seats','pressure'].includes(kind) && (kind!=='placement'||id) && prediction && !prediction.invalidReason;
        const plain=show?kind:kind==='reflections'?'reflections':'layout';
        byId('overlay').value=['layout','reflections','placement'].includes(plain)?plain:'layout';
        const results={prediction,preview:this.preview,map:null,overlay:plain};
        this.views.forEach((view,i)=>view.setResults({...results,map:!i&&show&&this.map?.kind===kind?this.map:null}));
        byId('map-legend').hidden=!show;
        if(!show){this.mapEpoch++;this.map=null;this.mapperKey=null;return;}
        if(this.dragging)return;
        const plane=this.views[0].mapPlane();
        if(!plane)return;
        const options={...plane,kind,id,modeIndex:this.graph.mode,mobile:mobile()};
        const key=JSON.stringify([this.epoch,this.session.layout,options]);
        if(key===this.mapperKey)return;
        this.mapperKey=key;this.map=null;
        const epoch=++this.mapEpoch;
        this.engine.map(clone(this.session.project),this.session.layout,options).then(map=>{
            if(epoch!==this.mapEpoch||!map)return;
            this.map={...plane,...map,kind};this.views[0].setResults({...results,map:this.map});
            const legend=byId('map-legend'),scale=element('span',null,'map-scale');
            const low=Number.isFinite(map.min)?map.min.toFixed(1):'—',high=Number.isFinite(map.max)?map.max.toFixed(1):'—';
            legend.replaceChildren(label(({placement:'mapScore',seats:'mapSeats',pressure:'mapPressure'})[kind])+' · '+low,scale,high);
            this.paintLegend();
            if(kind==='pressure')legend.append(button('close',()=>{this.graph.mode=null;this.graph.render();this.updateOverlay();}));
        }).catch(e=>{if(epoch===this.mapEpoch)console.warn('Could not evaluate the map',e);});
    }
    measureButton(){
        return button('verify',()=>this.measurements.show(this.session,this.engine,this.results.current,(seat,source)=>{
            this.graph.seat=seat;this.graph.source=source;
            if(mobile())this.session.setTab('graphs');this.graph.display('response');
        },(k,e)=>this.report(k,e)),{disabled:!this.measurements.list.length,
            title:this.measurements.list.length?null:'needMeasurement'});
    }
    renderPanel(){
        const s=this.session,host=byId('inspector');if(!s)return;
        this.returnsGraph?.dispose();this.returnsGraph=null;
        let tab=s.tab;
        if(!mobile()&&tab==='graphs')tab='layout';
        byId('tabs').replaceChildren(...['room','layout','optimize','plan',...(mobile()?['graphs']:[])].map(k=>
            button(k,()=>{
                s.setTab(k);
                if(k==='plan'){
                    s.setLayout('plan');
                    if(!sameLayouts(s.project)&&this.steps===null&&!this.calculating&&!this.results.current?.invalidReason&&!this.results.plan?.invalidReason)
                        this.loadSteps(clone(s.project),this.epoch).catch(e=>this.report('calculationError',e));
                }
            },{className:k===tab?'active':''})));
        host.replaceChildren();
        const shared=()=>{if(s.layout==='plan')this.report('sharedHint');};
        if(tab==='room')roomPanel(host,s,{shared,measure:()=>this.measureButton(),invalid:error=>{
            this.renderPanel();this.report('invalidShape',error);
        }});
        if(tab==='layout')layoutPanel(host,s,{shared});
        if(tab==='optimize')this.optimizePanel(host);
        const invalid=this.results.plan?.invalidReason||this.results.current?.invalidReason;
        if(tab==='plan')planPanel(host,s,this.steps,{
            invalid,
            measureButton:()=>this.measureButton(),search:()=>this.optimize(true),relaxations:h=>this.relaxations(h),
            renderReturns:(h,values)=>this.renderReturns(h,[this.results.current?.score||0,...values]),report:(k,e)=>this.report(k,e)
        });
    }
    renderReturns(host,returns){
        if(!returns?.length)return;
        const graphHost=element('div',null,'returns-graph');host.append(graphHost);
        this.returnsGraph=new RoomGraph(graphHost);
        this.returnsGraph.update(graphData('returns',[],{returns}),label('returns'));
    }
    optimizePanel(host){
        const s=this.session,p=s.project, opt=p.optimization;
        select(host,label('preset'),['balanced','bass','imaging','seats'],opt.preset,v=>s.edit(p=>{p.optimization.preset=v;}));
        check(host,label('symmetry'),opt.symmetry,v=>s.edit(p=>{p.optimization.symmetry=v;}));
        if(p.room.type==='living')lengthField(host,p,'frontLimit',opt.frontWallMax??.6,
            v=>s.edit(p=>{p.optimization.frontWallMax=v;}),{min:.1,max:5});
        if(p.objects.some(o=>o.type==='subwoofer'&&p.plan[o.id]))number(host,label('crossover')+' (Hz)',p.system.crossover,
            v=>s.edit(p=>{p.system.crossover=v;}),{min:20,max:250,step:1,slider:true});
        const groupedSeats=new Set(p.objects.filter(o=>o.subtype==='sofa').flatMap(o=>seatsOnSofa(p,'plan',o).map(seat=>seat.id)));
        for(const obj of p.objects.filter(o=>p.plan[o.id]&&!['exclusion','rug','curtain'].includes(o.type))){
            if((obj.channel==='R'&&opt.symmetry)||groupedSeats.has(obj.id))continue;
            const block=element('details',null,'card');block.append(element('summary',objectName(p,obj)+' · '+label(obj.mobility)));
            mobilityControls(block,s,obj,'plan');host.append(block);
        }
        actions(host,button('run',()=>this.optimize(false),{className:'primary',disabled:this.busy}));
        const result=this.searchResult;
        if(!result)return;
        if(!result.candidates.length)host.append(element('p',label(this.refreshingCandidates?'computing':'noImprovement')));
        result.candidates.forEach((c,i)=>{
            const card=element('article',null,'card'),title=label('candidate',{number:i+1});
            card.append(element('h3',title),element('p',physicalSummary(this.results.current?.physical,c.physical,c.effect)),
                element('small',label(c.robust?'robust':'uncertain')));
            card.title=label('score')+' '+Math.round(c.score);
            actions(card,button('preview',()=>this.previewCandidate(this.previewedCandidate===c?null:c)),button('apply',()=>this.applyCandidate(c)));
            card.onpointerenter=e=>{if(e.pointerType==='mouse')this.previewCandidate(c);};
            card.onpointerleave=()=>this.previewCandidate(null);
            host.append(card);
        });
        this.relaxations(host);
        if(result.treatments?.length){
            host.append(element('h2',label('treatments')));
            for(const [index,treatment] of result.treatments.entries()){
                const card=element('article',null,'card');
                card.append(element('h3',label(treatment.object.subtype||treatment.object.type)),
                    element('p',physicalSummary(index?result.treatments[index-1].physical:this.visiblePrediction()?.physical,treatment.physical,treatment.effect)),
                    element('small',actionDetails(treatment)));
                actions(card,button('apply',()=>s.edit(p=>{
                    for(const item of result.treatments.slice(0,index+1)){
                        if(!p.objects.some(o=>o.id===item.object.id))p.objects.push(clone(item.object));
                        setPlacement(p,'plan',item.object.id,item.placement);
                    }
                })));
                host.append(card);
            }
            this.renderReturns(host,result.returns);
        }
    }
    planKey(p){
        return JSON.stringify([p.plan,p.objects.filter(o=>!this.searchIds.includes(o.id))]);
    }
    refreshSearch(){
        const result=this.searchResult,p=this.session.project,key=this.planKey(p);
        if(!result)return;
        if(key===this.compositeKey)return this.searchRefresh;
        this.compositeKey=key;result.treatments=[];result.returns=[];result.candidates=[];
        result.relaxations=key===this.relaxedPlanKey?this.originalRelaxations:[];
        const current=()=>this.searchResult===result && this.searchRefresh===pending;
        this.refreshingCandidates=this.originalCandidates.length>0;
        const snapshot=clone(p),opts={mobile:mobile()};
        const refresh=async(promise,accept)=>{
            try{const data=await promise;if(data&&current())accept(data);}
            catch(error){if(current())this.report('calculationError',error);}
            finally{if(current())this.renderPanel();}
        };
        const pending=Promise.all([
            refresh(this.engine.treatments(snapshot,opts),data=>Object.assign(result,data)),
            this.originalCandidates.length && refresh(this.engine.candidates(snapshot,this.originalCandidates,opts),data=>{
                result.candidates=data;
            }).finally(()=>{if(current()){this.refreshingCandidates=false;this.renderPanel();}})
        ]);
        this.searchRefresh=pending;
        return pending;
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
                (r.setting==='mobility'?label('mobility')+' → '+label(r.value):label('frontLimit')+' → '+Math.round(r.value*100)+' cm')+
                ' · '+physicalSummary(this.results.current?.physical,r.physical,r.effect);
            host.append(node);
        }
    }
    async previewCandidate(c){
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
    applyCandidate(c){
        const s=this.session;this.previewCandidate(null);
        s.edit(p=>{for(const [id,place] of Object.entries(c.placements))if(p.plan[id])setPlacement(p,'plan',id,place);});
        s.setLayout('plan');s.setTab('plan');
    }
    async optimize(apply){
        if(this.busy)return;
        const epoch=++this.optimizeEpoch,p=clone(this.session.project);this.searchIds=p.objects.map(o=>o.id);this.searchKey=optimizationKey(p,this.searchIds);
        this.busy=true;this.searchProgress=0;this.searchResult=null;this.reported='';
        this.renderPanel();this.status();await nextFrame();
        try{
            const result=await this.engine.optimize(p,{mobile:mobile(),onProgress:v=>{
                if(epoch===this.optimizeEpoch){this.searchProgress=v;this.status();}
            }});
            if(epoch!==this.optimizeEpoch||!result)return;
            this.searchResult=result;this.originalCandidates=result.candidates.slice();this.compositeKey=this.planKey(p);
            this.searchRefresh=null;this.refreshingCandidates=false;
            this.originalRelaxations=result.relaxations;
            this.relaxedPlanKey=this.planKey({...p,plan:{...p.plan,...result.candidates[0]?.placements}});
            let pending;
            do{
                pending=this.refreshSearch();
                await pending;
            }while(epoch===this.optimizeEpoch && pending!==this.searchRefresh);
            if(epoch!==this.optimizeEpoch)return;
            if(apply){
                const candidate=result.candidates.find(c=>c.gain>MIN_PLACEMENT_GAIN);
                if(candidate)this.applyCandidate(candidate);
                else this.report('noImprovement');
            }else if(!result.candidates.length)this.report('noImprovement');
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
