// Installable app: manifest, icons, install button, page shown when the server is not running.
import { launch } from './lib.mjs';
const t = await launch();
const { ev, send, waitFor, check } = t;
const READY = `typeof imageList!=='undefined' && imageList.length>=3 && grid.dataset.loading==='false'`;
const hidden = () => ev(`document.getElementById('install-btn').classList.contains('hidden')`);

await waitFor(READY);
await ev(`navigator.serviceWorker.ready.then(()=>0)`);
const manifest = (await send('Page.getAppManifest')).result;
check('manifest is valid', manifest.url.endsWith('/manifest.webmanifest') && manifest.errors.length === 0, JSON.stringify(manifest.errors));
const problems = (await send('Page.getInstallabilityErrors')).result.installabilityErrors.filter((e) => e.errorId !== 'in-incognito');
check('browser considers the page installable', problems.length === 0, JSON.stringify(problems));
check('icons have the declared sizes', await ev(`fetch('/manifest.webmanifest').then(r=>r.json()).then(m=>Promise.all(m.icons.map(async i=>{const b=await createImageBitmap(await (await fetch(i.src)).blob());return b.width+'x'+b.height===i.sizes}))).then(l=>l.length===3&&l.every(Boolean))`));

// Install button: the browser's own prompt when it offers one, else instructions.
check('install button is available', !await hidden());
await ev(`installPrompt=null; window.__said=''; window.alert=(m)=>{window.__said=m}; document.getElementById('install-btn').click()`);
check('without a prompt it explains what to do', await waitFor(`window.__said.length>20`));
await ev(`window.__prompted=0; { const e=new Event('beforeinstallprompt',{cancelable:true}); e.prompt=async()=>{window.__prompted++}; window.dispatchEvent(e); } document.getElementById('install-btn').click()`);
check('with a prompt it opens it', await waitFor(`window.__prompted===1`));
await ev(`window.dispatchEvent(new Event('appinstalled')); 0`);
check('button goes away once installed', await hidden());

// Title bar colour follows the theme.
const barColor = () => ev(`document.querySelector('meta[name="theme-color"]').content`);
await ev(`applyTheme('light')`); const light = await barColor();
await ev(`applyTheme('dark')`); const dark = await barColor();
check('title bar colour follows the theme', light === '#ffffff' && dark === '#111', `${light} ${dark}`);

// Last: this stops the server.
process.kill(Number(process.env.TEST_SERVER_PID));
await waitFor(`fetch('/').then(()=>false,()=>true)`);
await send('Page.reload');
check('server stopped: the app explains it', await waitFor(`!!document.getElementById('not-running')`));
await t.finish();
