// 1:1 zoom in the full-page viewer.
import { launch } from './lib.mjs';
const t = await launch({ width: 1000, height: 700 });
const { ev, json, mouse, waitFor, check, sleep } = t;
await waitFor(`typeof imageList!=='undefined' && imageList.length>=12 && grid.dataset.loading==='false'`);
const st = () => json(`(()=>{const r=fullPageImg.getBoundingClientRect();return JSON.stringify({zoomed:fullPageEl.classList.contains('zoomed'),l:r.left,t:r.top,w:r.width,h:r.height,nw:fullPageImg.naturalWidth,nh:fullPageImg.naturalHeight,dpr:devicePixelRatio,vw:fullPageEl.clientWidth,vh:fullPageEl.clientHeight})})()`);
const shiftZ = () => ev(`document.dispatchEvent(new KeyboardEvent('keydown',{key:'Z',shiftKey:true,bubbles:true,cancelable:true}))`);

await ev(`openFullPage(2)`);
await waitFor(`fullPageImg.getAttribute('src').startsWith('/preview?') && fullPageImg.naturalWidth>0`);
let s = await st();
check('starts fitted to the window', !s.zoomed && s.w <= s.vw + 1 && s.h <= s.vh + 1, `${s.w}x${s.h}`);

await mouse('mousePressed', 700, 350); await mouse('mouseReleased', 700, 350);
await waitFor(`fullPageEl.classList.contains('zoomed')`);
s = await st();
check('click zooms to 1:1', s.zoomed && Math.abs(s.w - s.nw / s.dpr) < 1.5 && Math.abs(s.h - s.nh / s.dpr) < 1.5, `${s.w}x${s.h} natural ${s.nw}x${s.nh}`);
check('the original (not the preview) is shown', Math.max(s.nw, s.nh) === 3000);
check('image covers the window', s.l <= 0 && s.t <= 0 && s.l + s.w >= s.vw - 1 && s.t + s.h >= s.vh - 1, `l=${s.l} t=${s.t}`);

// Drag by a small amount away from the edges (move toward the image centre first).
await mouse('mousePressed', 100, 100); await mouse('mouseMoved', 100, 100, { buttons: 1 });
for (let k = 1; k <= 4; k++) await mouse('mouseMoved', 100 + k * 100, 100 + k * 100, { buttons: 1 });
await mouse('mouseReleased', 500, 500); await sleep(100);
const panned = await st();
check('dragging pans and stays zoomed', panned.zoomed && (panned.l !== s.l || panned.t !== s.t));

// Pan far beyond the corner: clamped to the image edges.
await mouse('mousePressed', 50, 50);
for (let k = 1; k <= 12; k++) await mouse('mouseMoved', 50 + k * 400, 50 + k * 400, { buttons: 1 });
await mouse('mouseReleased', 4850, 4850); await sleep(100);
s = await st();
check('panning clamps at the top-left edge', Math.abs(s.l) < 1 && Math.abs(s.t) < 1, `l=${s.l} t=${s.t}`);

await shiftZ(); await sleep(400);
s = await st();
check('Shift+Z leaves zoom', !s.zoomed && s.w <= s.vw + 1);
await shiftZ();
await waitFor(`fullPageEl.classList.contains('zoomed')`);
s = await st();
check('Shift+Z zooms around the centre', s.zoomed && Math.abs(s.l + s.w / 2 - s.vw / 2) < 2 && Math.abs(s.t + s.h / 2 - s.vh / 2) < 2);

await ev(`fullPageNavigate(1)`); await sleep(800);
check('navigating to another photo exits zoom', !(await st()).zoomed);

await mouse('mousePressed', 400, 300); await mouse('mouseReleased', 400, 300);
await waitFor(`fullPageEl.classList.contains('zoomed')`);
await ev(`closeFullPage()`); await sleep(100);
check('closing the viewer resets zoom', await ev(`!fullPageEl.classList.contains('zoomed') && fullPageImg.style.width===''`));
await t.finish();
