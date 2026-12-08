import { parentPort } from 'node:worker_threads';
import { installWorker } from '../../features/room-tuning/calculation-worker.js';

const port={postMessage:(message,transfer)=>parentPort.postMessage(message,transfer)};
installWorker(port);
parentPort.on('message',data=>port.onmessage({data}));
