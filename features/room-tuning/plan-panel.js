import { actions, button, dialog, element, label, lengthField, objectName } from './controls.js';
import { faceName, placeByWalls, wallMeasurements } from './inspectors.js';
import { roomGeometry, setPlacement } from './model.js';
import { distance } from './geometry.js';
import { worldPose } from './placement.js';

export function sameLayouts(project) {
    const a=project.current,b=project.plan;
    return Object.keys(a).length===Object.keys(b).length && Object.keys(a).every(id=>JSON.stringify(a[id])===JSON.stringify(b[id]));
}
export function finishSteps(project, ids, action, actual={}) {
    for(const id of ids) {
        if(action==='skip')setPlacement(project,'plan',id,project.current[id]);
        else {
            const placement=actual[id] || project.plan[id];
            setPlacement(project,'current',id,placement);
            setPlacement(project,'plan',id,placement);
        }
    }
    project.objects=project.objects.filter(o=>project.current[o.id]||project.plan[o.id]);
}
const db=n=>Number.isFinite(n)?n.toFixed(1)+' dB':'—';
const measure=(p,m)=>!Number.isFinite(m)?'—':p.unit==='in'?(m/.0254).toFixed(1)+' in':Math.round(m*100)+' cm';
export function actionDetails(item) {
    const effort=({move:'effortMove',household:'effortReuse',heavy:'effortHeavy',purchase:'effortBuy'})[item.effort];
    return [effort&&label(effort),label(item.robust?'robust':'uncertain'),item.optional&&label('optional')].filter(Boolean).join(' · ');
}
export function physicalSummary(before, after, effect) {
    if(effect){
        const units={dipDb:['dip','dB'],seatSpreadDb:['seatSpread','dB'],reflectionDb:['early','dB'],rt60:['rt60','s'],distanceCm:['symmetryError','cm']};
        const metric=units[effect.metric];
        if(metric && Number.isFinite(effect.before) && Number.isFinite(effect.after)){
            const [key,unit]=metric,digits=unit==='s'?2:1;
            return label(key)+' '+effect.before.toFixed(digits)+' → '+effect.after.toFixed(digits)+' '+unit+
                (Number.isFinite(effect.frequency)?' · '+Math.round(effect.frequency)+' Hz':'');
        }
    }
    if(!after)return '';
    const metric=(key,field)=>label(key)+' '+(before?db(before[field])+' → ':'')+db(after[field]);
    if(Number.isFinite(after.dipHz))return metric('dip','dipDb')+' · '+Math.round(after.dipHz)+' Hz';
    return metric('early','reflectionDb');
}

export function stepLines(project,ids) {
    const text=[];
    for(const id of ids) {
        const obj=project.objects.find(o=>o.id===id);
        if(!obj)continue;
        const from=project.current[id],to=project.plan[id];
        text.push(label(!from?'add':!to?'remove':'move')+' · '+objectName(project,obj));
        if(!to)continue;
        if(to.kind==='free') {
            const old=from?wallMeasurements(project,'current',obj):[];
            const refs=wallMeasurements(project,'plan',obj,old.length?old.map(r=>r.faceId):undefined);
            refs.forEach((r,i)=>text.push(faceName(project,r.faceId)+' · '+(old[i]?measure(project,old[i].clearance)+' → ':'')+measure(project,r.clearance)));
            if(to.z!==from?.z)text.push(label('z')+' · '+(from?measure(project,from.z)+' → ':'')+measure(project,to.z));
            const geometry=roomGeometry(project.room),next=worldPose(project,obj,to,geometry,'plan');
            const before=from&&worldPose(project,obj,from,geometry,'current');
            for(const key of ['yaw','pitch','roll'])if(next&&(!before||Math.abs(before[key]-next[key])>.001)){
                text.push(label(key)+' · '+(before?Math.round(before[key])+'° → ':'')+Math.round(next[key])+'°');
            }
        } else {
            const names=faces=>faces.map(f=>faceName(project,f)).join(' / ');
            text.push((from?.faces?names(from.faces)+' → ':'')+names(to.faces));
            for(const key of (to.kind==='face'?['u','v','gap']:to.kind==='edge'?['u']:[])){
                text.push(label(key)+' · '+(Number.isFinite(from?.[key])?measure(project,from[key])+' → ':'')+measure(project,to[key]));
            }
            if(to.kind==='face'&&(!from||from.angle!==to.angle))
                text.push(label('angle')+' · '+(Number.isFinite(from?.angle)?Math.round(from.angle)+'° → ':'')+Math.round(to.angle)+'°');
        }
        if(!from)text.push([obj.width,obj.height,obj.depth].map(v=>measure(project,v)).join(' × '));
    }
    const speakers=project.objects.filter(o=>ids.includes(o.id)&&o.type==='speaker'&&project.plan[o.id]);
    if(speakers.length===2) {
        const g=roomGeometry(project.room);
        const point=o=>worldPose(project,o,project.plan[o.id],g,'plan');
        const front=o=>{const p=point(o),axis=p.axes[1],up=p.axes[2];return {x:p.x+axis.x*o.depth/2+up.x*o.height/2,
            y:p.y+axis.y*o.depth/2+up.y*o.height/2,z:p.z+axis.z*o.depth/2+up.z*o.height/2};};
        text.push(label('spacing')+' · '+measure(project,distance(front(speakers[0]),front(speakers[1]))));
        const seat=project.objects.find(o=>o.type==='seat'&&project.plan[o.id]);
        if(seat)text.push(label('toSeat')+' · '+speakers.map(o=>label(o.channel)+' '+measure(project,distance(front(o),point(seat)))).join(' / '));
        if(speakers.every(o=>(project.plan[o.id].aim??o.aim)==='seat'))text.push(label('aimSeat'));
    }
    return text;
}
function actualDialog(session,ids) {
    const p=session.project;
    dialog(label('actual'),(host,close)=>{
        const actual={};
        for(const id of ids) {
            const obj=p.objects.find(o=>o.id===id),place=p.plan[id];
            if(!place || !obj)continue;
            host.append(element('h3',objectName(p,obj)));
            actual[id]={...place};
            if(place.kind==='free'){
                const before=p.current[id] && wallMeasurements(p,'current',obj);
                const refs=wallMeasurements(p,'plan',obj,before?.map(r=>r.faceId)),values=refs.map(r=>r.clearance);
                refs.forEach((r,i)=>lengthField(host,p,faceName(p,r.faceId),values[i],v=>{
                    values[i]=v;const {x,y}=placeByWalls(p,'plan',obj,refs,values);
                    Object.assign(actual[id],{x,y});
                }));
                if(!p.current[id]||p.current[id].z!==place.z)lengthField(host,p,'z',place.z,v=>{actual[id].z=v;});
            }else{
                for(const key of (place.kind==='face'?['u','v','gap']:place.kind==='edge'?['u']:[]))
                    lengthField(host,p,key,place[key],v=>{actual[id][key]=v;});
            }
        }
        actions(host,button('cancel',close),button('save',()=>{
            if(!host.reportValidity())return;
            session.edit(p=>finishSteps(p,ids,'done',actual));close();
        },{className:'primary'}));
    });
}
export function planPanel(host,session,steps,{measureButton,search,renderReturns,relaxations,report,invalid}) {
    const p=session.project;
    const discard=()=>session.edit(p=>finishSteps(p,Object.keys({...p.current,...p.plan}),'skip'));
    if(invalid){
        host.append(element('p',label(invalid)));
        if(!sameLayouts(p))actions(host,button('discard',discard));
        return;
    }
    if(sameLayouts(p)){
        host.append(element('p',label('noSteps')));
        actions(host,button('find',search,{className:'primary'}),button('tryPlan',()=>{
            session.setLayout('plan');session.setTab('layout');
        }),measureButton());return;
    }
    relaxations(host);
    if(!steps?.length){
        host.append(element('p',label(steps===null?'computing':'stepsUnavailable')));
        actions(host,button('discard',discard));return;
    }
    renderReturns(host,steps.map(s=>s.score));
    const all=[];
    for(const [i,step] of steps.entries()){
        const card=element('article',null,'card'), lines=stepLines(p,step.ids);
        const effect=physicalSummary(step.beforePhysical,step.physical,step.effect);
        card.append(element('h3',label('stepLabel',{number:i+1})),...lines.map(s=>element('p',s)));
        if(step.ids.length>1)card.append(element('p',label('moveTogether')));
        if(effect)card.append(element('p',effect));
        card.append(element('small',actionDetails(step)));
        actions(card,button('done',()=>session.edit(p=>finishSteps(p,step.ids,'done'))),
            button('actual',()=>actualDialog(session,step.ids),{disabled:step.ids.every(id=>!p.plan[id])}),
            button('skip',()=>session.edit(p=>finishSteps(p,step.ids,'skip'))));
        host.append(card);all.push(lines.join('\n')+(effect?'\n'+effect:''));
    }
    const ids=steps.flatMap(s=>s.ids);
    actions(host,button('completeAll',()=>session.edit(p=>finishSteps(p,ids,'done'))),
        button('discard',discard),button('copyText',async()=>{
            try{await navigator.clipboard.writeText(all.join('\n\n'));report('copied');}
            catch(error){report('clipboardError',error);}
        }));
}
