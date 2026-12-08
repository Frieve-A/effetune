import { byId, actions, button, check, element, label, objectName, select } from './controls.js';
import { graphData, nearest, RoomGraph } from './graphs.js';
import { faceName } from './inspectors.js';
import { measuredSeries } from './measurement.js';

const fmt=(v,n=1)=>Number.isFinite(v)?v.toFixed(n):'—';
export class Dashboard {
    constructor(page) {
        this.page=page;this.kind='response';this.seat=null;this.source='combined';this.full=false;this.mode=null;
        this.graph=new RoomGraph(byId('graph-host'),hz=>{
            if(this.kind!=='decay')return;
            const modes=this.page.visiblePrediction()?.modes;
            if(!modes?.length)return;
            this.mode=modes[nearest(modes.map(m=>m.frequency),hz)].index;
            this.page.updateOverlay();
        });
    }
    display(kind) {
        this.kind=kind;this.mode=null;this.render();this.page.updateOverlay();
    }
    render() {
        const { session, results, previewPrediction, measurements }=this.page;
        const p=session.project, current=results.current,plan=results.plan;
        const visible=this.page.visiblePrediction() || current;
        const seats=p.objects.filter(o=>o.type==='seat'&&p[session.layout][o.id]);
        const sources=[...new Set((visible?.responses||[]).map(r=>r.source))];
        if(!seats.some(o=>o.id===this.seat))this.seat=seats[0]?.id;
        if(sources.length && !sources.includes(this.source))this.source='combined';
        const tabs=['response',...(seats.length>1?['seatGraph']:[]),'reflectionGraph','reverb','decay'];
        if(!tabs.includes(this.kind))this.kind='response';
        const renderTabs=byId('graph-tabs');
        renderTabs.replaceChildren(...tabs.map(k=>button(k,()=>this.display(k),{className:k===this.kind?'active':''})));
        const controls=byId('graph-controls');controls.replaceChildren();
        if(this.kind==='response'||this.kind==='seatGraph') {
            if(this.kind==='response' && seats.length)select(controls,label('seat'),seats.map(o=>[o.id,objectName(p,o)]),this.seat,v=>{this.seat=v;this.render();});
            if(sources.length)select(controls,label('source'),sources,this.source,v=>{this.source=v;this.render();});
            check(controls,label('fullRange'),this.full,v=>{this.full=v;this.render();});
        }else if(this.kind==='decay' && visible?.modes.length) {
            select(controls,label('pressure'),[['','—'],...visible.modes.map(m=>[String(m.index),fmt(m.frequency)+' Hz'])],
                this.mode==null?'':String(this.mode),v=>{this.mode=v===''?null:Number(v);this.page.updateOverlay();});
        }
        actions(controls,button('copyImage',()=>this.graph.copy().then(()=>this.page.report('copied')).catch(e=>this.page.report('clipboardError',e)),{disabled:!current}));
        const datasets=[{name:label('current'),prediction:current}];
        if(plan)datasets.push({name:label('plan'),prediction:plan});
        if(previewPrediction)datasets.push({name:label('preview'),prediction:previewPrediction});
        const active=measurements.active(p,this.seat,this.source);
        const measured=active && measuredSeries(measurements.cache.get(active.measurementId),current,active);
        if(measured)datasets[0].name=label('predicted')+' · '+label('current');
        this.graph.update(graphData(this.kind,datasets,{seat:this.seat,source:this.source,full:this.full,measured,
            faceName:id=>faceName(p,id)}),label(this.kind));
        this.metrics();
    }
    metrics() {
        const {results,session}=this.page,host=byId('metrics'),summary=byId('mobile-summary');
        host.replaceChildren(element('h2',label('results')));
        const cur=results.current?.physical,plan=results.plan?.physical;
        const p=session.project,shown=this.page.visiblePrediction()?.physical;
        for(const [layout,result] of Object.entries(results)){
            if(result?.invalidReason){
                const message=(results.plan?label(layout)+' · ':'')+label(result.invalidReason);
                host.append(element('p',message));summary.textContent=message;return;
            }
        }
        const missing=type=>!p.objects.some(o=>o.type===type&&p[session.layout][o.id]);
        if(missing('seat')||missing('speaker')||!cur){
            const key=missing('seat')?'noSeat':missing('speaker')?'noSpeaker':this.page.predictionError||'computing';
            host.append(element('p',label(key)));summary.textContent=label(key);return;
        }
        const row=(key,a,b,unit,extra='',digits=1)=>{
            if(!Number.isFinite(a)&&!Number.isFinite(b))return;
            const item=element('div',null,'metric'), change=b-a;
            const compare=plan?' → '+fmt(b,digits)+' '+unit+(Number.isFinite(change)?' ('+(change>0?'+':'')+fmt(change,digits)+')':''):'';
            item.append(element('span',label(key)),element('span',fmt(a,digits)+' '+unit+compare+extra));host.append(item);
            return item;
        };
        row('dip',cur.dipDb,plan?.dipDb,'dB',' · '+fmt(cur.dipHz,0)+(plan?' → '+fmt(plan.dipHz,0):'')+' Hz');
        row('seatSpread',cur.seatSpreadDb,plan?.seatSpreadDb,'dB');
        row('early',cur.reflectionDb,plan?.reflectionDb,'dB',cur.strongestFace?' · '+faceName(p,cur.strongestFace):'');
        row('rt60',cur.rt60,plan?.rt60,'s',' · '+fmt(cur.targetMin,2)+'–'+fmt(cur.targetMax,2)+' s',2);
        row('symmetryError',cur.distanceCm,plan?.distanceCm,'cm',' · '+fmt(cur.angleDegrees)+'°'+(plan?' → '+fmt(plan.angleDegrees)+'°':''));
        const score=row('score',results.current.score,results.plan?.score,'','',0);
        const names={bass:'bassScore',seats:'seatScore',symmetry:'symmetryScore',reverb:'reverbScore',reflections:'reflectionScore'};
        if(score)score.title=Object.entries(results.current.metrics).map(([key,v])=>label(names[key])+': '+fmt(v,0)).join('\n');
        summary.textContent=label('dip')+' '+fmt(shown?.dipDb)+' dB · '+fmt(shown?.dipHz,0)+' Hz   |   '+label('score')+' '+fmt(this.page.visiblePrediction()?.score,0);
    }
    dispose(){this.graph.dispose();}
}
