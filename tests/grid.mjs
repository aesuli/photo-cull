// Virtualized grid: geometry, keyboard navigation, selection, relayout, DOM size.
// Works for any image count (run.py --large uses 20000); positions are relative to N.
import { launch } from './lib.mjs';
const t = await launch({ width: 1500, height: 900 });
const { ev, json, key, frame, waitFor, check, sleep } = t;
await waitFor(`typeof imageList!=='undefined' && imageList.length>0 && grid.dataset.loading==='false'`, 120000);
await sleep(800);
const N = await ev(`imageList.length`);
const last = N - 1, mid = Math.floor(N / 2), a = Math.floor(N * 0.35), b = Math.floor(N * 0.75);
console.log(`images: ${N}`);

const geometry = `(()=>{
  const gTop=grid.getBoundingClientRect().top, rows=gridLayout.rows; let worst=0, n=0, seps=0;
  renderedRows.els.forEach((els,r)=>{ const row=rows[r]; const actual=els[0].getBoundingClientRect().top-gTop;
     const predicted=row.top+(row.label!==null?8:0); worst=Math.max(worst,Math.abs(actual-predicted)); n++; if(row.label!==null)seps++; });
  return JSON.stringify({worst:+worst.toFixed(2),rows:n,seps,gridH:+grid.getBoundingClientRect().height.toFixed(1),total:+gridLayout.total.toFixed(1),cells:cellEls.size});
})()`;
await ev(`sortMode='name-asc'; setNameGroupingPrefixLength(5); updateSortButton(); updateGroupingOptionControls(); applyCurrentSort(); setDefaultSelection(); renderGrid();`); await sleep(300);
const seps = await ev(`gridLayout.rows.filter(r=>r.label!==null).length`);
check('name grouping produces separators', seps >= 1, `${seps} separators`);

for (const frac of [0, 0.13, 0.5, 0.77, 1]) {
  await ev(`gallery.scrollTop=(gallery.scrollHeight-gallery.clientHeight)*${frac}`); await frame(); await sleep(150);
  const g = await json(geometry);
  check(`rendered rows match the layout @${frac}`, g.worst < 1.5 && Math.abs(g.gridH - g.total) < 2, JSON.stringify(g));
}
const end = await json(`JSON.stringify({last:cellEls.has(${last}), gap:Math.round(gallery.getBoundingClientRect().bottom-cellEls.get(${last}).getBoundingClientRect().bottom)})`);
check('end of the list is reachable', end.last && end.gap >= 0 && end.gap < 30, JSON.stringify(end));

await ev(`selectOnly(${mid}); activeIndex=${mid}; anchorIndex=${mid}; keepCellVisible(${mid}); updateSelectionStyles();`); await frame();
const downs = Math.min(60, Math.floor((N - mid) / 20));
for (let i = 0; i < downs; i++) await key('ArrowDown');
await frame(); await sleep(100);
const nav = await json(`(()=>{const c=cellEls.get(activeIndex);const r=c&&c.getBoundingClientRect(),g=gallery.getBoundingClientRect();return JSON.stringify({active:activeIndex,cols,rendered:!!c,visible:!!c&&r.top>=g.top-1&&r.bottom<=g.bottom+1,selected:!!c&&c.classList.contains('selected'),activeClass:!!c&&c.classList.contains('active')})})()`);
check(`ArrowDown x${downs} stays visible and selected`, nav.active === mid + downs * nav.cols && nav.rendered && nav.visible && nav.selected && nav.activeClass, JSON.stringify(nav));
await key('End'); await frame();
check('End jumps to the last image', await ev(`activeIndex===${last} && !!cellEls.get(${last})`));
await key('Home'); await frame();
check('Home jumps to the first image', await ev(`activeIndex===0 && !!cellEls.get(0) && gallery.scrollTop<5`));

await ev(`actionById('select-all').run()`); await frame();
check('select-all marks rendered cells', await ev(`[...cellEls.values()].every(c=>c.classList.contains('selected')) && selectedIndexes.size===${N}`));
await ev(`gallery.scrollTop=gallery.scrollHeight/2`); await frame(); await sleep(150);
check('cells created later are selected too', await ev(`[...cellEls.values()].every(c=>c.classList.contains('selected'))`));
await ev(`selectOnly(${b}); activeIndex=${b}; anchorIndex=${b}; keepCellVisible(${b}); updateSelectionStyles(); gallery.scrollTop=0`); await frame(); await sleep(100);
await ev(`keepCellVisible(${b})`); await frame();
check('selection survives scrolling away and back', await ev(`cellEls.get(${b})?.classList.contains('selected') && cellEls.get(${b})?.classList.contains('active')`));
check('DOM stays small', await ev(`cellEls.size<400 && document.getElementsByTagName('*').length<4000`), await ev(`cellEls.size+' cells, '+document.getElementsByTagName('*').length+' nodes'`));

await ev(`cellEls.get(${b + 1}).dispatchEvent(new MouseEvent('click',{bubbles:true}))`);
check('click selects a cell', await ev(`selectedIndexes.size===1 && activeIndex===${b + 1}`));
await ev(`cellEls.get(${b + 4}).dispatchEvent(new MouseEvent('click',{bubbles:true,shiftKey:true}))`);
check('shift-click selects a range', await ev(`selectedIndexes.size===4`));

await ev(`gallery.scrollTop=(gallery.scrollHeight-gallery.clientHeight)*0.4`); await frame(); await sleep(150);
const first = await ev(`gridLayout.rows[rowAtOffset(gallery.scrollTop-gridTopInGallery())].start`);
await ev(`setColumns(9)`); await frame(); await sleep(150);
const after = await json(`(()=>{const r=gridLayout.rows[rowAtOffset(gallery.scrollTop-gridTopInGallery())];return JSON.stringify({start:r.start,cols})})()`);
check('changing columns keeps the scroll position', first >= after.start - after.cols && first <= after.start + after.cols * 2, `before ${first}, after ${JSON.stringify(after)}`);
const g2 = await json(geometry);
check('layout correct after column change', g2.worst < 1.5 && Math.abs(g2.gridH - g2.total) < 2, JSON.stringify(g2));

await ev(`actionById('toggle-sidebar').run()`); await sleep(500); await frame();
const w = await json(`JSON.stringify({layoutW:gridLayout.width,realW:grid.clientWidth})`);
const g3 = await json(geometry);
check('width change triggers a relayout', Math.abs(w.layoutW - w.realW) < 1 && g3.worst < 1.5, JSON.stringify({ ...w, ...g3 }));

await ev(`actionById('toggle-groups').run()`); await frame(); await sleep(150);
const g4 = await json(geometry);
check('layout correct without separators', g4.seps === 0 && g4.worst < 1.5 && Math.abs(g4.gridH - g4.total) < 2, JSON.stringify(g4));
await ev(`actionById('toggle-groups').run()`); await frame();

await ev(`selectOnly(${a}); activeIndex=${a}; anchorIndex=${a}; keepCellVisible(${a}); updateSelectionStyles(); openFullPage(${a})`); await frame();
await ev(`fullPageNavigate(1); fullPageNavigate(1); closeFullPage()`); await frame(); await sleep(150);
check('closing the viewer lands on the photo shown', await ev(`activeIndex===${a + 2} && !!cellEls.get(${a + 2}) && cellEls.get(${a + 2}).classList.contains('selected')`));
await sleep(1500);
const th = await json(`JSON.stringify({n:cellEls.size,loaded:[...cellEls.values()].filter(c=>c.querySelector('img').naturalWidth>0).length})`);
check('visible thumbnails load', th.loaded >= Math.min(th.n, 20), JSON.stringify(th));
await ev(`selectOnly(${a + 2}); activeIndex=${a + 2}; updateSelectionStyles(); setRatingForSelection('4')`); await sleep(500);
check('rating updates the rendered cell', await ev(`cellEls.get(${a + 2}).querySelector('.cell-info-chip.rating').textContent.includes('⭐')`));
await t.finish();
