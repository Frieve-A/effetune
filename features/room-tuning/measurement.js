import { openMeasurementStore } from '../../js/measurement-store/client.js';
import { actions, button, dialog, label, objectName, select } from './controls.js';
import { sceneObjects } from './acoustics.js';

export function assignmentPositions(project, seatId, source) {
    const relevant=sceneObjects(project,'current').filter(o=>
        (o.id===seatId || (o.type==='speaker' && (source==='combined'||source===o.channel)) ||
        (o.type==='subwoofer' && (source==='Sub'||source==='combined'))));
    return relevant.map(({id,center,pose})=>[id,center.x,center.y,center.z,pose.yaw,pose.pitch]);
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

export class Measurements {
    constructor(){this.store=null;this.list=[];this.cache=new Map();}
    async open(){this.store=await openMeasurementStore();this.list=this.store?.listMeasurements()||[];}
    async data(id) {
        if(!this.store)return null;
        if(!this.cache.has(id))this.cache.set(id,await this.store.getMeasurement(id));
        return this.cache.get(id);
    }
    active(project,seatId,source) {
        return project.assignments.find(a=>a.seatId===seatId && a.source===source &&
            JSON.stringify(a.positions)===JSON.stringify(assignmentPositions(project,seatId,source)));
    }
    async show(session,engine,prediction,onAssign,report) {
        const p=session.project,seats=p.objects.filter(o=>o.type==='seat' && p.current[o.id]);
        if(!this.list.length || !seats.length)return;
        const previous=p.assignments.at(-1);
        let id=this.list.some(m=>m.id===previous?.measurementId)?previous.measurementId:this.list[0].id;
        let seatId=seats.some(s=>s.id===previous?.seatId)?previous.seatId:seats[0].id;
        let source=previous?.source || 'combined';
        const sources=['combined',...new Set(p.objects.filter(o=>p.current[o.id]&&(o.type==='speaker'||o.type==='subwoofer'))
            .map(o=>o.type==='speaker'?o.channel:'Sub'))];
        const show=()=>dialog(label('verify'),(form,close)=>{
            select(form,label('measurement'),this.list.map(m=>[m.id,m.name]),id,v=>{id=v;show();});
            select(form,label('seat'),seats.map(o=>[o.id,objectName(p,o)]),seatId,v=>{seatId=v;show();});
            select(form,label('source'),sources,source,v=>{source=v;show();});
            const assignment={measurementId:id,seatId,source,positions:assignmentPositions(p,seatId,source)};
            const save=(project)=>{project.assignments=project.assignments.filter(a=>a.seatId!==seatId||a.source!==source);project.assignments.push(assignment);};
            const assign=async()=>{
                try {
                    const data=await this.data(id);
                    if(!data)throw Error('Measurement unavailable');
                    session.edit(save);onAssign(seatId,source);close();
                }catch(error){report('loadError',error);}
            };
            const calibration=button('calibrate',async()=>{
                try{
                    calibration.disabled=true;
                    const impulses=await this.store.getImpulseResponses(id);
                    const ir=impulses.find(x=>x.data?.length);
                    if(!ir) {report('noIR');return;}
                    const result=await engine.calibrate(ir.data,ir.sampleRate,prediction);
                    if(!result) throw Error('Insufficient impulse decay');
                    await this.data(id);
                    session.edit(project=>{save(project);project.calibration=result;});
                    onAssign(seatId,source);close();
                }catch(error){report('calculationError',error);}finally{calibration.disabled=false;}
            },{disabled:true,title:'noIR'});
            if(prediction)this.store.getImpulseResponses(id).then(irs=>{
                if(calibration.isConnected && irs.some(ir=>ir.data?.length)){calibration.disabled=false;calibration.title='';}
            }).catch(error=>console.warn('Could not read the impulse response',error));
            actions(form,button('close',close),button('assign',assign,{className:'primary'}),calibration);
            if(p.calibration)actions(form,button('clearCalibration',()=>{session.edit(project=>{project.calibration=null;});close();}));
        });
        show();
    }
    dispose(){this.store?.close();this.cache.clear();}
}
