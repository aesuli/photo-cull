// Profiles: separate ratings and settings, switching, the average option, choosing at startup.
import { launch } from './lib.mjs';
const t = await launch();
const { ev, json, key, waitFor, check, sleep } = t;

const READY = `typeof imageList!=='undefined' && imageList.length>=3 && grid.dataset.loading==='false'`;
const hidden = (id) => ev(`document.getElementById('${id}').classList.contains('hidden')`);
const chip = (kind) => ev(`cellEls.get(0).querySelector('.cell-info-chip.${kind}').textContent`);
const chipShown = () => ev(`getComputedStyle(cellEls.get(0).querySelector('.cell-info-chip.average')).display!=='none'`);
// Reloads are detected with a marker that does not survive them.
const afterReload = async (expression, action) => {
  await ev(`window.__old=true; 0`);
  await action();
  return waitFor(`!window.__old && ${expression}`);
};
const status = (headers, url = '/api/images', extra = {}) => ev(`fetch('${url}',{...${JSON.stringify(extra)},headers:${JSON.stringify(headers)}}).then(r=>r.status)`);

await waitFor(READY);
check('one profile: no profile button nor average', await hidden('profile-current') && await hidden('average-toggle'));
check('one profile: average has no shortcut', await ev(`!getAllActions().some(a=>a.id==='toggle-average')`));
check('one profile: requests need no profile header', await status({}) === 200);
await ev(`selectOnly(0); activeIndex=0; anchorIndex=0; 0`);
await key('5');
check('first profile rates 5', await waitFor(`imageList[0].rating==='5'`));
await ev(`prefSet('theme','dark'); flushPrefs(); 0`);   // as saved by older versions

// Theme: one per profile and per browser.
const theme = () => ev(`themeSetting+' '+document.body.dataset.theme`);
const reload = () => afterReload(READY, () => ev(`location.reload()`));
await sleep(300);
check('theme of an older version is the starting point', await reload() && await theme() === 'dark dark');
await ev(`cycleTheme(); cycleTheme(); 0`);
await sleep(400);
check('theme change stays in this browser', await reload() && await theme() === 'light light' && await ev(`prefGet('theme')==='dark'`));

// Add a second profile from the dialog.
await ev(`document.getElementById('profiles-btn').click()`);
check('dialog opens', !await hidden('profiles-modal'));
await ev(`document.getElementById('profile-add-name').value='Bob'; document.getElementById('profile-add-form').requestSubmit(); 0`);
check('profile added, button appears', await waitFor(`profiles.length===2 && !document.getElementById('profile-current').classList.contains('hidden')`));
await ev(`document.getElementById('profile-add-name').value='bob'; document.getElementById('profile-add-form').requestSubmit(); 0`);
check('duplicate name refused with a message', await waitFor(`document.getElementById('profiles-error').textContent.includes('already exists')`));
check('current profile cannot be deleted', await ev(`[...document.querySelectorAll('#profiles-list .tag-row')][0].lastChild.disabled`));
const [ann, bob] = await json(`JSON.stringify(profiles.map(p=>p.id))`);
check('several profiles: header required', await status({}) === 400);
check('unknown profile refused', await status({ 'X-Photo-Cull-Profile': '12' }) === 401);
check('rating without a profile refused', await status({ 'Content-Type': 'application/json' }, '/api/rate', { method: 'POST', body: '{"paths":["a.jpg"],"rating":"1"}' }) === 400);

// Switch to it.
check('switching reloads as Bob', await afterReload(`${READY} && currentProfile.name==='Bob'`, () => ev(`[...document.querySelectorAll('.profile-use')][1].click()`)));
check('Bob does not get the other rating as his own', await ev(`imageList[0].rating===''`));
check('Bob has his own settings', await ev(`prefGet('theme')!=='dark'`));
check('Bob has his own theme', (await theme()).startsWith('system '));
await ev(`cycleTheme(); cycleTheme(); 0`);
check('Bob picks dark', await theme() === 'dark dark');

// Average.
check('average is off by default', !await chipShown());
await key('E', { shiftKey: true });
check('Shift+E shows the average and the ratings overlay', await waitFor(`averageVisible && ratingsOverlayVisible`) && await chipShown());
check('average counts the others', await chip('average') === 'Ø 5.0 (1)');
await ev(`selectOnly(0); activeIndex=0; anchorIndex=0; 0`);
await key('2');
check('own rating updates the average at once', await waitFor(`cellEls.get(0).querySelector('.average').textContent==='Ø 3.5 (2)'`));
check('stars still show the own rating', await chip('rating') === '⭐⭐');
await ev(`openFullPage(0)`);
await key('4');
check('viewer shows own rating and average', await waitFor(`fullPageRating.textContent==='⭐⭐⭐⭐' && fullPageAverage.textContent==='Ø 4.5 (2)' && getComputedStyle(fullPageAverage).display!=='none'`));
await ev(`closeFullPage()`);
check('unrated by everybody: no average', await ev(`cellEls.get(1).querySelector('.average').textContent===''`));
await ev(`flushPrefs()`); await sleep(300);

// The page keeps its profile even if another tab switches.
await ev(`localStorage.setItem(PROFILE_STORAGE_KEY, '${ann}'); 0`);
await key('3');
check('open page still rates as Bob', await waitFor(`imageList[0].rating==='3'`) && await ev(`fetch('/api/images',{headers:{'X-Photo-Cull-Profile':'${ann}'}}).then(r=>r.json()).then(l=>{const i=l.find(x=>x.name==='a.jpg'); return i.rating==='5' && i.others[0]===3 && i.others[1]===1;})`));
check('reload as the first profile', await afterReload(`${READY} && currentProfile.id===${ann}`, () => ev(`location.reload()`)));
check('its rating and settings are intact', await ev(`imageList[0].rating==='5' && prefGet('theme')==='dark' && !averageVisible`));
check('its theme is not the one Bob picked', await theme() === 'light light');

// Unknown browser: a choice is needed.
check('new browser is asked who is rating', await afterReload(`!document.getElementById('profiles-modal').classList.contains('hidden')`, () => ev(`localStorage.clear(); location.reload()`)));
await key('Escape');
check('the choice cannot be skipped', !await hidden('profiles-modal') && await ev(`imageList.length===0`));
check('choosing opens the library', await afterReload(`${READY} && currentProfile.id===${bob}`, () => ev(`[...document.querySelectorAll('.profile-use')][1].click()`)));
check('new browser does not get the theme of the other one', (await theme()).startsWith('system '));

// Bob is deleted elsewhere: back to the only profile left.
check('deleted profile falls back', await afterReload(`${READY} && currentProfile.id===${ann}`, () => ev(`fetch('/api/profile_delete',{method:'POST',headers:{'Content-Type':'application/json'},body:'{"id":${bob}}'}).then(()=>setRatingForIndex(0,'1'))`)));
check('and does not rate as somebody else', await ev(`imageList[0].rating==='5' && !imageList[0].others`));
await t.finish();
