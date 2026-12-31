// Mobile interface: compact layout, touch gestures in the grid and in the full-page view.
// Set SHOTS=<folder> to also save screenshots.
import { writeFileSync } from 'node:fs';
import { launch } from './lib.mjs';
const t = await launch({ width: 1000, height: 900 });
const { ev, json, key, send, waitFor, check, sleep, frame } = t;
const READY = `typeof imageList!=='undefined' && imageList.length>=12 && grid.dataset.loading==='false' && cellEls.size>0`;
const shot = async (name) => {
  if (!process.env.SHOTS) return;
  await sleep(350);
  writeFileSync(`${process.env.SHOTS}/${name}.png`, Buffer.from((await send('Page.captureScreenshot')).result.data, 'base64'));
};
const shown = (id) => ev(`getComputedStyle(document.getElementById('${id}')).display!=='none'`);
const click = (id) => ev(`document.getElementById('${id}').click()`);

await waitFor(READY);
check('desktop: no mobile controls, first photo selected', !await shown('m-bar') && await shown('header') && await ev(`selectedIndexes.size===1`));

const W = 390, H = 844;
await send('Emulation.setDeviceMetricsOverride', { width: W, height: H, deviceScaleFactor: 3, mobile: true, screenOrientation: { type: 'portraitPrimary', angle: 0 } });
await send('Emulation.setTouchEmulationEnabled', { enabled: true, maxTouchPoints: 5 });
await ev(`window.__old=true; 0`);
await send('Page.reload');
await waitFor(`!window.__old && ${READY}`);
await ev(`sortMode='name-asc'; applyCurrentSort(); renderGrid(); 0`);

const touch = (type, points) => send('Input.dispatchTouchEvent', { type, touchPoints: points.map(([x, y], id) => ({ x, y, id })) });
const tap = async (x, y) => { await touch('touchStart', [[x, y]]); await touch('touchEnd', []); };
const hold = async (x, y) => { await touch('touchStart', [[x, y]]); await sleep(600); await touch('touchEnd', []); await frame(); };
// Move one or two fingers from `from` to `to` (lists of points).
const drag = async (from, to, steps = 6) => {
  await touch('touchStart', from);
  for (let s = 1; s <= steps; s++) await touch('touchMove', from.map(([x, y], i) => [x + (to[i][0] - x) * s / steps, y + (to[i][1] - y) * s / steps]));
  await touch('touchEnd', []); await frame();
};
const cell = (i) => json(`(()=>{const r=cellEls.get(${i}).getBoundingClientRect();return JSON.stringify([r.left+r.width/2,r.top+r.height/2])})()`);
const el = (sel) => json(`(()=>{const r=document.querySelector('${sel}').getBoundingClientRect();return JSON.stringify([r.left+r.width/2,r.top+r.height/2])})()`);
const tapEl = async (sel) => tap(...await el(sel));

check('touch device: mobile layout', await ev(`document.body.classList.contains('mobile') && document.body.classList.contains('touch')`));
check('three columns, nothing wider than the screen', await ev(`cols===3 && document.documentElement.scrollWidth<=${W}`));
check('nothing selected by default', await ev(`selectedIndexes.size===0`));
await shot('grid');

// Panels
await tapEl('#m-options');
check('options open', await waitFor(`document.body.classList.contains('m-options')`) && await shown('header'));
check('controls fit the options panel', await ev(`(()=>{const h=document.getElementById('header');return h.scrollWidth<=h.clientWidth})()`));
await shot('options');
await tap(W / 2, 20);
check('tapping outside closes them', await waitFor(`!document.body.classList.contains('m-options')`));
await tapEl('#m-folders');
await waitFor(`document.getElementById('sidebar').getBoundingClientRect().left===0`);
await shot('folders');
await tapEl('.tree-row');
check('choosing a folder closes the drawer', await waitFor(`!document.body.classList.contains('m-drawer') && ${READY}`));
await ev(`sortMode='name-asc'; applyCurrentSort(); renderGrid(); 0`);

// Viewer
await tap(...await cell(1));
check('a tap opens the photo', await waitFor(`fullPageIndex===1`) && await shown('m-actions') && await shown('m-viewer-close'));
await waitFor(`fullPageImg.getAttribute('src').startsWith('/preview?') && fullPageImg.naturalWidth>0`);
await tapEl('.m-star[data-rating="4"]');
check('a star rates it', await waitFor(`imageList[1].rating==='4' && document.querySelectorAll('.m-star.on').length===4`));
await shot('viewer');
await tapEl('.m-star[data-rating="4"]');
check('the same star removes the rating', await waitFor(`imageList[1].rating===''`));
await drag([[300, 400]], [[80, 410]]);
check('swipe left: next photo', await waitFor(`fullPageIndex===2`));
await drag([[80, 400]], [[300, 410]]);
check('swipe right: previous photo', await waitFor(`fullPageIndex===1`));
await sleep(400);
await tap(200, 400); await sleep(500);
check('a tap hides the controls', !await shown('m-actions') && !await shown('m-viewer-close'));
await tap(200, 400); await sleep(500);
check('another tap shows them', await shown('m-actions'));

await waitFor(`fullPageImg.getAttribute('src').startsWith('/preview?') && fullPageImg.naturalWidth>0`);
const imgWidth = () => ev(`fullPageImg.getBoundingClientRect().width`);
const fitted = await imgWidth();
await drag([[180, 420], [220, 420]], [[80, 420], [320, 420]]);
check('pinch zooms in', await ev(`zoomState.active`) && await imgWidth() > fitted * 3, `${fitted} -> ${await imgWidth()}`);
const zoomed = await imgWidth();
check('then the original is loaded at the same size', await waitFor(`fullPageImg.getAttribute('src').startsWith('/photo?')`) && Math.abs(await imgWidth() - zoomed) < 1);
const left = await ev(`zoomState.x`);
await drag([[200, 420]], [[120, 420]]);
check('dragging pans instead of changing photo', await ev(`fullPageIndex===1`) && await ev(`zoomState.x`) < left - 40);
await drag([[40, 420], [350, 420]], [[180, 420], [210, 420]]);
check('pinching back fits the photo again', await ev(`!zoomState.active`) && Math.abs(await imgWidth() - fitted) < 2);
await tap(200, 420); await tap(200, 420);
check('double tap zooms to 1:1', await waitFor(`zoomState.active && Math.abs(zoomState.w-1000)<1`));
await tap(200, 420); await tap(200, 420);
check('double tap leaves the zoom', await waitFor(`!zoomState.active`));
await sleep(400);
await drag([[200, 300]], [[205, 520]]);
check('swipe down closes, nothing left selected', await waitFor(`fullPageIndex<0`) && await ev(`selectedIndexes.size===0`));

// Selection
await hold(...await cell(0));
check('long press selects and does not open', await ev(`selectedIndexes.size===1 && fullPageIndex<0`) && await shown('m-actions'));
await tap(...await cell(2)); await frame();
check('then a tap adds', await ev(`[...selectedIndexes].sort().join()==='0,2'`));
await hold(...await cell(5));
check('long press extends the range', await ev(`selectedIndexes.size===5`), String(await ev(`[...selectedIndexes].join()`)));
await tapEl('.m-star[data-rating="3"]');
check('a star rates all the selected', await waitFor(`imageList.filter(i=>i.rating==='3').length===5`));
await shot('selection');
await ev(`saveTag('Keep','#3fb950')`);
await waitFor(`tagDefs.length===1`);
await tapEl('#m-more');
await waitFor(`document.querySelector('#m-sheet .m-tag')`);
await tapEl('#m-sheet .m-tag');
check('the sheet tags the selected', await waitFor(`imageList.filter(i=>i.tags.includes('Keep')).length===5 && document.querySelector('.m-tag').getAttribute('aria-pressed')==='true'`));
await shot('sheet');

// Back button: sheet, then selection, then viewer
await ev(`history.back()`);
check('back closes the sheet', await waitFor(`!document.body.classList.contains('m-sheet')`) && await ev(`selectedIndexes.size===5`));
await ev(`history.back()`);
check('back clears the selection', await waitFor(`selectedIndexes.size===0`));
await tap(...await cell(4)); await waitFor(`fullPageIndex===4`); await sleep(100);
await tapEl('#m-more'); await sleep(100);
await ev(`[...document.querySelectorAll('#m-sheet button')].find(b=>b.textContent==='Download').click()`);
check('download from the viewer asks for that photo', await ev(`isDownloadModalOpen() && getSelectedPaths().join()===imageList[4].path`));
check('the dialog is above the photo', await ev(`!!document.elementFromPoint(${W / 2},${H / 2}).closest('#download-modal')`));
await shot('download');
await ev(`history.back()`);
check('back closes the dialog first', await waitFor(`!isDownloadModalOpen()`) && await ev(`fullPageIndex===4`));
await ev(`history.back()`);
check('then the photo', await waitFor(`fullPageIndex<0`) && await ev(`selectedIndexes.size===0`));

// A reload (switching profile does it) keeps the extra history entry
await ev(`window.__old=true; 0`);
await send('Page.reload');
await waitFor(`!window.__old && ${READY}`);
await tap(...await cell(4)); await waitFor(`fullPageIndex===4`);
await ev(`history.back()`);
check('back closes the photo after a reload too', await waitFor(`fullPageIndex<0 && imageList.length>=12`));

// Columns
await drag([[60, 300], [330, 300]], [[150, 300], [240, 300]]);
const more = await ev(`cols`);
check('pinching in shows more columns', more > 3 && await ev(`fullPageIndex<0 && selectedIndexes.size===0`), `cols=${more}`);
await drag([[160, 300], [230, 300]], [[60, 300], [330, 300]]);
check('pinching out shows fewer', await ev(`cols`) < more);
await ev(`setColumns(3)`);

// Dialogs fit
for (const id of ['tags', 'profiles', 'shortcuts', 'people', 'ai', 'assign']) {
  await ev(`document.getElementById('${id}-modal').classList.remove('hidden'); ${id === 'shortcuts' ? 'renderShortcutsDialog();' : ''}${id === 'profiles' ? 'renderProfilesDialog();' : ''} 0`);
  const over = await ev(`(()=>{const p=document.querySelector('#${id}-modal .dialog-panel');return p.scrollWidth-p.clientWidth})()`);
  check(`${id} dialog fits the width`, over <= 0, `overflow ${over}`);
  await shot(`dialog-${id}`);
  await ev(`document.getElementById('${id}-modal').classList.add('hidden')`);
}

// Landscape
await send('Emulation.setDeviceMetricsOverride', { width: H, height: W, deviceScaleFactor: 3, mobile: true, screenOrientation: { type: 'landscapePrimary', angle: 90 } });
await sleep(400);
check('landscape: more columns, nothing cut', await ev(`cols>3 && document.documentElement.scrollWidth<=${H}`), `cols=${await ev('cols')}`);
await shot('landscape');
await t.finish();
