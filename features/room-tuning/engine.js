import { modeKey } from './acoustics.js';
import { displacesAir } from './materials.js';

const copy=project=>structuredClone(project);
export function optimizationKey(project,originalIds=project.objects.map(o=>o.id)) {
    const objects=project.objects.filter(o=>originalIds.includes(o.id)||project.current[o.id]);
    // Imported JSON and undo snapshots can have different property insertion order.
    return JSON.stringify([project.room,objects,project.current,project.system,project.optimization,project.calibration],
        (_,v)=>v && typeof v==='object' && !Array.isArray(v)?Object.fromEntries(Object.keys(v).sort().map(k=>[k,v[k]])):v);
}
const workerUrl=new URL('./calculation-worker.js',import.meta.url);
function connection(factory) {
    const worker=factory(workerUrl,{type:'module'});
    const pending=new Map();
    let sequence=0,closed=false;
    worker.onmessage=async ({data})=>{
        const request=pending.get(data.id);
        if(!request) return;
        if(data.type==='progress') {request.onProgress?.(data.value);return;}
        if(data.type==='exact') {
            try {
                const value=await request.exactPrediction(data.project);
                if(!closed) worker.postMessage({id:data.id,type:'exactResult',value});
            } catch(error) {
                if(!closed) worker.postMessage({id:data.id,type:'exactResult',error:String(error)});
            }
            return;
        }
        pending.delete(data.id);
        if(data.type==='error') request.reject(Object.assign(new Error(data.message),{code:data.code}));
        else request.resolve(data.value);
    };
    function abort(error) {
        for(const r of pending.values()) r.reject(error);
        pending.clear();
    }
    worker.onerror=event=>abort(new Error(event.message||'Worker failed'));
    return {
        send(type,payload={},buffers=[],onProgress,exactPrediction) {
            if(closed) return Promise.reject(new DOMException('Superseded','AbortError'));
            const id=++sequence;
            const promise=new Promise((resolve,reject)=>{
                pending.set(id,{resolve,reject,onProgress,exactPrediction});
                try {worker.postMessage({...payload,id,type},buffers);}
                catch(error) {pending.delete(id);reject(error);}
            });
            promise.requestId=id;
            return promise;
        },
        cancel(id) {worker.postMessage({id,type:'cancel'});},
        close() {if(closed) return;closed=true;worker.terminate();abort(new DOMException('Superseded','AbortError'));}
    };
}
function buffers(table) {
    return [table.grid.mass,table.grid.matrix,table.modes,table.indices,...Object.values(table.fields||{})]
        .filter(Boolean).map(v=>v.buffer);
}

export class RoomEngine {
    constructor(factory=(url,opts)=>new Worker(url,opts)) {
        this.factory=factory;
        this.interactive=connection(factory);
        this.keys=new Map();
        this.ready=new Set();
        this.jobs=new Map();
        this.sequence=new Map();
        this.inFlight=new Map();
        this.backgroundWorkers=new Set();
        this.solidMap=null;
        this.refreshWorkers=new Map();
        this.lastGood=new Map();
        this.queue=Promise.resolve();
        this.optimization=null;
        this.closed=false;
    }
    update(project) {
        if(this.optimization && this.optimization.key!==optimizationKey(project,this.optimization.originalIds)) {
            this.optimization.worker.close();
            this.optimization=null;
        }
    }
    needed(key) {return this.optimization?.pinnedKey===key || [...this.keys.values()].includes(key);}
    async evictUnused() {
        for(const key of this.ready) if(!this.needed(key) && ![...this.lastGood.values()].includes(key)) {
            this.ready.delete(key);
            await this.interactive.send('evict',{key});
        }
    }
    async ensure(project,layout,options={}) {
        const key=modeKey(project,layout,!!options.mobile),previous=this.keys.get(layout);
        if(!options.pinned) this.keys.set(layout,key);
        if(previous && previous!==key && !this.needed(previous)) {
            this.jobs.get(previous)?.worker?.close();
            this.jobs.delete(previous);
        }
        if(this.ready.has(key)) return key;
        if(this.jobs.has(key)) return this.jobs.get(key).promise;
        const job={};
        const run=async()=>{
            if(this.closed || this.jobs.get(key)!==job || !this.needed(key)) throw new DOMException('Superseded','AbortError');
            job.worker=connection(this.factory);
            try {
                options.onProgress?.(0);
                const table=await job.worker.send('solve',{key,project,layout,options:{mobile:!!options.mobile}},[],options.onProgress);
                if(!this.needed(key)) throw new DOMException('Superseded','AbortError');
                await this.interactive.send('install',{key,table},buffers(table));
                this.ready.add(key);
                await this.evictUnused();
                return key;
            } finally { job.worker.close(); }
        };
        // Serialising the large solve workspaces also bounds memory on mobile.
        job.promise=this.queue.then(run).finally(()=>{if(this.jobs.get(key)===job) this.jobs.delete(key);});
        this.queue=job.promise.catch(()=>{});
        this.jobs.set(key,job);
        return job.promise;
    }
    async calculate(type,project,layout,options={}) {
        this.update(project);
        const tag=type+'/'+layout,id=(this.sequence.get(tag)||0)+1;
        this.sequence.set(tag,id);
        if(type==='map' && this.inFlight.has(tag)) this.interactive.cancel(this.inFlight.get(tag).requestId);
        const {onProgress,onStale,...settings}=options;
        const prior=this.lastGood.get(layout),desired=modeKey(project,layout,!!options.mobile);
        const stale=prior && prior!==desired && this.ready.has(prior);
        const payload={project,layout,options:settings};
        try {
            const draggingShape=settings.dragging && stale;
            if(stale && onStale) this.interactive.send(type,{...payload,key:prior}).then(r=>{
                if(this.sequence.get(tag)===id) onStale(r);
            }).catch(error=>console.debug('Room Tuning stale preview',error));
            if(settings.dragging && !prior && !this.ready.has(desired)) return null;
            const key=draggingShape?prior:await this.ensure(project,layout,{...settings,onProgress});
            if(this.closed || this.sequence.get(tag)!==id) return null;
            const pending=this.inFlight.get(tag);
            if(pending) {
                await pending;
                if(this.sequence.get(tag)!==id) return null;
            }
            const request=this.interactive.send(type,{...payload,key});
            this.inFlight.set(tag,request);
            let result;
            try {result=await request;}
            finally {if(this.inFlight.get(tag)===request) this.inFlight.delete(tag);}
            if(this.sequence.get(tag)!==id) return null;
            if(!draggingShape) this.lastGood.set(layout,key);
            return result;
        } catch(error) {if(error.name==='AbortError') return null;throw error;}
    }
    predict(project,layout='current',options={}) {return this.calculate('predict',project,layout,options);}
    generateIr(project,layout='current',{mobile,onProgress}={}) {
        return this.calculate('generateIr',copy(project),layout,{mobile,onProgress});
    }
    async map(project,layout='current',options={}) {
        this.solidMap?.close();
        this.solidMap=null;
        const object=project.objects.find(o=>o.id===options.id);
        if(options.kind!=='placement' || !object || !displacesAir(object,project[layout][object.id])) return this.calculate('map',project,layout,options);
        if(options.dragging) return null;
        const worker=connection(this.factory);
        this.solidMap=worker;
        try {
            const key=await this.ensure(project,layout,options);
            if(this.solidMap!==worker) return null;
            const table=await this.interactive.send('copy',{key});
            await worker.send('install',{key,table},buffers(table));
            return await worker.send('map',{key,project,layout,options});
        } catch(error) {if(error.name==='AbortError') return null;throw error;}
        finally {
            worker.close();
            if(this.solidMap===worker) this.solidMap=null;
        }
    }
    async background(type,project,options={}) {
        const snapshot=copy(project);
        this.update(snapshot);
        if(type==='optimize') this.optimization?.worker.close();
        const worker=connection(this.factory);
        if(type==='treatments' || type==='candidates') {
            this.refreshWorkers.get(type)?.close();
            this.refreshWorkers.set(type,worker);
        }
        this.backgroundWorkers.add(worker);
        const state={worker,key:optimizationKey(snapshot),originalIds:snapshot.objects.map(o=>o.id),
            pinnedKey:modeKey(snapshot,'plan',!!options.mobile),cancelled:false};
        if(type==='optimize') this.optimization=state;
        try {
            const keys=new Map();
            for(const layout of (type==='actions'?['current','plan']:['plan']))
                keys.set(await this.ensure(snapshot,layout,{...options,pinned:type==='optimize'}),layout);
            if(type==='optimize' && this.optimization!==state) return null;
            for(const [key,layout] of keys) {
                if(type==='optimize' && layout!=='plan') continue;
                const table=await this.interactive.send('copy',{key,project:snapshot,layout,options:{compact:type==='optimize'}});
                await worker.send('install',{key,table},buffers(table));
            }
            const configuration={mobile:!!options.mobile,recommendation:options.recommendation};
            const promise=worker.send(type,{project:snapshot,candidates:options.candidates,options:configuration},[],options.onProgress,
                p=>this.interactive.send('predict',{project:p,layout:'plan',key:modeKey(p,'plan',!!options.mobile)}));
            state.id=promise.requestId;
            if(state.cancelled) worker.cancel(state.id);
            return await promise;
        } catch(error) {if(error.name==='AbortError') return null;throw error;}
        finally {
            worker.close();
            this.backgroundWorkers.delete(worker);
            if(this.optimization===state) this.optimization=null;
            if(type==='optimize' && !this.closed) await this.evictUnused();
            if(this.refreshWorkers.get(type)===worker) this.refreshWorkers.delete(type);
        }
    }
    optimize(project,options={}) {return this.background('optimize',project,options);}
    treatments(project,options={}) {return this.background('treatments',project,options);}
    candidates(project,candidates,options={}) {return this.background('candidates',project,{...options,candidates});}
    actions(project,options={}) {return this.background('actions',project,options);}
    calibrate(impulse,sampleRate,prediction) {
        return this.interactive.send('calibrate',{impulse,sampleRate,prediction});
    }
    cancelOptimization() {
        const state=this.optimization;
        if(!state) return;
        state.cancelled=true;
        if(state.id) state.worker.cancel(state.id);
    }
    dispose() {
        this.closed=true;
        this.solidMap?.close();
        for(const worker of this.backgroundWorkers) worker.close();
        for(const job of this.jobs.values()) job.worker?.close();
        this.interactive.close();
        this.ready.clear();
    }
}
