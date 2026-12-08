import { CHANNEL_COLORS } from '../measurement/channel-colors.js';
import { composeGraphImage, copyGraphImage } from '../measurement/ui/graph-image-copy.js';
import { element, label } from './controls.js';

const color = name => window.ThemePalette?.get(name) ?? '';
const format = n => Number(n.toFixed(1)).toString();
const frequencyLabel = n => n >= 1000 ? format(n / 1000) + 'k' : format(n);

export function graphData(kind, datasets, { seat, source, full, measured, returns, faceName } = {}) {
    const lines = [];
    let xTitle = 'frequency', yTitle = 'level', domain = [20, full ? 20000 : 300];
    const first = datasets[0]?.prediction;
    if (kind === 'returns') {
        domain = [0, Math.max(1, (returns?.length || 0) - 1)];
        xTitle = 'numberSteps'; yTitle = 'points';
        if (returns?.length) lines.push({ name:label('returns'), xs:returns.map((_,i) => i), ys:returns, step:true });
    }
    for (const { name, prediction } of datasets) {
        if (!prediction || prediction.invalidReason) continue;
        if (kind === 'response' || kind === 'seatGraph') {
            const responses=prediction.responses.filter(r=>r.source===source && (kind==='seatGraph'||r.seatId===seat));
            if(kind==='seatGraph' && responses.length>1){
                const extents=prediction.frequencies.map((_,i)=>{
                    const levels=responses.map(r=>r.levels[i]).filter(Number.isFinite);
                    return levels.length?[Math.min(...levels),Math.max(...levels)]:[null,null];
                });
                lines.push({name:name+' · '+label('seatSpread'),xs:prediction.frequencies,ys:[],
                    low:extents.map(e=>e[0]),high:extents.map(e=>e[1]),spread:true});
            }
            for (const response of responses) {
                const seatIndex = [...new Set(prediction.responses.map(r => r.seatId))].indexOf(response.seatId) + 1;
                lines.push({ name:kind === 'response' ? name : name + ' · ' + label('seat') + ' ' + seatIndex,
                    xs:prediction.frequencies, ys:response.levels, low:response.low, high:response.high });
            }
        } else if (kind === 'reflectionGraph') {
            xTitle = 'delay';
            domain = [0, Math.max(20, ...datasets.flatMap(d => (d.prediction?.reflections || []).map(r => r.delayMs)))];
            for (const channel of ['L','R']) {
                const reflections = prediction.reflections.filter(r => r.source === channel).sort((a,b) => a.delayMs - b.delayMs);
                if (reflections.length) lines.push({ name:name + ' · ' + label(channel),
                    xs:reflections.map(r => r.delayMs), ys:reflections.map(r => r.levelDb),
                    faces:reflections.map(r=>faceName?.(r.faceId)), bars:true });
            }
        } else if (kind === 'reverb') {
            yTitle = 'time'; domain = [50, 10000];
            const bands = prediction.reverb;
            lines.push({ name, xs:bands.map(b => b.frequency), ys:bands.map(b => b.seconds) });
            if (prediction === first && bands.length) lines.push({ name:label('target'), xs:bands.map(b => b.frequency),
                low:bands.map(() => prediction.physical.targetMin), high:bands.map(() => prediction.physical.targetMax), ys:[] });
        } else if (kind === 'decay') {
            yTitle = 'time';
            lines.push({ name, xs:prediction.modes.map(m => m.frequency), ys:prediction.modes.map(m => m.seconds), bars:true });
        }
    }
    if (kind === 'response' && measured) lines.push(measured);
    return { lines, xTitle, yTitle, domain, transition:full && kind === 'response' ? first?.transitionHz : null };
}

export class RoomGraph {
    constructor(host, onPick) {
        this.host = host;
        this.canvas = element('canvas');
        host.replaceChildren(this.canvas);
        this.readout = window.GraphReadout.attach({ mount:host, surface:this.canvas, crosshair:'x',
            read:x => this.read(x), onLegendHover:i => { this.highlight = i; this.draw(); } });
        this.observer = new ResizeObserver(() => this.draw());
        this.observer.observe(host);
        this.canvas.onclick = event => {
            if (!onPick || !this.transforms) return;
            const x = event.clientX - this.canvas.getBoundingClientRect().left;
            onPick(this.transforms.inverse(x));
        };
    }
    update(data, title) {
        this.data = data; this.title = title;
        this.readout.setLegend(data.lines.map((s,i) => ({ label:s.name, color:CHANNEL_COLORS[i % CHANNEL_COLORS.length],
            swatch:s.ys.length ? 'line' : 'fill' })));
        this.draw();
    }
    draw() {
        if (!this.data || !this.host.clientWidth || !this.host.clientHeight) return;
        const { lines, domain, xTitle, yTitle, transition } = this.data;
        const w = this.host.clientWidth, h = this.host.clientHeight, dpr = window.devicePixelRatio || 1;
        const canvas = this.canvas;
        canvas.width = Math.round(w*dpr); canvas.height = Math.round(h*dpr);
        const ctx = canvas.getContext('2d');
        ctx.scale(dpr,dpr); ctx.fillStyle = color('graph-base'); ctx.fillRect(0,0,w,h);
        const log = xTitle === 'frequency';
        const axis = log && window.FrequencyAxis.getAxis(null,{minFreq:domain[0],maxFreq:domain[1],scale:'log'},{width:w,height:h});
        const x = v => log ? axis.toPos(v) : (v-domain[0]) / (domain[1]-domain[0]) * w;
        const inverse = v => log ? axis.toFreq(v) : domain[0] + v / w * (domain[1]-domain[0]);
        let min = Infinity, max = -Infinity;
        for (const series of lines) for (let i=0;i<series.xs.length;i++) {
            if (series.xs[i]<domain[0] || series.xs[i]>domain[1]) continue;
            for (const v of [series.ys[i],series.low?.[i],series.high?.[i]]) {
                if (Number.isFinite(v)) { min=Math.min(min,v); max=Math.max(max,v); }
            }
        }
        if (!Number.isFinite(min)) { min=0; max=1; }
        const span = Math.max(yTitle === 'time' ? .2 : 4,max-min);
        const power=10**Math.floor(Math.log10(span/4));
        const step=([1,2,5,10].find(n => n*power>=span/4) || 10)*power;
        min=Math.floor((min-span*.08)/step)*step; max=Math.ceil((max+span*.12)/step)*step;
        if (yTitle === 'time') min=0;
        const y = v => h-(v-min)/(max-min)*h;
        this.transforms = {x,y,inverse,dpr};
        ctx.font='12px Arial'; ctx.lineWidth=1;
        const tick=(v,vertical) => {
            const p=vertical ? x(v) : y(v);
            if (p < 1 || p > (vertical ? w : h)-1) return;
            ctx.strokeStyle=color('graph-grid'); ctx.beginPath();
            ctx.moveTo(vertical?p:0,vertical?0:p); ctx.lineTo(vertical?p:w,vertical?h:p);ctx.stroke();
            ctx.fillStyle=color('graph-label'); ctx.textAlign=vertical?'center':'left';
            ctx.fillText(vertical?frequencyLabel(v):format(v),vertical?p:4,vertical?h-17:p-3);
        };
        for (let v=min+step;v<max;v+=step) tick(v,false);
        const xTicks=log?[20,30,50,80,100,200,300,500,1000,2000,5000,10000,20000]:
            Array.from({length:5},(_,i)=>domain[0]+(i+1)*(domain[1]-domain[0])/6);
        let previousTick=-50;
        for (const v of xTicks) if (v>domain[0] && v<domain[1] && x(v)-previousTick>25) { tick(v,true); previousTick=x(v); }
        if (Number.isFinite(transition) && transition>0) {
            ctx.fillStyle=color('graph-grid'); ctx.fillRect(x(transition*.8),0,x(transition*1.25)-x(transition*.8),h);
        }
        lines.forEach((s,index)=>{
            ctx.strokeStyle=ctx.fillStyle=CHANNEL_COLORS[index%CHANNEL_COLORS.length];
            ctx.globalAlpha=this.highlight == null || this.highlight===index ? 1 : .35;
            const indices=Array.from({length:s.xs.length},(_,i)=>i).filter(i=>s.xs[i]>0 || !log);
            if (s.low && s.high) {
                const band=indices.filter(i=>Number.isFinite(s.low[i]) && Number.isFinite(s.high[i]));
                ctx.save(); ctx.globalAlpha*=.17; ctx.beginPath();
                band.forEach((i,j)=>j?ctx.lineTo(x(s.xs[i]),y(s.low[i])):ctx.moveTo(x(s.xs[i]),y(s.low[i])));
                for (const i of band.reverse()) ctx.lineTo(x(s.xs[i]),y(s.high[i]));
                ctx.closePath(); ctx.fill(); ctx.restore();
            }
            ctx.lineWidth=this.highlight===index?3:1.7; ctx.beginPath();
            let last=null;
            for (const i of indices) {
                if (!Number.isFinite(s.ys[i])) {last=null;continue;}
                const xx=x(s.xs[i]),yy=y(s.ys[i]);
                if (s.bars) {ctx.moveTo(xx,h);ctx.lineTo(xx,yy);}
                else if (last===null) ctx.moveTo(xx,yy);
                else {if (s.step) ctx.lineTo(xx,last);ctx.lineTo(xx,yy);}
                last=yy;
            }
            ctx.stroke();
        });
        ctx.globalAlpha=1;ctx.fillStyle=color('text-primary');ctx.font='14px Arial';ctx.textAlign='center';
        ctx.fillText(label(xTitle),w/2,h-2);
        ctx.save();ctx.translate(13,h/2);ctx.rotate(-Math.PI/2);ctx.fillText(label(yTitle),0,0);ctx.restore();
        this.readout.refresh();
    }
    read(x) {
        if (!this.transforms) return null;
        const { inverse,dpr,y }=this.transforms;
        const at=inverse(x/dpr);
        const rows=this.data.lines.flatMap((line,i)=>{
            const value=nearest(line.xs,at);
            if(line.spread && Number.isFinite(line.low[value]) && Number.isFinite(line.high[value]))
                return [{label:line.name,color:CHANNEL_COLORS[i%CHANNEL_COLORS.length],
                    value:format(line.high[value]-line.low[value])+' dB',y:y(line.high[value])*dpr}];
            const v=line.ys[value];
            if (!Number.isFinite(v)) return [];
            const face=line.faces?.[value];
            return [{label:face?line.name+' · '+face:line.name,color:CHANNEL_COLORS[i%CHANNEL_COLORS.length],value:window.GraphReadout.format.number(v,1),y:y(v)*dpr}];
        });
        return {cursor:format(at)+(this.data.xTitle==='frequency'?' Hz':this.data.xTitle==='delay'?' ms':''),rows};
    }
    async copy() {
        const {width,height}=this.canvas.getBoundingClientRect();
        await copyGraphImage(composeGraphImage(this.canvas,{width,height,dpr:window.devicePixelRatio||1,title:this.title,
            legend:this.data.lines.map((s,i)=>({text:s.name,color:CHANNEL_COLORS[i%CHANNEL_COLORS.length]}))}));
    }
    dispose() { this.observer.disconnect();this.readout.clear(); }
}

export function nearest(xs, value) {
    let best=0;
    for(let i=1;i<xs.length;i++) if (Math.abs(xs[i]-value)<Math.abs(xs[best]-value)) best=i;
    return best;
}
