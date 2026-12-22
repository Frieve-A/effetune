import { CHANNEL_COLORS } from '../measurement/channel-colors.js';
import { composeGraphImage, copyGraphImage } from '../measurement/ui/graph-image-copy.js';
import { element, label } from './controls.js';
import { drawCanvasLabels } from './canvas-labels.js';
import { displayText } from './display-values.js';

const color = name => window.ThemePalette?.get(name) ?? '';
const bandOpacity=.17;
const format = n => Number(n.toFixed(1)).toString();
const frequencyLabel = n => n >= 1000 ? format(n / 1000) + 'k' : format(n);
const noteNames=['C','C♯','D','D♯','E','F','F♯','G','G♯','A','A♯','B'];
export function modeLabel(frequency) {
    const note=Math.round(69+12*Math.log2(frequency/440));
    return displayText('frequency',frequency)+' Hz · '+noteNames[(note%12+12)%12]+(Math.floor(note/12)-1);
}

export function selectableModes(prediction) {
    const byFrequency=new Map();
    for(const mode of prediction?.modes||[]){
        if(mode.frequency>prediction.transitionHz)continue;
        const frequency=displayText('frequency',mode.frequency),old=byFrequency.get(frequency);
        if(!old||mode.seconds>old.seconds)byFrequency.set(frequency,mode);
    }
    return [...byFrequency.values()];
}

export function nearestDecayMode(prediction, frequency) {
    let selected, distance=Infinity;
    for(const mode of selectableModes(prediction)) {
        const difference=Math.abs(mode.frequency-frequency);
        if(difference<distance || (difference===distance && mode.seconds>selected.seconds)) {
            selected=mode;
            distance=difference;
        }
    }
    return selected;
}

export function graphData(kind, datasets, { seat, source, full, measured, returns, faceName, mode, activePrediction } = {}) {
    const lines = [];
    let xTitle = 'frequency', yTitle = 'level', domain = [20, full ? 20000 : 300];
    const first = datasets[0]?.prediction;
    if (kind === 'reflectionGraph') {
        xTitle = 'delay';
        domain = [0, Math.max(20, ...datasets.flatMap(d => (d.prediction?.reflections || []).map(r => r.delayMs)))];
    }
    if (kind === 'returns') {
        domain = [0, Math.max(1, (returns?.length || 0) - 1)];
        xTitle = 'numberSteps'; yTitle = 'points';
        if (returns?.length) lines.push({ name:label('returns'), xs:returns.map((_,i) => i), ys:returns, step:true });
    }
    for (const { name, prediction, source: datasetSource = source } of datasets) {
        if (!prediction || prediction.invalidReason) continue;
        if (kind === 'response' || kind === 'seatGraph') {
            const responses=prediction.responses.filter(r=>r.source===datasetSource && (kind==='seatGraph'||r.seatId===seat));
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
                const title=kind==='response'?name:name+' · '+label('seat')+' '+seatIndex;
                lines.push({name:title,xs:prediction.frequencies,ys:response.levels});
                if(response.low&&response.high)lines.push({name:title+' · '+label('responseBand'),xs:prediction.frequencies,
                    ys:[],low:response.low,high:response.high,responseBand:true,colorIndex:lines.length-1});
            }
        } else if (kind === 'reflectionGraph') {
            for (const channel of ['L','R']) {
                const reflections = prediction.reflections.filter(r => r.source === channel).sort((a,b) => a.delayMs - b.delayMs);
                if (reflections.length) lines.push({ name:name + ' · ' + label(channel),
                    xs:reflections.map(r => r.delayMs), ys:reflections.map(r => r.levelDb),
                    barLabels:reflections.map(r=>faceName?.(r.faceId)), bars:true, reflections });
            }
        } else if (kind === 'reverb') {
            yTitle = 'time'; domain = [50, 10000];
            const bands = prediction.reverb;
            lines.push({ name, xs:bands.map(b => b.frequency), ys:bands.map(b => b.seconds) });
            if (prediction === first && bands.length) lines.push({ name:label('target'), xs:bands.map(b => b.frequency),
                low:bands.map(() => prediction.physical.targetMin), high:bands.map(() => prediction.physical.targetMax), ys:[] });
        } else if (kind === 'decay') {
            yTitle='time';
            const active=activePrediction||first;
            domain=[Math.min(20,...selectableModes(active).map(m=>m.frequency))*.95,Math.max(21,active?.transitionHz||300)*1.01];
            const modes=selectableModes(prediction).filter(m=>m.frequency>=domain[0]&&m.frequency<=domain[1]);
            const strongest=new Set([...modes].sort((a,b)=>b.seconds-a.seconds).slice(0,5).map(m=>m.index));
            const selected=prediction===active?mode:null;
            lines.push({name,xs:modes.map(m=>m.frequency),ys:modes.map(m=>m.seconds),bars:true,
                barLabels:modes.map(m=>modeLabel(m.frequency)),
                barOpacity:modes.map(m=>m.index===selected?1:strongest.has(m.index)?.85:.24),
                barSelected:modes.map(m=>m.index===selected)});
        }
    }
    if(measured && (measured.measuredAxis || kind==='response') &&
        measured.xs.some((v,i)=>v>=domain[0] && v<=domain[1] && Number.isFinite(measured.ys[i])))
        lines.push(measured);
    const transition = full && kind === 'response' ? first?.transitionHz : null;
    const bandHelp = [];
    if (Number.isFinite(transition)) bandHelp.push('transitionHelp');
    if (lines.some(line => line.spread)) bandHelp.push('seatBandHelp');
    if (lines.some(line => line.responseBand)) bandHelp.push('responseBandHelp');
    if (kind === 'reverb' && lines.some(line => !line.ys.length && line.low)) bandHelp.push('targetHelp');
    return { lines, xTitle, yTitle, domain, transition, bandHelp,
        independentMeasuredAxis:kind==='response'||kind==='seatGraph' };
}

function verticalScale(lines,domain,time,height) {
    let min=Infinity,max=-Infinity;
    for(const series of lines)for(let i=0;i<series.xs.length;i++){
        if(series.xs[i]<domain[0] || series.xs[i]>domain[1])continue;
        for(const v of [series.ys[i],series.low?.[i],series.high?.[i]])if(Number.isFinite(v)){
            min=Math.min(min,v);max=Math.max(max,v);
        }
    }
    if(!Number.isFinite(min)){min=0;max=1;}
    const span=Math.max(time ? .2 : 4,max-min);
    const power=10**Math.floor(Math.log10(span/4));
    const step=([1,2,5,10].find(n=>n*power>=span/4)||10)*power;
    min=time?0:Math.floor((min-span*.08)/step)*step;
    max=Math.ceil((max+span*.12)/step)*step;
    const ticks=[];
    for(let v=min+step;v<max;v+=step)ticks.push(v);
    return {y:v=>height-(v-min)/(max-min)*height,ticks};
}

export class RoomGraph {
    constructor(host, onPick, onReflectionHover) {
        this.host = host;
        this.canvas = element('canvas');
        host.replaceChildren(this.canvas);
        this.readout = window.GraphReadout.attach({ mount:host, surface:this.canvas, crosshair:'x',
            read:x => this.read(x), onLegendHover:i => { this.highlight = i; this.draw(); } });
        this.observer = new ResizeObserver(() => this.draw());
        this.observer.observe(host);
        this.reflectionBars = [];
        this.hoveredBar = null;
        this.onReflectionHover = onReflectionHover;
        const hover = point => {
            this.pointer = point;
            if (this.reflectionBarAtPointer() !== this.hoveredBar) this.draw();
        };
        this.canvas.onpointermove = event => {
            if (event.pointerType === 'touch' || !this.reflectionBars.length) return;
            hover({ x:event.offsetX, y:event.offsetY });
        };
        this.canvas.onpointerleave = this.canvas.onpointercancel = () => hover(null);
        this.canvas.onclick = event => {
            if (!onPick || !this.transforms) return;
            const x = event.clientX - this.canvas.getBoundingClientRect().left;
            if(x>this.transforms.plotWidth)return;
            onPick(this.transforms.inverse(x));
        };
    }
    reflectionBarAtPointer() {
        if (!this.pointer) return null;
        let closest = null, distance = 3;
        for (const bar of this.reflectionBars) {
            const dx = Math.abs(this.pointer.x - bar.x);
            if (dx <= distance && this.pointer.y >= bar.top && this.pointer.y <= bar.bottom) {
                closest = bar;
                distance = dx;
            }
        }
        return closest;
    }
    update(data, title) {
        this.data = data; this.title = title;
        this.canvas.title = data.bandHelp.map(key => label(key)).join('\n');
        this.readout.setLegend(data.lines.map((s,i) => ({ label:s.name, color:seriesColor(s,i),
            swatch:s.ys.length ? 'line' : 'fill' })));
        this.draw();
    }
    draw() {
        this.reflectionBars.length = 0;
        if (!this.data || !this.host.clientWidth || !this.host.clientHeight) {
            this.hoveredBar = this.pointer = null;
            this.onReflectionHover?.(null);
            return;
        }
        const { lines, domain, xTitle, yTitle, transition, independentMeasuredAxis } = this.data;
        const w = this.host.clientWidth, h = this.host.clientHeight, dpr = window.devicePixelRatio || 1;
        const canvas = this.canvas;
        canvas.width = Math.round(w*dpr); canvas.height = Math.round(h*dpr);
        const ctx = canvas.getContext('2d');
        ctx.scale(dpr,dpr); ctx.fillStyle = color('graph-base'); ctx.fillRect(0,0,w,h);
        const log = xTitle === 'frequency';
        const measured=lines.find(line=>line.measuredAxis);
        const plotWidth=measured?Math.max(1,w-54):w;
        const axis = log && window.FrequencyAxis.getAxis(null,{minFreq:domain[0],maxFreq:domain[1],scale:'log'},{width:plotWidth,height:h});
        const x = v => log ? axis.toPos(v) : (v-domain[0]) / (domain[1]-domain[0]) * plotWidth;
        const inverse = v => log ? axis.toFreq(v) : domain[0] + v / plotWidth * (domain[1]-domain[0]);
        const plotBottom=h-33,chartHeight=lines.some(line=>line.bars)?plotBottom:h;
        const separate=measured&&independentMeasuredAxis;
        const left=verticalScale(separate?lines.filter(line=>!line.measuredAxis):lines,domain,yTitle==='time',chartHeight);
        const right=separate?verticalScale([measured],domain,false,chartHeight):left;
        const y=(v,line)=>(line?.measuredAxis?right:left).y(v);
        this.transforms = {x,y,inverse,dpr,plotWidth};
        ctx.font='12px Arial'; ctx.lineWidth=1;
        const tick=(v,vertical) => {
            const p=vertical ? x(v) : y(v);
            if (p < 1 || p > (vertical ? plotWidth : h)-1) return;
            const text=vertical?(log?frequencyLabel(v):format(v)):format(v);
            if(vertical ? p<ctx.measureText(text).width/2||p>plotWidth-ctx.measureText(text).width/2 : p<9||p>plotBottom-5)return;
            ctx.strokeStyle=color('graph-grid'); ctx.beginPath();
            ctx.moveTo(vertical?p:0,vertical?0:p); ctx.lineTo(vertical?p:plotWidth,vertical?h:p);ctx.stroke();
            ctx.fillStyle=color('graph-label'); ctx.textAlign=vertical?'center':'left';
            ctx.fillText(text,vertical?p:20,vertical?h-19:p+4);
        };
        for(const v of left.ticks)tick(v,false);
        const xTicks=log?[10,20,50,100,200,500,1000,2000,5000,10000,20000]:niceTicks(domain,xTitle==='numberSteps');
        let previousTick=-50;
        for (const v of xTicks) if (v>domain[0] && v<domain[1] && x(v)-previousTick>25) { tick(v,true); previousTick=x(v); }
        ctx.save();ctx.beginPath();ctx.rect(0,0,plotWidth,h);ctx.clip();
        if (Number.isFinite(transition) && transition>0) {
            ctx.fillStyle=color('graph-grid'); ctx.fillRect(x(transition*.8),0,x(transition*1.25)-x(transition*.8),h);
        }
        const barLabels = [];
        const bars=lines.filter(line=>line.bars);
        lines.forEach((s,index)=>{
            ctx.strokeStyle=ctx.fillStyle=seriesColor(s,index);
            ctx.globalAlpha=this.highlight == null || this.highlight===index ? 1 : .35;
            const indices=Array.from({length:s.xs.length},(_,i)=>i).filter(i=>s.xs[i]>0 || !log);
            if (s.low && s.high) {
                const band=indices.filter(i=>Number.isFinite(s.low[i]) && Number.isFinite(s.high[i]));
                ctx.save(); ctx.globalAlpha*=bandOpacity; ctx.beginPath();
                band.forEach((i,j)=>j?ctx.lineTo(x(s.xs[i]),y(s.low[i])):ctx.moveTo(x(s.xs[i]),y(s.low[i])));
                for (const i of band.reverse()) ctx.lineTo(x(s.xs[i]),y(s.high[i]));
                ctx.closePath(); ctx.fill(); ctx.restore();
            }
            const opacity=ctx.globalAlpha,barOffset=(bars.indexOf(s)-(bars.length-1)/2)*4;
            const barBaseline=yTitle==='time'?Math.min(plotBottom,y(0)):plotBottom;
            ctx.lineWidth=this.highlight===index?3:1.7; ctx.beginPath();
            let last=null;
            for (const i of indices) {
                if (!Number.isFinite(s.ys[i])) {last=null;continue;}
                const xx=x(s.xs[i]),yy=y(s.ys[i],s);
                if (s.bars) {
                    const barX=xx+barOffset;
                    ctx.globalAlpha=opacity*(s.barOpacity?.[i]??1);
                    ctx.lineWidth=s.barSelected?.[i]?3.5:1.7;
                    ctx.beginPath();ctx.moveTo(barX,barBaseline);ctx.lineTo(barX,yy);ctx.stroke();
                    const caption = s.barLabels?.[i] && (s.barOpacity?.[i]??1)>.4 ? { x:barX, y:yy-9,
                        strength:s.ys[i], text:s.barLabels[i], color:color('text-primary') } : null;
                    if (caption) barLabels.push(caption);
                    if (s.reflections) this.reflectionBars.push({ x:barX, top:yy, bottom:barBaseline,
                        line:s, index:i, reflection:s.reflections[i], color:seriesColor(s,index), caption });
                }
                else if(s.points&&!s.connectPoints){ctx.beginPath();ctx.arc(xx,yy,3,0,2*Math.PI);ctx.fill();}
                else if (last===null) ctx.moveTo(xx,yy);
                else {if (s.step) ctx.lineTo(xx,last);ctx.lineTo(xx,yy);}
                last=yy;
            }
            if(!s.bars&&(!s.points||s.connectPoints))ctx.stroke();
            if(s.connectPoints){
                ctx.beginPath();
                for(const i of indices)if(Number.isFinite(s.ys[i])){
                    const xx=x(s.xs[i]),yy=y(s.ys[i],s);
                    ctx.moveTo(xx+3,yy);ctx.arc(xx,yy,3,0,2*Math.PI);
                }
                ctx.fill();
            }
        });
        const hovered = this.hoveredBar = this.reflectionBarAtPointer();
        if (hovered) {
            if (hovered.caption) hovered.caption.strength = Infinity;
            ctx.strokeStyle = hovered.color;
            ctx.lineWidth = 3.5;
            ctx.beginPath(); ctx.moveTo(hovered.x,hovered.bottom); ctx.lineTo(hovered.x,hovered.top); ctx.stroke();
        }
        ctx.restore();
        ctx.globalAlpha=1;
        drawCanvasLabels(ctx, barLabels, plotWidth, h, color('graph-base'));
        if(measured){
            ctx.strokeStyle=color('graph-grid');ctx.beginPath();ctx.moveTo(plotWidth,0);ctx.lineTo(plotWidth,chartHeight);ctx.stroke();
            ctx.fillStyle=seriesColor(measured,lines.indexOf(measured));ctx.textAlign='left';
            for(const v of right.ticks){
                const p=right.y(v);
                if(p>=9&&p<=plotBottom-5)ctx.fillText(format(v),plotWidth+4,p+4);
            }
            ctx.textAlign='center';ctx.fillText(yTitle==='time'?'s':'dB',plotWidth+25,h-5);
        }
        ctx.fillStyle=color('text-primary');ctx.font='14px Arial';ctx.textAlign='center';
        ctx.fillText(label(xTitle),plotWidth/2,h-3);
        ctx.save();ctx.translate(13,h/2);ctx.rotate(-Math.PI/2);ctx.fillText(label(yTitle),0,0);ctx.restore();
        this.readout.refresh();
        this.onReflectionHover?.(hovered?.reflection ?? null);
    }
    read(x) {
        if (!this.transforms) return null;
        const { inverse,dpr,y,plotWidth }=this.transforms;
        if(x/dpr>plotWidth)return null;
        const at=this.hoveredBar?.reflection.delayMs ?? inverse(x/dpr);
        const rows=this.data.lines.flatMap((line,i)=>{
            const value=line===this.hoveredBar?.line ? this.hoveredBar.index : nearest(line.xs,at);
            if((line.spread||line.responseBand) && Number.isFinite(line.low[value]) && Number.isFinite(line.high[value]))
                return [{label:line.name,color:seriesColor(line,i),
                    value:line.spread?format(line.high[value]-line.low[value])+' dB':
                        format(line.low[value])+'–'+format(line.high[value])+' dB',y:y(line.high[value])*dpr}];
            const v=line.ys[value];
            if (!Number.isFinite(v) || (line.measuredAxis &&
                (line.xs[value]<this.data.domain[0] || line.xs[value]>this.data.domain[1]))) return [];
            const face=line.barLabels?.[value];
            const unit=this.data.yTitle==='time'?' s':this.data.yTitle==='level'?' dB':'';
            const detail=face||(line.points?format(line.xs[value])+(this.data.xTitle==='delay'?' ms':' Hz'):'');
            // The legend matches rows by their fixed series name.
            const reading=window.GraphReadout.format.number(v,1)+unit;
            return [{label:line.name,color:seriesColor(line,i),
                value:detail?detail+' · '+reading:reading,y:y(v,line)*dpr}];
        });
        const cursor=this.data.xTitle==='delay'?at.toFixed(2)+' ms':
            format(at)+(this.data.xTitle==='frequency'?' Hz':'');
        return {cursor,rows};
    }
    async copy() {
        const {width,height}=this.canvas.getBoundingClientRect();
        const legend=this.data.lines.map((series,index)=>{
            const fill=!series.ys.length;
            return {text:series.name,color:seriesColor(series,index),fill,opacity:fill?bandOpacity:undefined};
        });
        await copyGraphImage(composeGraphImage(this.canvas,{width,height,dpr:window.devicePixelRatio||1,title:this.title,legend}));
    }
    dispose() { this.observer.disconnect();this.readout.clear(); }
}

const seriesColor=(series,index)=>CHANNEL_COLORS[(series.colorIndex??index)%CHANNEL_COLORS.length];
function niceTicks([min,max],integer) {
    const rough=(max-min)/6;
    const base=10**Math.floor(Math.log10(rough));
    const step=Math.max(integer?1:0,[1,2,5,10].find(value=>value*base>=rough)*base);
    const ticks=[];
    for(let tick=Math.ceil(min/step);tick*step<max;tick++)ticks.push(tick*step);
    return ticks;
}

export function nearest(xs, value) {
    let best=0;
    for(let i=1;i<xs.length;i++) if (Math.abs(xs[i]-value)<Math.abs(xs[best]-value)) best=i;
    return best;
}
