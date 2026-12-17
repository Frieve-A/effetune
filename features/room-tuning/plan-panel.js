import { actions, button, dialog, element, infoTip, label, lengthField, objectName } from './controls.js';
import { faceName, mountingFields, placeByWalls, wallMeasurements } from './inspectors.js';
import { DEFAULT_PANEL_DIMENSIONS, roomGeometry, setPlacement } from './model.js';
import { distance } from './geometry.js';
import { activeObjects, isActive, mainSeat, scenePlacement, worldPose } from './placement.js';
import { displayDelta, displayText } from './display-values.js';
import { materialBands } from './materials.js';
import { placementValid } from './validation.js';
import { METRIC_LABELS } from './prediction.js';

const physicalUnits={dipDb:['dip','dB'],seatSpreadDb:['seatSpread','dB'],reflectionDb:['early','dB'],rt60:['rt60','s'],
    distanceCm:['symmetryError','cm'],sweetSpotCm:['sweetSpot','cm']};

export function sameLayouts(project) {
    const a=project.current,b=project.plan;
    return project.objects.every(({id})=>JSON.stringify(scenePlacement(a[id]))===JSON.stringify(scenePlacement(b[id])));
}
function invalidActualPlacement(project,ids,actual) {
    if(!Object.keys(actual).length)return undefined;
    const geometry=roomGeometry(project.room);
    return ids.find(id=>{
        if(!Object.hasOwn(actual,id))return false;
        const object=project.objects.find(o=>o.id===id);
        return !object || !placementValid(actual[id],geometry,object.height);
    });
}
export function finishSteps(project, ids, action, actual={}, forecast={}) {
    if(action!=='skip'&&invalidActualPlacement(project,ids,actual))return false;
    const summary=[];
    for(const id of ids) {
        if(action==='skip')setPlacement(project,'plan',id,project.current[id]);
        else {
            const placement=actual[id] || project.plan[id];
            const from=scenePlacement(project.current[id]),to=scenePlacement(placement);
            const object=project.objects.find(o=>o.id===id);
            if(object&&JSON.stringify(from)!==JSON.stringify(to)){
                const {type,subtype,channel}=object;
                summary.push({action:!from?'add':!to?'remove':'move',type,subtype,...(channel?{channel}:{})});
            }
            setPlacement(project,'current',id,placement);
            setPlacement(project,'plan',id,placement);
        }
    }
    project.objects=project.objects.filter(o=>project.current[o.id]||project.plan[o.id]);
    if(summary.length){
        const score=value=>Number.isFinite(value)?value:null;
        (project.completedSteps??=[]).push({date:new Date().toISOString(),summary,
            before:score(forecast.before),after:score(forecast.after),estimated:forecast.estimated===true||Object.keys(actual).length>0});
    }
}

export function completionHistory(host,project) {
    if(!project.completedSteps?.length)return;
    const history=element('details',null,'completion-history');
    history.append(element('summary',label('completionHistory')));
    for(const entry of project.completedSteps.toReversed()){
        const date=new Intl.DateTimeFormat(document.documentElement.lang||undefined,{dateStyle:'medium'}).format(new Date(entry.date));
        const summary=entry.summary.map(item=>label(item.action)+' · '+objectName(project,item)).join(' / ');
        const score=value=>value===null?'—':displayText('score',value);
        const after=score(entry.after)+(entry.estimated?' '+label('forecastScore'):'');
        history.append(element('p',date+' · '+summary+' · '+score(entry.before)+' → '+after));
    }
    host.append(history);
}
export const measure=(p,m)=>!Number.isFinite(m)?'—':p.unit==='in'?displayText('length',m/.0254)+' in':displayText('length',m*100)+' cm';
export function actionDetails(item,removing=false) {
    const effort=({move:removing?null:'effortMove',household:'effortReuse',heavy:'effortHeavy',purchase:'effortBuy'})[item.effort];
    const details=element('small');
    for (const key of [effort,item.robust?'robust':'uncertain',item.optional?'optional':null].filter(Boolean)) {
        if (details.childNodes.length) details.append(' · ');
        const part=element('span',label(key));
        if (key!==effort) part.append(infoTip(label(key+'Help')));
        details.append(part);
    }
    return details;
}

export function physicalSummary({ beforeScore, score, beforePhysical, physical, effect }) {
    const metric=effect && physicalUnits[effect.metric];
    if (metric && Number.isFinite(effect.before) && Number.isFinite(effect.after)) {
        const [key,unit]=metric;
        const frequency=value=>displayText('wholeFrequency',value)+' Hz';
        const extra=effect.metric==='dipDb'?' · '+frequency(beforePhysical?.dipHz)+' → '+frequency(physical?.dipHz):'';
        return label(key)+' '+displayText(effect.metric,effect.before)+' → '+displayText(effect.metric,effect.after)+' '+unit+extra;
    }
    const change=displayDelta('score',beforeScore,score);
    return change===null?'':label('score')+' '+displayText('score',beforeScore)+' → '+displayText('score',score)+
        ' ('+(change>0?'+':'')+displayText('score',change)+')';
}

function changedLine(text,title,before,after) {
    if (before===after) return;
    text.push(title+' · '+(before==null?'':before+' → ')+after);
}

function mountingDetails(project,object,from,to,geometry) {
    const text=[];
    const names=faces=>faces.map(f=>faceName(project,f)).join(' / ');
    const before=from?.faces?names(from.faces):null,after=names(to.faces);
    if(before!==after && (before || object.type!=='trap'))text.push(before?before+' → '+after:after);
    const sameMount=from?.kind===to.kind && from.faces.length===to.faces.length && from.faces.every(face=>to.faces.includes(face));
    const length=(value,origin)=>Number.isFinite(value)?measure(project,value-origin):null;
    const angle=value=>Number.isFinite(value)?displayText('angle',value)+'°':null;
    for(const [key,title,origin=0] of mountingFields(project,to,{geometry})){
        changedLine(text,label(title),sameMount?length(from[key],origin):null,length(to[key],origin));
    }
    if(to.kind==='face')changedLine(text,label('angle'),sameMount?angle(from.angle):null,angle(to.angle));
    if(!text.length && object.type!=='trap')text.push(after);
    return text;
}

function movementDetails(project,obj,fromLayout,toLayout) {
    const text=[];
    const from=scenePlacement(project[fromLayout][obj.id]),to=scenePlacement(project[toLayout][obj.id]);
    if(!to)return text;
    const geometry=roomGeometry(project.room);
    if(to.kind==='free') {
        const length=value=>Number.isFinite(value)?measure(project,value):null;
        const angle=value=>Number.isFinite(value)?displayText('angle',value)+'°':null;
        const old=from?.kind==='free'?wallMeasurements(project,fromLayout,obj):[];
        const refs=wallMeasurements(project,toLayout,obj,old.length?old.map(r=>r.faceId):undefined);
        for(const [i,r] of refs.entries())changedLine(text,faceName(project,r.faceId),length(old[i]?.clearance),length(r.clearance));
        changedLine(text,label('z'),length(from?.z),length(to.z));
        const next=worldPose(project,obj,to,geometry,toLayout);
        const before=from&&worldPose(project,obj,from,geometry,fromLayout);
        for(const key of ['yaw','pitch','roll'])if(next&& (before || next[key]))changedLine(text,label(key),angle(before?.[key]),angle(next[key]));
        if(!text.length && refs.length)text.push(faceName(project,refs[0].faceId)+' · '+length(refs[0].clearance));
    } else text.push(...mountingDetails(project,obj,from,to,geometry));
    if(!from)text.push(treatmentSize(project,obj));
    return text;
}

const treatmentSize=(project,object)=>[object.width,object.height,object.depth].map(v=>measure(project,v)).join(' × ');

export function treatmentDetails(project,{object,placement}) {
    const placementLines=placement.faces?.length?mountingDetails(project,object,null,placement,roomGeometry(project.room)):[];
    return [treatmentSize(project,object),...placementLines];
}

export function candidateMoves(project,placements) {
    const preview={...project,recommendation:{...project.plan,...placements}};
    return Object.keys(placements).map(id=>{
        const object=project.objects.find(o=>o.id===id);
        if (!object) return '';
        const [first]=movementDetails(preview,object,'plan','recommendation');
        return objectName(project,object)+(first?' · '+first:'');
    }).filter(Boolean).join(' · ');
}

export function stepLines(project,ids) {
    const text=[];
    for(const id of ids) {
        const obj=project.objects.find(o=>o.id===id);
        if(!obj)continue;
        const from=scenePlacement(project.current[id]),to=scenePlacement(project.plan[id]);
        if(!from && !to)continue;
        text.push(label(!from?'add':!to?'remove':'move')+' · '+objectName(project,obj));
        text.push(...movementDetails(project,obj,'current','plan'));
    }
    const speakers=activeObjects(project,'plan').filter(o=>ids.includes(o.id)&&o.type==='speaker');
    if(speakers.length===2) {
        const g=roomGeometry(project.room);
        const point=o=>worldPose(project,o,project.plan[o.id],g,'plan');
        const front=o=>{const p=point(o),axis=p.axes[1],up=p.axes[2];return {x:p.x+axis.x*o.depth/2+up.x*o.height/2,
            y:p.y+axis.y*o.depth/2+up.y*o.height/2,z:p.z+axis.z*o.depth/2+up.z*o.height/2};};
        text.push(label('spacing')+' · '+measure(project,distance(front(speakers[0]),front(speakers[1]))));
        const seat=mainSeat(project,'plan');
        if(seat)text.push(label('toSeat')+' · '+speakers.map(o=>label(o.channel)+' '+measure(project,distance(front(o),point(seat)))).join(' / '));
        if(speakers.every(o=>(project.plan[o.id].aim??o.aim)==='seat')){
            const offsets=speakers.filter(o=>project.plan[o.id].yaw).map(o=>label(o.channel)+' '+displayText('angle',project.plan[o.id].yaw)+'°');
            text.push(label('aimSeat')+(offsets.length?' · '+label('aimOffset')+' '+offsets.join(' / '):''));
        }
    }
    return text;
}
function actualDialog(session,ids,forecast) {
    const p=session.project;
    dialog(label('actual'),(host,close)=>{
        const actual={},edgeFields=new Map();
        const feedback=element('p');feedback.hidden=true;feedback.setAttribute('role','alert');
        for(const id of ids) {
            const obj=p.objects.find(o=>o.id===id),place=scenePlacement(p.plan[id]),current=scenePlacement(p.current[id]);
            if(!place || !obj)continue;
            host.append(element('h3',objectName(p,obj)));
            actual[id]={...place};
            if(place.kind==='free'){
                const before=current && wallMeasurements(p,'current',obj);
                const refs=wallMeasurements(p,'plan',obj,before?.map(r=>r.faceId)),values=refs.map(r=>r.clearance);
                refs.forEach((r,i)=>lengthField(host,p,faceName(p,r.faceId),values[i],v=>{
                    values[i]=v;const {x,y}=placeByWalls(p,'plan',obj,refs,values);
                    Object.assign(actual[id],{x,y});
                }));
                if(!current||current.z!==place.z)lengthField(host,p,'z',place.z,v=>{actual[id].z=v;});
            }else{
                for(const [key,title,origin=0] of mountingFields(p,place)){
                    const field=lengthField(host,p,title,place[key]-origin,v=>{actual[id][key]=v+origin;});
                    if(place.kind==='edge'&&key==='u')edgeFields.set(id,field);
                }
            }
        }
        host.append(feedback);
        actions(host,button('cancel',close),button('save',()=>{
            if(!host.reportValidity())return;
            const invalid=invalidActualPlacement(session.project,ids,actual);
            if(invalid){
                const field=edgeFields.get(invalid),message=label('mapBlockedOutside');
                if(field){field.setCustomValidity(message);field.reportValidity();}
                else{feedback.textContent=message;feedback.hidden=false;}
                return;
            }
            session.edit(p=>finishSteps(p,ids,'done',actual,forecast));close();
        },{className:'primary'}));
    });
}
export function absorptionPanelCount(value,panel) {
    if(!(value>0))return 0;
    const [width,,height]=DEFAULT_PANEL_DIMENSIONS;
    const object=panel??{type:'panel',subtype:'panel',width,height};
    const coefficients=materialBands(object);
    const equivalent=(coefficients[2]+coefficients[3])/2*object.width*object.height;
    return Math.ceil(value/equivalent);
}

export function absorptionShortfallText(value,panel) {
    const count=absorptionPanelCount(value,panel);
    return count?label('absorptionPanelCount',{count}):'';
}

export function planActions(host,title,...buttons) {
    const section=element('section',null,'plan-actions');
    section.append(element('h3',label(title)));
    actions(section,...buttons);
    host.append(section);
}

export function planPanel(host,session,steps,{search,findCandidates,tryPlan,busy,renderReturns,relaxations,report,invalid,absorptionShortfall,currentScore}) {
    const p=session.project;
    const discard=()=>session.edit(p=>finishSteps(p,Object.keys({...p.current,...p.plan}),'skip'));
    if(invalid){
        host.append(element('p',label(invalid)));
        if(!sameLayouts(p))planActions(host,'plan',button('discard',discard,{className:'discard'}));
        return;
    }
    const panel=activeObjects(p,'plan').find(o=>['panel','freestanding'].includes(o.subtype)&&!isActive(p.current[o.id]));
    const shortfall=absorptionShortfallText(absorptionShortfall,panel);
    if(shortfall)host.append(element('p',shortfall));
    if(sameLayouts(p)){
        host.append(element('p',label('noSteps')));
        planActions(host,'plan',button('find',search,{className:'primary',disabled:busy}),
            button('tryPlan',tryPlan),button('run',findCandidates,{disabled:busy}));return;
    }
    relaxations(host);
    if(!steps?.length){
        host.append(element('p',label(steps===null?'computing':'stepsUnavailable')));
        planActions(host,'plan',button('discard',discard,{className:'discard'}));return;
    }
    renderReturns(host,steps.map(s=>s.score));
    const all=[];
    for(const [i,step] of steps.entries()){
        const card=element('article',null,'card plan-step'), lines=stepLines(p,step.ids);
        const preview=button('showStep',()=>{
            session.stepPreview=session.stepPreview===step?null:step;
            session.notify('view');
        },{className:'step-preview'});
        preview.setAttribute('aria-pressed',String(session.stepPreview===step));
        const change=step.effect?physicalSummary(step):'';
        const gain=displayDelta('score',step.beforeScore,step.score);
        const score=gain===null?'':label('score')+' '+(gain>0?'+':'')+displayText('score',gain);
        const worse=physicalUnits[step.worse]?.[0]??METRIC_LABELS[step.worse];
        const summary=[change,score,worse&&label('stepWorse',{metric:label(worse)})].filter(Boolean).join(' · ');
        const effect=summary?label('includingStep',{change:summary}):'';
        const header=element('header');
        header.append(element('h3',label('stepLabel',{number:i+1})),preview);
        card.append(header,...lines.map(s=>element('p',s)));
        const goal=physicalUnits[step.effect?.metric]?.[0];
        if(goal&&step.gain>0)card.append(element('small',label('stepPurpose',{metric:label(goal)})));
        if(step.ids.length>1)card.append(element('p',label('moveTogether')));
        if(effect)card.append(element('p',effect));
        const removing=step.ids.every(id=>!isActive(p.plan[id]));
        card.append(actionDetails(step,removing));
        // A later card's displayed score includes earlier steps that may still be pending.
        const after=i===0?step.score:Math.min(100,Math.max(0,currentScore+(step.score-step.beforeScore)));
        const forecast={before:currentScore,after,estimated:i>0};
        actions(card,button('done',()=>session.edit(p=>finishSteps(p,step.ids,'done',{},forecast)),{className:'primary'}),
            button('actual',()=>actualDialog(session,step.ids,forecast),{disabled:removing}),
            button('stepCancel',()=>session.edit(p=>finishSteps(p,step.ids,'skip')),{className:'discard'}));
        host.append(card);all.push(lines.join('\n')+(effect?'\n'+effect:''));
    }
    const ids=steps.flatMap(s=>s.ids);
    planActions(host,'plan',button('completeAll',()=>session.edit(p=>finishSteps(p,ids,'done',{},{before:currentScore,after:steps.at(-1).score}))),
        button('discard',discard,{className:'discard'}));
    return button('copyText',async()=>{
        try{await navigator.clipboard.writeText(all.join('\n\n'));report('copied');}
        catch(error){report('clipboardError',error);}
    });
}
