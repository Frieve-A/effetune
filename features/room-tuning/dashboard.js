import { byId, actions, button, check, element, infoTip, label, objectName, select, setTabs } from './controls.js';
import { graphData, modeLabel, nearestDecayMode, RoomGraph, selectableModes } from './graphs.js';
import { faceName } from './inspectors.js';
import { measuredSeries, overlaySeries, usesMeasuredResponse } from './measurement.js';
import { TRANSLATED_LANGUAGE_CODES } from '../../js/language-options.js';
import { displayDelta, displayText, displayValue } from './display-values.js';
import { activeObjects } from './placement.js';
import { roomGeometry } from './model.js';
import { METRICS, METRIC_LABELS } from './prediction.js';

export { selectableModes } from './graphs.js';
const scoreText=value=>label('scoreOutOf',{score:displayText('score',value)});
export function scoreIndicator(score) {
    const shown=displayValue('score',score);
    if(shown===null)return null;
    const [key,symbol]=shown>=75?['scoreGood','●']:shown>=50?['scoreFair','◆']:['scorePoor','▲'];
    const dot=element('span',symbol,'score-indicator '+key);
    dot.title=label(key);
    dot.setAttribute('aria-label',label(key));
    return dot;
}
const scoreGuide=()=>label('scoreBands',{good:75,fair:50});
function modeAxis(project,mode) {
    const {solids,openings}=project.room;
    const room=solids[0];
    if(!mode||solids.length!==1||openings.some(opening=>opening.type==='open')||
        room.vertices.length!==4||room.tops.length!==1||room.tops[0].slope||
        new Set(room.vertices.map(v=>v.x)).size!==2||new Set(room.vertices.map(v=>v.y)).size!==2||
        Object.values(room.rotation).some(value=>value!==0))return null;
    const {min,max}=roomGeometry(project.room).bounds;
    const axes=[['width',max.x-min.x],['depth',max.y-min.y],['height',max.z-min.z]];
    const matching=axes.filter(([,dimension])=>{
        const order=2*dimension*mode.frequency/343;
        return order>=0.92&&Math.abs(order-Math.round(order))<.08;
    });
    return matching.length===1?matching[0][0]:null;
}

export function roomTuningHelpUrl(language) {
    const directory = TRANSLATED_LANGUAGE_CODES.includes(language) ? 'i18n/' + language + '/' : '';
    return 'https://effetune.frieve.com/docs/' + directory + 'room-tuning.html';
}

function predictionGuideLink() {
    const link = element('a', label('predictionGuide'));
    link.href = roomTuningHelpUrl(document.documentElement.lang);
    link.target = '_blank';
    link.rel = 'noopener noreferrer';
    if (typeof window.electronAPI?.openExternalUrl === 'function') link.onclick = event => {
        event.preventDefault();
        window.electronAPI.openExternalUrl(link.href).catch(error => console.warn('Could not open Room Tuning help', error));
    };
    return link;
}

export class Dashboard {
    constructor(page) {
        this.page=page;this.kind='response';this.seat=null;this.source='combined';this.full=false;this.mode=null;
        this.comparison='byLayout';this.graphLayout='current';
        this.hoveredReflection=null;
        this.graph=new RoomGraph(byId('graph-host'),hz=>{
            if(this.kind!=='decay')return;
            const mode=nearestDecayMode(this.page.visiblePrediction(),hz);
            if(!mode)return;
            this.selectMode(mode.index);
        },reflection=>{
            if(reflection===this.hoveredReflection)return;
            this.hoveredReflection=reflection;
            if(page.overlay==='reflections')page.updateOverlay();
        });
    }
    selectMode(index) {
        this.mode=index;
        this.page.setPressureOverlay(index!==null);
        this.render();
        this.page.updateOverlay();
    }
    display(kind) {
        this.kind=kind;this.render();this.page.updateOverlay();
    }
    loadOverlay(state,key,load) {
        state[key+'Pending']=true;
        Promise.resolve().then(load).then(value=>{state[key]=value;}).catch(error=>{
            state[key+'Failed']=true;
            console.warn('Could not read the measurement overlay',error);
        }).finally(()=>{
            state[key+'Pending']=false;
            if(this.overlay===state && this.overlaySession===this.page.session)this.render();
        });
    }
    measurementOverlay(host,measurements,active,current,focus) {
        if(this.overlaySession!==this.page.session){
            this.overlaySession=this.page.session;this.overlay=null;
        }
        const response=usesMeasuredResponse(this.kind);
        const available=measurements.list.filter(item=>!response||item.hasFr);
        const choices=[['',label('noMeasurementOverlay')]];
        if(this.kind==='response'&&active)choices.push(['assigned',label('assignedMeasurementOverlay')]);
        choices.push(...available.map(item=>['measure:'+item.id,item.name]));
        if(choices.length===1)return null;
        const choice=this.overlay?.choice??(this.kind==='response'&&active?'assigned':'');
        const picker=select(host,label('measurementOverlay'),choices,choices.some(([key])=>key===choice)?choice:'',v=>{
            this.overlay={choice:v,series:new Map()};this.render();
        });
        this.overlayPicker=picker;
        if(focus==='measurement')picker.focus({preventScroll:true});
        if(picker.value==='assigned')return active&&measuredSeries(measurements.cache.get(active.measurementId),current,active);
        if(!picker.value)return null;

        const state=this.overlay,id=picker.value.slice('measure:'.length);
        const message=key=>{
            const status=element('small',label(key));status.setAttribute('role','status');host.append(status);
            return null;
        };
        if(state.dataFailed||(!response&&state.irsFailed))return message('calibrationReadError');
        if(state.data===undefined&&!state.dataPending)this.loadOverlay(state,'data',()=>measurements.data(id));
        if(state.dataPending)return message('loadingMeasurementOverlay');
        if(!state.data)return message('calibrationReadError');
        let record,point;
        if(!response){
            if(state.irs===undefined&&!state.irsPending)this.loadOverlay(state,'irs',()=>measurements.store.getImpulseResponses(id));
            if(state.irsPending)return message('loadingMeasurementOverlay');
            const records=new Map(state.irs.filter(ir=>ir.data?.length).map(ir=>[ir.pointId,ir]));
            const points=(state.data.points||[]).map((p,i)=>({id:p.pointId,name:p.name||String(i+1)}))
                .filter(p=>records.has(p.id));
            if(!points.length)return message('measurementOverlayNeedsIr');
            point=points.find(p=>p.id===state.pointId)||points[0];
            record=records.get(point.id);
            if(points.length>1){
                this.overlayPointPicker=select(host,label('measurementOverlayPoint'),
                    points.map(p=>[String(p.id),p.name]),String(point.id),v=>{
                        state.pointId=points.find(p=>String(p.id)===v).id;this.render();
                    });
                if(focus==='point')this.overlayPointPicker.focus({preventScroll:true});
            }
        }
        const key=response?'response':this.kind+':'+point.id;
        if(!state.series.has(key)){
            const name=point?state.data.name+' · '+point.name:state.data.name;
            state.series.set(key,overlaySeries(this.kind,{...state.data,name},record));
        }
        return state.series.get(key)||message('noMeasurementOverlayData');
    }
    render() {
        const { session, results, previewPrediction, measurements }=this.page;
        const p=session.project, current=results.current,plan=results.plan;
        const visible=this.page.visiblePrediction() || current;
        const seats=activeObjects(p,session.layout).filter(o=>o.type==='seat');
        const sources=[...new Set((visible?.responses||[]).map(r=>r.source))];
        if(!seats.some(o=>o.id===this.seat))this.seat=seats[0]?.id;
        if(sources.length && !sources.includes(this.source))this.source='combined';
        const tabs=['response',...(seats.length>1?['seatGraph']:[]),'reflectionGraph','reverb','decay'];
        if(!tabs.includes(this.kind))this.kind='response';
        setTabs(byId('graph-tabs'),tabs.map(k=>button(k,()=>this.display(k),{className:k===this.kind?'active':''})));
        const controls=byId('graph-controls');
        const restoreModeFocus=this.modePicker===document.activeElement;
        const overlayFocus=this.overlayPicker===document.activeElement?'measurement':
            this.overlayPointPicker===document.activeElement?'point':null;
        this.modePicker=null;
        this.overlayPicker=null;this.overlayPointPicker=null;
        controls.replaceChildren();
        const modes=selectableModes(visible);
        if(!modes.some(mode=>mode.index===this.mode))this.mode=this.page.pressureRequested?(modes[0]?.index??null):null;
        const response=usesMeasuredResponse(this.kind);
        const byChannel=response&&this.comparison==='byChannel';
        if(response) {
            if(this.kind==='response' && seats.length)select(controls,label('seat'),seats.map(o=>[o.id,objectName(p,o)]),this.seat,v=>{this.seat=v;this.render();});
            select(controls,label('compare'),['byLayout','byChannel'],this.comparison,v=>{
                this.comparison=v;this.graphLayout=session.layout;this.render();
            });
            if(byChannel){
                if(!previewPrediction&&this.graphLayout==='preview')this.graphLayout=session.layout;
                const layouts=['current','plan'];
                if(previewPrediction)layouts.push('preview');
                select(controls,label('graphLayout'),layouts,this.graphLayout,v=>{this.graphLayout=v;this.render();});
            }else if(sources.length)select(controls,label('source'),sources,this.source,v=>{this.source=v;this.render();});
            check(controls,label('fullRange'),this.full,v=>{this.full=v;this.render();});
        }else if(this.kind==='decay') {
            if(modes.length)this.modePicker=select(controls,label('pressure'),[['','—'],...modes.map(m=>[String(m.index),modeLabel(m.frequency)])],
                this.mode===null?'':String(this.mode),v=>this.selectMode(v===''?null:Number(v)));
            if(restoreModeFocus)this.modePicker?.focus({preventScroll:true});
        }
        const active=byChannel?null:measurements.active(p,this.seat,this.source);
        const measured=this.measurementOverlay(controls,measurements,active,current,overlayFocus);
        actions(controls,button('copyImage',()=>this.graph.copy().then(()=>this.page.report('copied')).catch(e=>this.page.report('clipboardError',e)),{disabled:!current}));
        const datasets=[];
        if(byChannel){
            const prediction={current,plan:plan??current,preview:previewPrediction}[this.graphLayout];
            for(const source of ['L','R'])datasets.push({name:label(this.graphLayout)+' · '+label(source),prediction,source});
        }else{
            const name=measured&&!measured.measuredAxis?label('predicted')+' · '+label('current'):label('current');
            datasets.push({name,prediction:current});
            if(plan)datasets.push({name:label('plan'),prediction:plan});
            if(previewPrediction)datasets.push({name:label('preview'),prediction:previewPrediction});
        }
        const data=graphData(this.kind,datasets,{seat:this.seat,source:this.source,full:this.full,measured,
            mode:this.mode,activePrediction:visible,faceName:id=>faceName(p,id)});
        if(measured?.measuredAxis&&!data.lines.includes(measured)){
            const status=element('small',label('noMeasurementOverlayData'));status.setAttribute('role','status');
            controls.append(status);
        }
        if(data.bandHelp.length){
            const bandHints=element('div');
            bandHints.append(...data.bandHelp.map(key=>element('p',label(key))));
            controls.append(infoTip(bandHints));
        }
        this.graph.update(data,label(this.kind));
        this.metrics();
    }
    metrics() {
        const {results,session,previewPrediction}=this.page,host=byId('metrics'),summary=byId('mobile-summary');
        host.replaceChildren(element('h2',label('results')),predictionGuideLink());
        const cur=results.current?.physical,comparison=previewPrediction||results.plan,plan=comparison?.physical;
        const p=session.project,visible=previewPrediction||this.page.visiblePrediction()||results.current;
        if(previewPrediction)host.append(element('p',label('candidatePreview')));
        for(const [layout,result] of Object.entries(results)){
            if(result?.invalidReason){
                const message=(results.plan?label(layout)+' · ':'')+label(result.invalidReason);
                host.append(element('p',message));summary.textContent=message;return;
            }
        }
        const placed=activeObjects(p,session.layout),missing=type=>!placed.some(o=>o.type===type);
        if(missing('seat')||missing('speaker')||!cur){
            const key=missing('seat')?'noSeat':missing('speaker')?'noSpeaker':this.page.predictionError||'computing';
            host.append(element('p',label(key)));summary.textContent=label(key);return;
        }
        const row=(key,quantity,a,b,unit,extra='',metric='score')=>{
            if(!Number.isFinite(a)&&!Number.isFinite(b))return;
            const item=element('div',null,'metric'), change=displayDelta(quantity,a,b);
            const suffix=unit?' '+unit:'';
            const format=value=>quantity==='score'?scoreText(value):displayText(quantity,value)+suffix;
            const compare=plan?' → '+format(b)+(change!==null?' ('+(change>0?'+':'')+displayText(quantity,change)+')':''):'';
            const name=element('span',label(key));
            const score=metric==='score'?visible.score:visible.metrics[metric];
            const indicator=scoreIndicator(score);
            if(indicator)name.prepend(indicator);
            const help=element('div');
            help.append(element('p',label(key+'Help')));
            const direction=({dip:'higherIsBetter',seatSpread:'lowerIsBetter',early:'lowerIsBetter',
                rt60:'closerToTarget',symmetryError:'lowerIsBetter',sweetSpot:'higherIsBetter'})[key];
            if(direction)help.append(element('p',label(direction)+' · '+scoreText(score)));
            else{
                const parts=METRICS.filter(key=>Number.isFinite(visible.metrics[key]))
                    .map(key=>({value:visible.metrics[key],name:METRIC_LABELS[key],weight:visible.weights[key]}));
                const total=parts.reduce((sum,part)=>sum+part.weight,0);
                const list=element('ul');
                list.append(...parts.map(part=>element('li',label(part.name)+' · '+scoreText(part.value)+
                    ' ('+displayText('weight',100*part.weight/total)+'%)')));
                help.append(element('p',label('scoreBreakdown')),list);
                const deductions=parts.filter(part=>part.weight>0)
                    .sort((a,b)=>b.weight*(100-b.value)-a.weight*(100-a.value)).slice(0,2);
                if(deductions.length)help.append(element('p',label('scoreLimiters')+' · '+deductions.map(part=>label(part.name)).join(' · ')));
            }
            help.append(element('p',scoreGuide()));
            name.append(infoTip(help));
            item.append(name,element('span',format(a)+compare+extra));host.append(item);
        };
        const dipFrequency = physical => displayText('wholeFrequency',physical?.dipHz)+' Hz';
        const angle = physical => displayText('angle',physical?.angleDegrees)+'°';
        row('dip','dipDb',cur.dipDb,plan?.dipDb,'dB',' · '+dipFrequency(cur)+(plan?' → '+dipFrequency(plan):''),'bass');
        row('seatSpread','seatSpreadDb',cur.seatSpreadDb,plan?.seatSpreadDb,'dB','','seats');
        row('early','reflectionDb',cur.reflectionDb,plan?.reflectionDb,'dB',cur.strongestFace?' · '+faceName(p,cur.strongestFace):'','reflections');
        row('rt60','rt60',cur.rt60,plan?.rt60,'s',' · '+label('target')+' '+displayText('rt60',cur.targetMin)+'–'+displayText('rt60',cur.targetMax)+' s','reverb');
        const mode=selectableModes(visible).reduce((longest,item)=>!longest||item.seconds>longest.seconds?item:longest,null);
        const axis=modeAxis(p,mode);
        if(axis){
            const cause=button('causeMode',()=>{
                if(document.body.classList.contains('layout-mobile'))session.setTab('graphs');
                this.kind='decay';this.selectMode(mode.index);
            },{className:'mode-cause'});
            cause.textContent=label('causeMode',{axis:label(axis)});
            host.append(cause);
        }
        row('symmetryError','distanceCm',cur.distanceCm,plan?.distanceCm,'cm',' · '+angle(cur)+(plan?' → '+angle(plan):''),'symmetry');
        row('sweetSpot','sweetSpotCm',cur.sweetSpotCm,plan?.sweetSpotCm,'cm','','sweetSpot');
        row('score','score',results.current.score,comparison?.score,'');
        const overview=button('results',()=>session.setTab('graphs'));
        overview.replaceChildren(...METRICS.map(key=>({dot:scoreIndicator(visible.metrics[key]),key:METRIC_LABELS[key]}))
            .filter(item=>item.dot).map(({dot,key})=>{
                const name=element('span',label(key));name.prepend(dot);return name;
            }),element('span',label('score')+' '+scoreText(visible.score)));
        summary.replaceChildren(overview);
    }
    dispose(){this.graph.dispose();}
}
