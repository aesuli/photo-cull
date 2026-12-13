// Tags, rebindable shortcuts, sticky view, filters and server-side settings.
import { launch } from './lib.mjs';
const t = await launch();
const { ev, json, key, waitFor, check, sleep } = t;

await waitFor(`typeof imageList!=='undefined' && imageList.length>=3 && grid.dataset.loading==='false'`);
const state = () => json(`JSON.stringify({names:imageList.map(i=>i.name),ratings:imageList.map(i=>i.rating),tags:imageList.map(i=>(i.tags||[]).join('+')),stale:!document.getElementById('stale-badge').classList.contains('hidden'),n:imageList.length})`);
check('folder loaded', (await state()).n >= 3);

// Create a tag through the API and bind a key to it.
await ev(`fetch('/api/tag_save',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({name:'best',color:'#ff8800'})}).then(r=>r.status)`);
await ev(`loadTags()`);
check('tag action exists and is indexed', await ev(`!!actionById('tag:best') && keyIndex.size>0`));
await ev(`window.confirm=()=>true; assignBinding('tag:best','b'); 0`);
await ev(`sortMode='name-asc'; secondarySortMode='name-asc'; applyCurrentSort(); renderGrid(); selectOnly(0); activeIndex=0; anchorIndex=0; updateSelectionStyles();`);
await key('b'); await sleep(400);
check('tag key applies the tag', (await state()).tags[0] === 'best');
await key('b', { repeat: true }); await sleep(300);
check('auto-repeat is ignored', (await state()).tags[0] === 'best');
await key('b'); await sleep(400);
check('tag key toggles it off', (await state()).tags[0] === '');

// Sticky view: rating an image does not move it until the view is refreshed.
await ev(`sortMode='rating-desc'; secondarySortMode='name-asc'; applyCurrentSort(); renderGrid(); updateSortButton(); selectOnly(2); activeIndex=2; anchorIndex=2; updateSelectionStyles();`);
const before = await state();
const target = before.names[2];
await key('5'); await sleep(500);
const sticky = await state();
check('rating keeps the image where it is', sticky.names[2] === target && sticky.ratings[2] === '5');
check('stale badge shown after the edit', sticky.stale);
await key('V', { shiftKey: true }); await sleep(300);
const refreshed = await state();
check('refresh re-sorts and clears the badge', refreshed.names[0] === target && !refreshed.stale);

// Rating filter.
await ev(`{const f=document.getElementById('rating-filter'); f.value='gte:4'; f.dispatchEvent(new Event('change'));}`); await sleep(200);
check('rating filter 4+ shows the rated image', (await state()).n === 1);
await ev(`selectOnly(0); activeIndex=0; setRatingForSelection('')`); await sleep(500);
check('unrating under a filter keeps it visible', (await state()).n === 1);
await key('V', { shiftKey: true }); await sleep(200);
check('refresh then hides it', (await state()).n === 0);
await ev(`{const f=document.getElementById('rating-filter'); f.value=''; f.dispatchEvent(new Event('change'));}`);

// Shortcut conflicts.
await ev(`window.confirm=()=>false; assignBinding('rate-clear','1'); 0`);
check('declined conflict leaves bindings alone', await ev(`bindingFor(actionById('rate-clear'))==='0' && bindingFor(actionById('rate-1'))==='1'`));
await ev(`window.confirm=()=>true; assignBinding('rate-clear','1'); 0`);
check('accepted conflict reassigns the key', await ev(`bindingFor(actionById('rate-clear'))==='1' && !bindingFor(actionById('rate-1'))`));
check('actions declare their context', await ev(`contextOf(actionById('toggle-counter'))==='viewer' && contextOf(actionById('select-all'))==='grid'`));

// Default shortcuts: no clashes within a context, none reserved by the browser, and letters need Shift.
check('default shortcuts do not clash', await ev(`(() => { const seen = new Map(); for (const a of ACTIONS) { if (!a.defaultKey) continue; for (const o of (seen.get(a.defaultKey) || [])) if (contextsOverlap(a, o)) return false; seen.set(a.defaultKey, [...(seen.get(a.defaultKey) || []), a]); } return true; })()`));
check('defaults avoid browser-reserved combos', await ev(`ACTIONS.every((a) => !BROWSER_RESERVED.has(a.defaultKey) && !RESERVED_KEYS.has(a.defaultKey))`));
check('no plain-letter defaults (kept free for tags)', await ev(`ACTIONS.every((a) => !/^[a-z]$/.test(a.defaultKey))`));
check('Shift+T opens tag management, Shift+L is theme', await ev(`bindingFor(actionById('tags-dialog'))==='Shift+t' && bindingFor(actionById('toggle-theme'))==='Shift+l' && bindingFor(actionById('sort-secondary'))==='Alt+Shift+s'`));
await key('T', { shiftKey: true }); await sleep(200);
check('Shift+T key opens the tags dialog', await ev(`!document.getElementById('tags-modal').classList.contains('hidden')`));
await key('Escape'); await sleep(200);

// Top-bar tooltips show the current shortcut and follow rebinding.
check('tooltip shows default shortcut', await ev(`document.getElementById('rating-toggle').title.endsWith('(Shift+R)')`));
await ev(`window.confirm=()=>true; assignBinding('toggle-ratings','Ctrl+q'); 0`);
check('tooltip follows a rebind', await ev(`document.getElementById('rating-toggle').title.endsWith('(Ctrl+Q)')`));
await ev(`assignBinding('toggle-ratings',''); 0`);
check('tooltip drops an unassigned shortcut', await ev(`!document.getElementById('rating-toggle').title.includes('(')`));

// Bindings are stored on the server.
await ev(`userBindings={}; assignBinding('tag:best','Ctrl+w'); flushPrefs(); 0`); await sleep(800);
const settings = await ev(`fetch('/api/settings').then(r=>r.text())`);
check('bindings saved server-side', settings.includes('Ctrl+w'));
await t.finish();
