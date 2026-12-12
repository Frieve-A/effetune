import FFT from '../../js/utils/measurement-dsp/fft.js';
import { OCTAVES } from './materials.js';
import { AIR_LOSS,effectiveArea,equivalentAbsorption } from './acoustics.js';

// Bandpass, Schroeder reverse energy integral, then a least-squares T20 fit.
// Reject windows dominated by the noise floor and extrapolate the fitted slope to 60 dB.
export function estimateDecay(impulse,sampleRate,frequency,q=Math.SQRT2,minimumSpan=0) {
    if(!impulse?.length || !(sampleRate>2*frequency) || !(frequency>0)) return null;
    const w=2*Math.PI*frequency/sampleRate,alpha=Math.sin(w)/(2*q);
    const b=alpha/(1+alpha),a1=-2*Math.cos(w)/(1+alpha),a2=(1-alpha)/(1+alpha);
    const stride=Math.max(1,Math.floor(sampleRate/1000));
    const energy=new Float64Array(Math.ceil(impulse.length/stride));
    let x1=0,x2=0,y1=0,y2=0,total=0;
    for(let i=0;i<impulse.length;i++) {
        const x=impulse[i],y=b*(x-x2)-a1*y1-a2*y2;
        x2=x1;x1=x;y2=y1;y1=y;
        energy[Math.floor(i/stride)]+=y*y;total+=y*y;
    }
    if(!(total>0)) return null;
    const tail=energy.subarray(Math.floor(energy.length*0.9));
    const noise=tail.reduce((s,x)=>s+x,0)/tail.length;
    let reverse=0,n=0,sx=0,sy=0,sxx=0,sxy=0,syy=0,lowest=Infinity,highest=-Infinity;
    for(let i=energy.length-1;i>=0;i--) {
        reverse+=energy[i]-noise;
        if(reverse<=0) continue;
        const level=10*Math.log10(reverse/total);
        if(level< -25 || level> -5 || reverse<noise*(energy.length-i)*2) continue;
        lowest=Math.min(lowest,level);highest=Math.max(highest,level);
        const t=i*stride/sampleRate;
        n++;sx+=t;sy+=level;sxx+=t*t;sxy+=t*level;syy+=level*level;
    }
    const slope=(n*sxy-sx*sy)/(n*sxx-sx*sx);
    const r2=(n*sxy-sx*sy)**2/((n*sxx-sx*sx)*(n*syy-sy*sy));
    return highest-lowest>=minimumSpan && n>sampleRate/stride*0.01 && slope<0 && r2>0.75 ? -60/slope:null;
}

// Measure excitation independently of the decay filter. A leaking stopband can
// have an excellent T20 fit to a strong tone that lies in another octave.
function excitation(signal,fs,modes,centers=OCTAVES,bandsPerOctave=1) {
    const n=2**Math.ceil(Math.log2(Math.max(32,Math.min(signal.length,fs/4))));
    const fft=new FFT(n),x=new Float64Array(n),re=x.slice(),im=x.slice();
    const energies=centers.map(()=>0),modalEnergy=modes.map(()=>0);
    let total=0;
    for(let start=0;start<Math.min(fs,signal.length);start+=n/2) {
        for(let k=0;k<n;k++) x[k]=(signal[start+k]||0)*(1-Math.cos(2*Math.PI*k/(n-1)))/2;
        fft.transform(re,im,x);
        for(let k=1;k<n/2;k++) {
            const power=re[k]**2+im[k]**2,f=k*fs/n;
            total+=power;
            if(f<=210) modes.forEach((m,i)=>{
                if(Math.abs(f-m.frequency)<=Math.max(fs/n*1.5,3/m.seconds)) modalEnergy[i]+=power;
            });
            const index=Math.round(bandsPerOctave*Math.log2(f/centers[0]));
            if(index>=0 && index<energies.length) energies[index]+=power;
        }
    }
    return {octaves:energies.map(v=>v>total*0.0001),modes:modes.filter((_,i)=>modalEnergy[i]>total*0.0001)};
}

export function measuredDecay(signal,sampleRate,lowBass) {
    if(!signal.length || !(sampleRate>0))return [];
    const centers=lowBass?Array.from({length:13},(_,i)=>20*2**(i/3)):OCTAVES;
    const excited=excitation(signal,sampleRate,[],centers,lowBass?3:1).octaves;
    const q=lowBass?1/(2**(1/6)-2**(-1/6)):Math.SQRT2;
    return centers.map((frequency,i)=>{
        if(!excited[i])return [frequency,null];
        const seconds=estimateDecay(signal,sampleRate,frequency,q,18);
        if(seconds===null)return [frequency,null];
        if(lowBass){
            // Skip estimates close to the decay of the analysis filter itself.
            const alpha=Math.sin(2*Math.PI*frequency/sampleRate)/(2*q);
            const poleDecay=-0.5*sampleRate*Math.log((1-alpha)/(1+alpha));
            if(seconds*poleDecay<1.2*Math.log(1000))return [frequency,null];
        }
        return [frequency,seconds];
    });
}

// Fit the single shared modal damping parameter while allowing an independent
// amplitude and phase for each pole. Orthogonal projection separates nearby
// resonances without attributing the longest tail to every predicted pole.
function modalScale(signal,fs,modes) {
    const stride=Math.max(1,Math.floor(fs/750)),rate=fs/stride;
    const half=stride>1?stride*8:0;
    const n=Math.min(Math.floor((signal.length-2*half)/stride),Math.ceil(2*rate));
    if(n<rate/12 || !modes.length) return null;
    const y=new Float64Array(n);
    // Evaluate the anti-alias low-pass FIR only at the retained instants.
    // Starting on a full window keeps the IR onset transient out of the fit.
    const cutoff=0.36/stride,taps=Float64Array.from({length:2*half+1},(_,i)=>{
        const j=i-half;
        const sinc=j?Math.sin(2*Math.PI*cutoff*j)/(Math.PI*j):2*cutoff;
        return half?sinc*(0.42+0.5*Math.cos(Math.PI*j/half)+0.08*Math.cos(2*Math.PI*j/half)):1;
    });
    for(let i=0;i<n;i++) for(let j=0;j<taps.length;j++) y[i]+=signal[i*stride+j]*taps[j];
    const energy=y.reduce((sum,v)=>sum+v*v,0);
    if(!energy) return null;
    const waves=modes.flatMap(m=>[Math.cos,Math.sin].map(fn=>({
        lambda:Math.log(1000)/(m.seconds*rate),wave:Float64Array.from(y,(_,i)=>fn(i*2*Math.PI*m.frequency/rate))
    })));
    const fit=multiplier=>{
        const basis=[];
        let explained=0;
        for(const {lambda,wave} of waves) {
            const column=wave.slice(),decay=Math.exp(-lambda*multiplier);
            let envelope=1;
            for(let i=0;i<n;i++) {column[i]*=envelope;envelope*=decay;}
            for(const q of basis) {
                let product=0;
                for(let i=0;i<n;i++) product+=q[i]*column[i];
                for(let i=0;i<n;i++) column[i]-=product*q[i];
            }
            let norm=0,product=0;
            for(let i=0;i<n;i++) {norm+=column[i]**2;product+=y[i]*column[i];}
            if(norm<1e-7) continue;
            explained+=product**2/norm;
            const inverse=1/Math.sqrt(norm);
            for(let i=0;i<n;i++) column[i]*=inverse;
            basis.push(column);
        }
        return explained/energy;
    };
    let best=1,quality=0;
    for(let j=-7;j<=7;j++) {
        const value=5**(j/7),q=fit(value);
        if(q>quality) {best=value;quality=q;}
    }
    for(const step of [0.1,0.04,0.015]) {
        const center=best;
        for(const sign of [-1,1]) {
            const value=Math.min(5,Math.max(0.2,center*Math.exp(sign*step))),q=fit(value);
            if(q>quality) {best=value;quality=q;}
        }
    }
    if(quality<0.85 || quality-Math.min(fit(best*0.65),fit(best*1.5))<0.001) return null;
    return best;
}

export function calibrateImpulse(impulse,sampleRate,prediction) {
    if(!impulse?.length) return null;
    const bounded=v=>Math.max(0.2,Math.min(5,v));
    let peak=0;
    for(const v of impulse) peak=Math.max(peak,Math.abs(v));
    if(!peak) return null;
    const onset=impulse.findIndex(v=>Math.abs(v)>peak*0.002),signal=impulse.subarray?impulse.subarray(onset):impulse.slice(onset);
    const modes=prediction.modes.filter(m=>m.frequency>=25&&m.frequency<=180&&m.seconds>0).slice(0,16);
    const excited=excitation(signal,sampleRate,modes);
    const measured=OCTAVES.map((f,i)=>excited.octaves[i]?estimateDecay(signal,sampleRate,f):null);
    const scale=modalScale(signal,sampleRate,excited.modes);
    if(measured.every(v=>!v) && !scale) return null;
    const reference=prediction.calibrationReference;
    function multiplier(time,i) {
        const original=reference?.previous?.absorption?.[i]??1;
        if(!time) return original;
        const predicted=prediction.reverb[i].seconds;
        if(!reference) return bounded(predicted/time);
        const effective=t=>equivalentAbsorption(reference.volume,reference.area,t,AIR_LOSS[i]);
        if(reference.absorbers?.[i]) {
            const parts=reference.absorbers[i],target=effective(time);
            if(Math.abs(effectiveArea(parts,original)-target)<1e-6) return original;
            let lo=0.2,hi=5;
            for(let k=0;k<22;k++) {
                const mid=(lo+hi)/2;
                if(effectiveArea(parts,mid)<target) lo=mid; else hi=mid;
            }
            return (lo+hi)/2;
        }
        return bounded(original*effective(time)/Math.max(0.001*reference.area,effective(predicted)));
    }
    const previous=reference?.previous?.damping??1;
    return {absorption:measured.map(multiplier),damping:scale?bounded(previous*scale):previous,
        measured,before:prediction.reverb.map(band=>band.seconds)};
}
