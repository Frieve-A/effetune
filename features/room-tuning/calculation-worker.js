import { solveModes,isRoomMemoryError } from './modal.js';
import { acousticSolids } from './acoustics.js';
import { predictRoom } from './prediction.js';
import { generateRoomIr } from './reverb.js';
import { optimizeRoom,placementMap,rankActions,treatmentSearch,rescoreCandidates } from './search.js';
import { calibrateImpulse } from './calibration.js';
import { optimizerTable } from './optimizer-table.js';

export function transferableBuffers(value,result=new Set()) {
    if(ArrayBuffer.isView(value)) result.add(value.buffer);
    else if(value && typeof value==='object') for(const v of Object.values(value)) transferableBuffers(v,result);
    return [...result];
}

export function installWorker(port) {
    const tables=new Map(),cancelled=new Set(),predictions=new Map();
    port.onmessage=async ({data})=>{
        const {id,type,key,project,layout='current',options={}}=data;
        const progress=value=>port.postMessage({id,type:'progress',value});
        if(type==='cancel') {cancelled.add(id);return;}
        if(type==='exactResult') {
            const pending=predictions.get(id);
            predictions.delete(id);
            if(data.error) pending?.reject(new Error(data.error));
            else pending?.resolve(data.value);
            return;
        }
        try {
            let value;
            switch(type) {
            case 'solve':
                value=solveModes(acousticSolids(project,layout),{mobile:options.mobile,onProgress:progress});
                break;
            case 'install':
                tables.set(key,data.table);
                break;
            case 'evict':
                tables.delete(key);
                break;
            case 'copy':
                value=options.compact?optimizerTable(project,layout,tables.get(key)):structuredClone(tables.get(key));
                break;
            case 'predict':
                value=predictRoom(project,layout,tables.get(key),options);
                break;
            case 'generateIr':
                value=generateRoomIr(project,layout,tables.get(key));
                break;
            case 'map':
                value=await placementMap(project,layout,tables.get(key),{...options,cancelled:()=>cancelled.has(id)});
                break;
            case 'optimize':
                value=await optimizeRoom(project,tables,{...options,onProgress:progress,cancelled:()=>cancelled.has(id),
                    exactPrediction:p=>new Promise((resolve,reject)=>{
                        predictions.set(id,{resolve,reject});
                        port.postMessage({id,type:'exact',project:p});
                    })});
                break;
            case 'treatments':
                value=await treatmentSearch(project,tables,{...options,cancelled:()=>cancelled.has(id)});
                break;
            case 'candidates':
                value=rescoreCandidates(project,data.candidates,tables,options);
                break;
            case 'actions':
                value=rankActions(project,tables,options);
                break;
            case 'calibrate':
                value=calibrateImpulse(data.impulse,data.sampleRate,data.prediction);
                break;
            default: throw new Error('Unknown room calculation');
            }
            port.postMessage({id,type:'result',value},transferableBuffers(value));
        } catch(error) {
            port.postMessage({id,type:'error',message:String(error?.message||error),code:isRoomMemoryError(error)?'roomMemory':undefined});
        } finally { cancelled.delete(id); }
    };
}

if(typeof WorkerGlobalScope!=='undefined' && globalThis instanceof WorkerGlobalScope) installWorker(globalThis);
