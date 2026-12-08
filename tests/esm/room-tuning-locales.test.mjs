import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';

const read=async lang=>JSON.parse(await readFile(new URL('../../features/room-tuning/locales/'+lang+'.json5',import.meta.url),'utf8'));
test('every Room Tuning language has all control labels and preserves format parameters',async()=>{
    const english=await read('en');
    const keys=Object.keys(english).sort();
    for(const lang of ['ar','es','fr','hi','ja','ko','pt','ru','zh']) {
        const locale=await read(lang);
        assert.deepEqual(Object.keys(locale).sort(),keys,lang);
        for(const [key,label] of Object.entries(locale)) {
            assert.ok(label.trim(),lang+' '+key);
            assert.deepEqual(label.match(/\{\w+\}/g)?.sort(),english[key].match(/\{\w+\}/g)?.sort(),lang+' '+key);
        }
    }
});
