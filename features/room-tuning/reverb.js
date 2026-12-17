import FFT from '../../js/utils/measurement-dsp/fft.js';
import { add,distance,dot,sub } from './geometry.js';
import { reflectedPaths } from './acoustics.js';
import { OCTAVES,interpolateBand } from './materials.js';
import { modeSample,SOUND_SPEED } from './modal.js';
import { prepareRoom,diffusePower,dipoleOffset,highBandWeight,speakerExtension } from './prediction.js';

const RATE=48000;
const rise=t=>t>=1?1:t*t*(3-2*t);

// A short zero-phase filter per path gives the reflection its octave colour
// without moving the peak away from the geometrical arrival.
function reflections(fft,source,paths) {
    const impulse=new Float32Array(fft.size);
    const filter=new FFT(1024),half=filter.size/2;
    const spectrum=new Float32Array(half+1);
    for(const path of paths) {
        const center=Math.round(path.delayMs*RATE/1000);
        const back=source.radiation==='dipole' && dot(sub(path.point,path.from),source.pose.axes[1])<0;
        const amplitudes=path.power.map(Math.sqrt);
        for(let k=0;k<=half;k++) spectrum[k]=interpolateBand(amplitudes,k*RATE/filter.size);
        const tap=filter.inverseRealTransform(spectrum);
        for(let i=-half;i<half;i++) {
            if(center+i<0 || center+i>=impulse.length) continue;
            const value=tap[i<0?i+filter.size:i]*(1+Math.cos(Math.PI*i/half))/2;
            impulse[center+i]+=back?-value:value;
        }
    }
    return fft.realTransform(impulse);
}

// Each octave has its own RT60. Calibrate after applying the envelope:
// mean |H|² over the bins is the power ratio for unit-power band noise.
export function diffuseSpectrum(fft,scene,start,length,seed) {
    const result=new Float32Array(fft.size);
    const edges=OCTAVES.map(f=>Math.round(f*Math.SQRT2*fft.size/RATE));
    const re=new Float32Array(fft.size/2+1),im=re.slice();
    for(const band of edges.keys()) {
        const end=band===edges.length-1?re.length:edges[band];
        re.fill(0);im.fill(0);
        for(let k=edges[band-1]||1;k<end;k++) {
            seed=(Math.imul(1664525,seed)+1013904223)>>>0;
            const phase=seed*(2*Math.PI/4294967296);
            re[k]=Math.cos(phase);im[k]=Math.sin(phase);
        }
        const noise=fft.inverseRealTransform(re,im);
        const step=10**(-3/(RATE*scene.decay.bands[band]));
        let envelope=1;
        for(let i=start;i<length;i++) {
            result[i]+=noise[i]*rise((i-start)/(0.012*RATE))*envelope;
            envelope*=step;
        }
    }
    const {real,imag}=fft.realTransform(result);
    for(const [band,end] of edges.entries()) {
        const first=edges[band-1]||Math.round(OCTAVES[0]/Math.SQRT2*fft.size/RATE);
        let power=0;
        for(let k=first;k<end;k++) power+=real[k]**2+imag[k]**2;
        if(!power) continue;
        const gain=Math.sqrt(diffusePower(scene,band)*(end-first)/power);
        const upper=band===edges.length-1?real.length:end;
        for(let k=edges[band-1]||1;k<upper;k++) {real[k]*=gain;imag[k]*=gain;}
    }
    return {real,imag};
}

function modalTail(fft,scene,table,source,seat,start,length) {
    const receiver=modeSample(table,seat.center);
    let emitter;
    if(source.radiation==='dipole') {
        const offset=dipoleOffset(source);
        const front=modeSample(table,add(source.center,offset)),back=modeSample(table,sub(source.center,offset));
        emitter=front.map((v,i)=>v-back[i]);
    } else emitter=modeSample(table,source.center);
    const impulse=new Float64Array(fft.size);
    const direct=distance(source.center,seat.center)/SOUND_SPEED;
    for(const [i,f] of table.frequencies.entries()) {
        if(!f) continue;
        // Inverse of the damped Green function in prediction.js. Advance the
        // poles by the direct flight time before retaining just the tail.
        const rate=scene.decay.rates[i],omega2=(2*Math.PI*f)**2-rate*rate;
        const omega=Math.sqrt(Math.abs(omega2)),pole=Math.exp(-rate/RATE);
        const gain=4*Math.PI*SOUND_SPEED**2*receiver[i]*emitter[i]/RATE;
        const value=t=>gain*Math.exp(-rate*t)*(omega===0?t:
            (omega2>0?Math.sin(omega*t):Math.sinh(omega*t))/omega);
        const a=2*pole*(omega2>0?Math.cos(omega/RATE):Math.cosh(omega/RATE)),b=pole*pole;
        let previous=value(direct+(start-1)/RATE),current=value(direct+start/RATE);
        for(let j=start;j<length;j++) {
            impulse[j]+=current;
            const next=a*current-b*previous;
            previous=current;current=next;
        }
    }
    for(let i=start;i<length;i++) impulse[i]*=rise((i-start)/(0.005*RATE));
    return fft.realTransform(impulse);
}

function renderChannel(fft,scene,table,transition,source,seat,length,seed) {
    const {paths}=reflectedPaths(scene,source,seat);
    const first=paths.reduce((t,p)=>p.delayMs<t?p.delayMs:t,Infinity);
    const start=Number.isFinite(first)?Math.round(first*RATE/1000):0;
    const early=reflections(fft,source,paths);
    const late=diffuseSpectrum(fft,scene,start+Math.round(RATE*0.008),length,seed);
    const {real,imag}=modalTail(fft,scene,table,source,seat,start,length);
    const extension=speakerExtension(source);
    let power=0,weight=0;
    for(let k=0;k<real.length;k++) {
        const f=k*RATE/fft.size,t=highBandWeight(f,transition);
        const low=Math.sqrt((1-t)/(1+(extension/f)**4)),high=Math.sqrt(t);
        real[k]=low*real[k]+high*(early.real[k]+late.real[k]);
        imag[k]=low*imag[k]+high*(early.imag[k]+late.imag[k]);
        if(f>=20 && f<=20000) {
            power+=(real[k]**2+imag[k]**2)/f;
            weight+=1/f;
        }
    }
    const samples=new Float32Array(fft.inverseRealTransform(real,imag).subarray(0,length));
    for(let i=0;i<length;i++) samples[i]*=rise((length-1-i)/(0.02*RATE));
    return {samples,power:power/weight};
}

export function generateRoomIr(project,layout,table) {
    const {invalidReason,scene,sources,seats,transition}=prepareRoom(project,layout,table);
    if(invalidReason) throw new RangeError(invalidReason);
    const mains=['L','R'].map(channel=>sources.find(s=>s.type==='speaker' && s.channel===channel));
    if(mains.some(s=>!s)) throw new RangeError('Missing stereo speakers');
    const decay=[...scene.decay.bands,...scene.decay.seconds.slice(1)].reduce((a,b)=>a>b?a:b);
    const length=Math.round(RATE*(decay>1.95?2:decay+0.05));
    const fft=new FFT(2**Math.ceil(Math.log2(length+RATE*0.05)));
    const pair=mains.map((source,i)=>renderChannel(fft,scene,table,transition,source,seats[0],length,12345+i));
    // Limit pink-noise gain only when needed, preserving interchannel levels.
    const power=pair[0].power>pair[1].power?pair[0].power:pair[1].power;
    if(power>1) {
        const gain=1/Math.sqrt(power);
        for(const {samples} of pair) for(let i=0;i<length;i++) samples[i]*=gain;
    }
    return {sampleRate:RATE,channels:pair.map(result=>result.samples)};
}
