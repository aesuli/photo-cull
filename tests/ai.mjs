// AI UI: hidden in the lite edition (or without AI packages); search results view when available.
import { launch } from './lib.mjs';
const t = await launch();
const { ev, json, waitFor, check, sleep } = t;

await waitFor(`typeof imageList!=='undefined' && imageList.length>=3 && grid.dataset.loading==='false'`);
await waitFor(`aiInfo!==undefined`, 3000);
const status = await json(`fetch('/api/ai_status').then(r=>r.text())`);
const visible = await ev(`!document.getElementById('ai-search-form').classList.contains('hidden')`);
check('UI visibility matches the edition', visible === Boolean(status.available), JSON.stringify({ edition: status.edition, available: status.available }));

if (status.available) {
  await ev(`document.getElementById('ai-btn').click()`);
  check('AI dialog opens with the status summary', await waitFor(`!document.getElementById('ai-modal').classList.contains('hidden') && document.getElementById('ai-summary').textContent.includes('Device:')`));
  check('models listed', await ev(`document.getElementById('ai-model').options.length>=2`));
  await ev(`document.getElementById('ai-close').click()`);
  check('AI dialog closes', await ev(`document.getElementById('ai-modal').classList.contains('hidden')`));

  // Search results keep the server's order (relevance), ignore sorting and groups, and can be left.
  await ev(`sortMode='name-asc'; secondarySortMode='name-asc'; applyCurrentSort();`);
  const names = await json(`JSON.stringify(imageList.map(i=>i.name))`);
  const reversed = [...names].reverse();
  await ev(`showSearchResults('“test”', ${JSON.stringify(reversed)}.map(n=>allImages.find(i=>i.name===n)))`);
  check('search view keeps relevance order', JSON.stringify(await json(`JSON.stringify(imageList.map(i=>i.name))`)) === JSON.stringify(reversed));
  check('search badge shown', await ev(`!document.getElementById('search-badge').classList.contains('hidden')`));
  await ev(`refreshView()`);
  check('refresh does not re-sort search results', JSON.stringify(await json(`JSON.stringify(imageList.map(i=>i.name))`)) === JSON.stringify(reversed));
  check('no group separators in search view', await ev(`gridLayout.rows.every(r=>r.label===null)`));
  await ev(`document.getElementById('search-badge').click()`);
  check('leaving search reloads the folder', await waitFor(`!searchQuery && imageList.length>=3 && grid.dataset.loading==='false' && document.getElementById('search-badge').classList.contains('hidden')`));

  // Tag suggestion review: accept / reject drop the selected photos from the view and call the API.
  await ev(`window.__calls=[]; const realFetch=window.fetch; window.fetch=(u,o)=>{ if(String(u).includes('tag_apply')||String(u).includes('ai_reject')){ window.__calls.push(String(u)+' '+(o&&o.body)); return Promise.resolve(new Response('{}',{status:200})); } return realFetch(u,o); }; 0`);
  await ev(`showSearchResults('Suggested for “x”', allImages.slice(), 'x')`);
  check('suggestion actions visible', await ev(`!document.getElementById('suggest-actions').classList.contains('hidden')`));
  const total = await ev(`imageList.length`);
  await ev(`selectOnly(0); activeIndex=0; document.getElementById('suggest-accept').click()`);
  check('accept removes the photo and tags it', await waitFor(`imageList.length===${total - 1}`) && (await ev(`window.__calls[0]`)).includes('"mode":"add"'));
  await ev(`selectOnly(0); activeIndex=0; document.getElementById('suggest-reject').click()`);
  check('reject removes the photo and calls the API', await waitFor(`imageList.length===${total - 2}`) && (await ev(`window.__calls[1]`)).includes('ai_reject'));
  await ev(`document.getElementById('search-badge').click()`);
  check('suggestion actions hidden after leaving', await waitFor(`document.getElementById('suggest-actions').classList.contains('hidden') && !suggestTag`));
}
await t.finish();
