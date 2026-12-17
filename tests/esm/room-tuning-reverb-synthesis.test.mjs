import assert from 'node:assert/strict';
import test from 'node:test';
import { Worker } from 'node:worker_threads';
import { RoomEngine } from '../../features/room-tuning/engine.js';
import { createProject } from '../../features/room-tuning/model.js';
import { SOUND_SPEED } from '../../features/room-tuning/modal.js';
import { OCTAVES } from '../../features/room-tuning/materials.js';
import { diffuseSpectrum } from '../../features/room-tuning/reverb.js';
import FFT from '../../js/utils/measurement-dsp/fft.js';

function nodeWorker() {
    const worker=new Worker(new URL('../helpers/room-tuning-node-worker.mjs',import.meta.url));
    const adapter={postMessage:(m,t)=>worker.postMessage(m,t),terminate:()=>worker.terminate()};
    worker.on('message',data=>adapter.onmessage({data}));
    worker.on('error',error=>adapter.onerror(error));
    return adapter;
}

function amplitude(x,f) {
    let re=0,im=0;
    for(let i=0;i<x.length;i++) {
        const phase=2*Math.PI*i*f/48000;
        re+=x[i]*Math.cos(phase);im+=x[i]*Math.sin(phase);
    }
    return Math.hypot(re,im);
}

test('Room IR uses a committed snapshot, retains physical delays and modes and shares the complete prediction table',async t=>{
    const engine=new RoomEngine(nodeWorker);
    t.after(()=>engine.dispose());
    const p=createProject(),options={mobile:true};
    const prediction=await engine.predict(p,'current',options);
    const first=Math.round(48*Math.min(...prediction.reflections.map(r=>r.delayMs)));
    const pending=engine.generateIr(p,'current',options);
    const seat=p.objects.find(o=>o.type==='seat');
    p.current[seat.id].y=2.5;
    const ir=await pending;
    assert.equal(ir.sampleRate,48000);
    assert.equal(ir.channels.length,2);
    const [left,right]=ir.channels;
    assert.ok(left instanceof Float32Array && left.length<=96000 && left.length===right.length);
    assert.notDeepEqual(left,right);
    assert.equal(left.at(-1),0);
    const energy=x=>x.reduce((s,v)=>s+v*v,0);
    assert.ok(energy(left.subarray(0,first-1))<left[first]**2*0.02);
    assert.equal(left.indexOf(left.reduce((a,b)=>Math.abs(a)>Math.abs(b)?a:b)),first);
    const node=await engine.generateIr(p,'current',options);
    const fundamental=SOUND_SPEED/(2*5);
    assert.ok(amplitude(left,fundamental)>5*amplitude(node.channels[0],fundamental));
    assert.deepEqual(await engine.generateIr(p,'plan',options),ir);
    assert.deepEqual(await engine.predict(p,'plan',options),prediction);
    p.calibration={absorption:Array(6).fill(3),damping:2};
    const treated=await engine.generateIr(p,'plan',options);
    assert.ok(energy(treated.channels[0].subarray(7000))<energy(left.subarray(7000))/10);
    assert.equal(engine.ready.size,1);
});

test('diffuse octave gains follow the predicted band power after RT60 shaping',()=>{
    const fft=new FFT(32768),bands=[0.32,0.44,0.47,0.56,0.43,0.37];
    const scene={geometry:{volume:50},decay:{bands}};
    const {real,imag}=diffuseSpectrum(fft,scene,600,30000,12345);
    for(const [i,f] of OCTAVES.entries()) {
        const start=Math.round(f/Math.SQRT2*fft.size/48000),end=Math.round(f*Math.SQRT2*fft.size/48000);
        let energy=0;
        for(let k=start;k<end;k++) energy+=real[k]**2+imag[k]**2;
        const expected=16*Math.PI*bands[i]/(0.161*50*(1+0.25*i));
        assert.ok(Math.abs(10*Math.log10(energy/(end-start)/expected))<1);
    }
});
