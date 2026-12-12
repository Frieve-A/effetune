import { openMeasurementStore } from '../../js/measurement-store/client.js';
import { actions, button, dialog, element, infoTip, label, objectName, select } from './controls.js';
import { baseGeometry, sceneObjects } from './acoustics.js';
import { activeObjects, wallReferences, worldPose } from './placement.js';
import { faceName } from './inspectors.js';
import { OCTAVES } from './materials.js';
import { measuredDecay } from './calibration.js';
import { measure } from './plan-panel.js';
import { displayText } from './display-values.js';

export function assignmentPositions(project, seatId, source) {
    const relevant=sceneObjects(project,'current').filter(o=>
        (o.id===seatId || (o.type==='speaker' && (source==='combined'||source===o.channel)) ||
        (o.type==='subwoofer' && (source==='Sub'||source==='combined'))));
    return relevant.map(({id,center,pose,type,delayMs,gainDb,polarity})=>{
        const position=[id,center.x,center.y,center.z,pose.yaw,pose.pitch];
        if(type==='subwoofer' && (delayMs!=null || (gainDb??0)!==0 || (polarity??1)!==1))
            position.push(delayMs??null,gainDb??0,polarity??1);
        return position;
    });
}

export function measuredSeries(data, prediction, assignment) {
    const pairs=data?.averageFrequencyResponse;
    const response=prediction?.responses.find(r=>r.seatId===assignment.seatId && r.source===assignment.source);
    if(!pairs?.length || !response)return null;
    const usable=pairs.filter(([hz,db])=>hz>0 && Number.isFinite(db));
    if(!usable.length)return null;
    let sum=0,count=0,j=0;
    const freqs=prediction.frequencies;
    for(const [hz,db] of usable) {
        if(hz<freqs[0] || hz>Math.min(freqs.at(-1),300))continue;
        while(j+1<freqs.length && freqs[j+1]<hz)j++;
        const next=Math.min(j+1,freqs.length-1), a=response.levels[j], b=response.levels[next];
        const f=next===j?0:Math.log(hz/freqs[j])/Math.log(freqs[next]/freqs[j]);
        if(Number.isFinite(a)&&Number.isFinite(b)){sum+=a+(b-a)*f-db;count++;}
    }
    if(!count)return null;
    return {name:label('measured')+' · '+data.name,xs:usable.map(p=>p[0]),ys:usable.map(p=>p[1]+sum/count)};
}

export const usesMeasuredResponse=kind=>kind==='response'||kind==='seatGraph';

export function overlaySeries(kind, data, ir) {
    let pairs;
    if(usesMeasuredResponse(kind)){
        pairs=data?.averageFrequencyResponse?.filter(([hz,db])=>Number.isFinite(hz)&&hz>0&&Number.isFinite(db));
    }else if(ir?.data?.length && ir.sampleRate>0 && Number.isSafeInteger(ir.onsetIndex) &&
        ir.onsetIndex>=0 && ir.onsetIndex<ir.data.length){
        if(kind==='reflectionGraph')pairs=reflectionEnergy(ir);
        else pairs=measuredDecay(ir.data.subarray(ir.onsetIndex),ir.sampleRate,kind==='decay');
    }
    if(!pairs?.some(([,value])=>Number.isFinite(value)))return null;
    const decay=kind==='reverb'||kind==='decay';
    return {name:label('measured')+' · '+data.name,xs:pairs.map(p=>p[0]),ys:pairs.map(p=>p[1]),
        measuredAxis:true,points:decay,connectPoints:decay};
}

function reflectionEnergy({data,sampleRate,onsetIndex}) {
    const width=Math.max(1,Math.round(sampleRate*.0001));
    const half=Math.floor(width/2),step=Math.max(1,Math.round(sampleRate*.00005));
    const energy=center=>{
        const start=center-half;
        let sum=0;
        for(let i=Math.max(0,start);i<Math.min(data.length,start+width);i++)sum+=data[i]**2;
        return sum;
    };
    const direct=energy(onsetIndex);
    if(!(direct>0))return [];
    const pairs=[];
    const last=Math.min(Math.floor(sampleRate*.1),data.length-onsetIndex-width+half);
    for(let offset=step;offset<=last;offset+=step){
        if(offset<=half)continue;
        const power=energy(onsetIndex+offset);
        pairs.push([offset*1000/sampleRate,power>0?10*Math.log10(power/direct):null]);
    }
    return pairs;
}

function calibrationTable(calibration) {
    const table=element('table',null,'calibration-table');
    const headers=element('tr');
    for(const key of ['frequency','calibrationBefore','measured','calibrationAfter']){
        const cell=element('th',label(key));cell.scope='col';headers.append(cell);
    }
    const head=element('thead');head.append(headers);table.append(head);
    const body=element('tbody');
    OCTAVES.forEach((frequency,index)=>{
        const row=element('tr'),heading=element('th',frequency+' Hz');heading.scope='row';row.append(heading);
        for(const values of [calibration.before,calibration.measured,calibration.after]){
            const time=values?.[index];row.append(element('td',Number.isFinite(time)?displayText('seconds',time)+' s':'—'));
        }
        body.append(row);
    });
    table.append(body);return table;
}

export class Measurements {
    constructor(){this.store=null;this.list=[];this.cache=new Map();}
    async open(){
        this.store=await openMeasurementStore();
        this.list=this.store?.listMeasurements({includeSpeakerDistortion:false})||[];
    }
    async data(id) {
        if(!this.store||!this.list.some(item=>item.id===id))return null;
        if(!this.cache.has(id))this.cache.set(id,await this.store.getMeasurement(id));
        return this.cache.get(id);
    }
    active(project,seatId,source) {
        return project.assignments.find(a=>a.seatId===seatId && a.source===source &&
            this.list.some(item=>item.id===a.measurementId) &&
            JSON.stringify(a.positions)===JSON.stringify(assignmentPositions(project,seatId,source)));
    }
    show(session,engine,prediction,onAssign,report,{selection,review,onCalibration}={}) {
        const p=session.project,placed=activeObjects(p,'current'),seats=placed.filter(o=>o.type==='seat');
        if(!this.list.length || !seats.length)return;
        const previous=selection||p.assignments.at(-1);
        const sources=['combined',...new Set(placed.filter(o=>o.type==='speaker'||o.type==='subwoofer')
            .map(o=>o.type==='speaker'?o.channel:'Sub'))];
        const show=(id,seatId,source)=>dialog(label('verify'),(form,close)=>{
            const feedback=element('p');feedback.hidden=true;feedback.setAttribute('role','status');
            const current=()=>feedback.isConnected && form.closest('dialog').open && session.project===p;
            const inform=(key,error)=>{
                if(!current())return;
                feedback.hidden=false;feedback.textContent=label(key);report(key,error);
            };
            select(form,label('measurement'),this.list.map(m=>[m.id,m.name]),id,v=>show(v,seatId,source));
            select(form,label('seat'),seats.map(o=>[o.id,objectName(p,o)]),seatId,v=>show(id,v,source));
            select(form,label('source'),sources,source,v=>show(id,seatId,v));
            const assignment={measurementId:id,seatId,source,positions:assignmentPositions(p,seatId,source)};
            const seat=seats.find(o=>o.id===seatId),geometry=baseGeometry(p);
            const pose=worldPose(p,seat,p.current[seatId],geometry);
            if(pose){
                const position=[label('microphonePosition'),label('earHeight')+' '+measure(p,p.current[seatId].z),
                    ...wallReferences(geometry,pose).map(ref=>faceName(p,ref.faceId)+' '+measure(p,ref.distance))];
                form.append(element('p',position.join(' · ')));
                actions(form,button('showMicrophonePosition',()=>{
                    const changed=session.layout!=='current';
                    close();session.setLayout('current');session.setSelection([seatId]);session.setTab('layout');
                    if(changed)report('currentEditing');
                }));
            }
            if(review&&selection?.measurementId===id&&selection.seatId===seatId&&selection.source===source)
                form.append(calibrationTable(review));
            form.append(feedback);
            const save=(project)=>{project.assignments=project.assignments.filter(a=>a.seatId!==seatId||a.source!==source);project.assignments.push(assignment);};
            const assign=async()=>{
                try {
                    const data=await this.data(id);
                    if(!current())return;
                    if(!data)throw Error('Measurement unavailable');
                    session.edit(save);onAssign(seatId,source);close();
                }catch(error){inform('loadError',error);}
            };
            let ir;
            const calibration=button('calibrate',async()=>{
                try{
                    calibration.disabled=true;
                    const result=await engine.calibrate(ir.data,ir.sampleRate,prediction);
                    if(!current())return;
                    if(!result){inform('calibrationDecayError');return;}
                    try{if(!await this.data(id))throw Error('Measurement unavailable');}
                    catch(error){inform('calibrationReadError',error);return;}
                    if(!current())return;
                    const {absorption,damping,measured,before}=result;
                    session.edit(project=>{save(project);project.calibration={absorption,damping};});
                    close();onAssign(seatId,source);onCalibration?.(assignment,{measured,before});
                }catch(error){inform('calculationError',error);}finally{calibration.disabled=false;}
            },{disabled:true,title:'noIR'});
            const calibrationHelp=infoTip(label('noIR'));
            if(prediction&&!prediction.invalidReason)this.store.getImpulseResponses(id).then(irs=>{
                ir=irs.find(item=>item.data?.length);
                if(current() && ir){
                    calibration.disabled=false;calibration.title='';calibrationHelp.hidden=true;
                }
            }).catch(error=>inform('calibrationReadError',error));
            actions(form,button('close',close),button('assign',assign,{className:'primary'}),calibration,calibrationHelp);
            if(p.calibration)actions(form,button('clearCalibration',()=>{session.edit(project=>{project.calibration=null;});close();}));
        });
        show(this.list.some(m=>m.id===previous?.measurementId)?previous.measurementId:this.list[0].id,
            seats.some(s=>s.id===previous?.seatId)?previous.seatId:seats[0].id,
            sources.includes(previous?.source)?previous.source:'combined');
    }
    dispose(){this.store?.close();this.cache.clear();}
}
