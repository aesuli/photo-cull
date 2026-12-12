// Timing report for a large folder (informational; only fails on JS errors).
import { launch } from './lib.mjs';
const t = await launch({ width: 1600, height: 1000 });
const { ev, json, waitFor, sleep } = t;
const t0 = Date.now();
await waitFor(`typeof imageList!=='undefined' && imageList.length>0 && grid.dataset.loading==='false'`, 180000);
const N = await ev(`imageList.length`);
const ready = Date.now() - t0;
await sleep(1500);
const snap = async () => json(`JSON.stringify({nodes:document.getElementsByTagName('*').length,cells:document.querySelectorAll('.cell').length})`);
const time = (expr) => ev(`(async()=>{const t=performance.now();${expr};await new Promise(r=>requestAnimationFrame(()=>requestAnimationFrame(r)));return Math.round(performance.now()-t)})()`);
console.log(`images: ${N}`);
console.log(`ready: ${ready} ms`, JSON.stringify(await snap()));
console.log('select-all:', await time(`actionById('select-all').run()`), 'ms');
console.log('open+close viewer:', await time(`openFullPage(${Math.floor(N / 4)}); closeFullPage()`), 'ms');
console.log('jump to last:', await time(`keepCellVisible(${N - 1})`), 'ms');
console.log('change columns:', await time(`setColumns(8)`), 'ms');
console.log('toggle groups:', await time(`actionById('toggle-groups').run()`), 'ms');
await t.finish();
