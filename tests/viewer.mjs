// Full-page viewer: screen-sized previews, placeholder, prefetch, cancellation.
import { launch } from './lib.mjs';
const t = await launch({ width: 1500, height: 900 });
const { ev, json, key, waitFor, check, sleep } = t;
await waitFor(`typeof imageList!=='undefined' && imageList.length>=12 && grid.dataset.loading==='false'`);
await ev(`sortMode='name-asc'; secondarySortMode='name-asc'; applyCurrentSort(); renderGrid();`);
const names = await json(`JSON.stringify(imageList.map(i=>i.name))`);
const cur = () => json(`JSON.stringify({src:fullPageImg.getAttribute('src'),w:fullPageImg.naturalWidth,h:fullPageImg.naturalHeight,idx:fullPageIndex})`);

const bucket = await ev(`previewWidth()`);
check('a preview bucket is chosen', [1600, 2560, 3840].includes(bucket), `w=${bucket}`);

await ev(`openFullPage(2)`);
check('thumbnail placeholder shows first', (await cur()).src.startsWith('/thumb?'));
await waitFor(`fullPageImg.getAttribute('src').startsWith('/preview?') && fullPageImg.naturalWidth>0`);
const preview = await cur();
check('then the screen-sized preview', preview.src.includes(`w=${bucket}`) && Math.max(preview.w, preview.h) === Math.min(bucket, 3000), JSON.stringify(preview).slice(0, 140));

await sleep(1500);
const fetched = await json(`JSON.stringify(performance.getEntriesByType('resource').filter(r=>r.name.includes('/preview')).map(r=>decodeURIComponent(r.name.match(/path=([^&]*)/)[1])))`);
check('neighbours +1, +2 and -1 are prefetched', [names[3], names[4], names[1]].every((n) => fetched.includes(n)), fetched.join(','));

await ev(`fullPageNavigate(1)`);
await waitFor(`fullPageIndex===3 && fullPageImg.getAttribute('src').startsWith('/preview?') && fullPageImg.naturalWidth>0`, 3000);
check('navigating shows the prefetched preview', (await cur()).idx === 3);

await ev(`for(let i=0;i<5;i++) fullPageNavigate(1)`);
await sleep(2500);
const rapid = await cur();
check('rapid navigation settles on the last photo', rapid.idx === 8 && rapid.src.includes('path=' + names[8]) && rapid.src.startsWith('/preview?'));

await ev(`closeFullPage()`); await sleep(200);
check('closing clears the viewer', await ev(`!fullPageImg.getAttribute('src') && viewerLoader===null`));

await ev(`openFullPage(2)`);
const started = Date.now();
await waitFor(`fullPageImg.getAttribute('src').startsWith('/preview?')`, 1000);
check('reopening shows the cached preview at once', Date.now() - started < 300, `${Date.now() - started} ms`);

await key('4'); await sleep(500);
check('rating key works inside the viewer', await ev(`imageList[fullPageIndex].rating==='4'`));
await t.finish();
