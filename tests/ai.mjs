// AI UI: hidden in the lite edition (or without AI packages); search results view when available.
import { launch } from './lib.mjs';
const t = await launch();
const { ev, json, waitFor, check, sleep } = t;

await waitFor(`typeof imageList!=='undefined' && imageList.length>=3 && grid.dataset.loading==='false'`);
await waitFor(`aiInfo!==undefined`, 3000);
const status = await json(`fetch('/api/ai_status').then(r=>r.text())`);
const visible = await ev(`!document.getElementById('ai-search-form').classList.contains('hidden')`);
check('UI visibility matches the edition', visible === Boolean(status.available), JSON.stringify({ edition: status.edition, available: status.available }));

check('licenses of models shown in help only in the AI edition', await ev(`(()=>{const c=document.getElementById('help-credits'); const shown=!c.classList.contains('hidden'); return shown===${Boolean(status.available)} && (!shown || (c.textContent.includes('CC BY-NC 4.0') && c.textContent.includes('MIT') && c.textContent.includes('Apache-2.0')));})()`));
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

  // Keyboard shortcut for Similar (registered only when the AI engine is usable).
  check('Similar shortcut is registered', await ev(`getAllActions().some(a=>a.id==='similar')`));
  await ev(`window.__sim=[]; aiRunSearch=(u,l)=>window.__sim.push(u+'|'+l); selectOnly(0); activeIndex=0; document.dispatchEvent(new KeyboardEvent('keydown',{key:'M',code:'KeyM',shiftKey:true,bubbles:true}))`);
  check('Shift+M runs a similar-photo search', await waitFor(`window.__sim.length===1`) && (await ev(`window.__sim[0]`)).includes('ai_similar?path='));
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
  // Suggest lives in the Tags dialog: one button per tag, between the shortcut and Delete.
  check('no Suggest button in the main bar', await ev(`!document.getElementById('ai-suggest-btn')`));
  await ev(`tagDefs=[{name:'zz',color:'#ff0000'}]; openTagsDialog()`);
  check('tag row has Suggest between shortcut and Delete', await ev(`(()=>{const k=[...document.querySelector('#tags-modal .tag-row').children].map(e=>e.textContent.trim()); const i=k.indexOf('Suggest'); return i>0 && k[i+1]==='Delete';})()`));
  await ev(`window.__sg=[]; aiRunSearch=(u,l,t)=>window.__sg.push(u+'|'+t); [...document.querySelectorAll('#tags-modal .tag-row button')].find(b=>b.textContent==='Suggest').click()`);
  check('Suggest reviews that tag and closes the dialog', (await ev(`window.__sg[0]`)).includes('tag=zz') && await ev(`document.getElementById('tags-modal').classList.contains('hidden')`));
}

if (status.faces) {
  await waitFor(`!searchQuery && imageList.length>=3 && grid.dataset.loading==='false'`);
  check('People button visible', await ev(`!document.getElementById('people-btn').classList.contains('hidden')`));
  // Person filter and chips (people come with the image items).
  const first = await ev(`allImages[0].name`);
  await ev(`peopleList=[{id:1,name:'Ann'}]; refreshPersonFilterOptions(); allImages[0].people=['Ann']; personFilter='Ann'; refreshView();`);
  check('person filter keeps only that person', await ev(`imageList.length===1 && imageList[0].name===${JSON.stringify(first)}`));
  check('person chip rendered', await waitFor(`document.querySelectorAll('.cell .person-chip').length===1 && document.querySelector('.person-chip').textContent.includes('Ann')`));
  await ev(`personFilter=''; allImages[0].people=[]; peopleList=[]; refreshPersonFilterOptions(); refreshView();`);
  check('person filter hidden without profiles', await ev(`document.getElementById('person-filter').classList.contains('hidden')`));

  // People dialog against stubbed endpoints: groups can be named, profiles reviewed.
  await ev(`window.__faceCalls=[]; window.__realFetch=window.fetch;
    const json=(o)=>Promise.resolve(new Response(JSON.stringify(o),{status:200,headers:{'Content-Type':'application/json'}}));
    window.fetch=(u,o)=>{ u=String(u);
      if(u.includes('/api/faces_status')) return json({state:'idle',message:'',progress:{done:0,total:0},modelsReady:true,faces:9,photos:5,people:1,groups:1,toCheck:1});
      if(u.includes('/api/faces_people')) return json([{id:1,name:'Ann',faces:3,photos:3,toCheck:1,sample:11}]);
      if(u.includes('/api/faces_groups')) return json([{cluster:7,size:4,faces:[21,22,23]}]);
      if(u.includes('/api/faces_of')) return json([{id:11,path:'a.jpg',confirmed:true},{id:12,path:'b.jpg',confirmed:false},{id:13,path:'c.jpg',confirmed:false},{id:14,path:'d.jpg',confirmed:false}]);
      if(u.includes('/api/faces_edit')){ window.__faceCalls.push(o.body); return json({ok:true}); }
      if(u.includes('/api/face_crop')) return Promise.resolve(new Response('',{status:404}));
      return window.__realFetch(u,o); }; 0`);
  // Name the person in the selected photos from the grid.
  check('Identify faces button visible', await ev(`!document.getElementById('assign-person-btn').classList.contains('hidden')`));
  await ev(`window.__assign=[]; const rf=window.fetch; window.fetch=(u,o)=>{ if(String(u).includes('faces_edit')){ window.__assign.push(o.body); return Promise.resolve(new Response(JSON.stringify({ok:true,name:'Zed',paths:[allImages[0].path],noFaces:0,already:0}),{status:200,headers:{'Content-Type':'application/json'}})); } if(String(u).includes('faces_people')) return Promise.resolve(new Response(JSON.stringify([{id:5,name:'Zed',faces:1,photos:1,toCheck:0,sample:1}]),{status:200,headers:{'Content-Type':'application/json'}})); return rf(u,o); }; 0`);
  await ev(`selectOnly(0); activeIndex=0; document.getElementById('assign-person-btn').click(); document.getElementById('assign-name').value='Zed'; document.getElementById('assign-form').dispatchEvent(new Event('submit',{cancelable:true}))`);
  check('assigning selected photos sends their paths and the name', await waitFor(`window.__assign.length===1`) && (await ev(`window.__assign[0]`)).includes('assign_photos') && (await ev(`window.__assign[0]`)).includes('"name":"Zed"'));
  check('person chip appears on the photo and dialog closes', await waitFor(`document.getElementById('assign-modal').classList.contains('hidden') && allImages[0].people.includes('Zed')`));
  await ev(`window.fetch=rf; allImages[0].people=[]; peopleList=[]; refreshPersonFilterOptions(); 0`);
  await ev(`document.getElementById('people-btn').click()`);
  check('people dialog lists profiles and groups', await waitFor(`document.querySelectorAll('.person-row').length===1 && document.querySelectorAll('.group-row').length===1 && document.getElementById('people-summary').textContent.includes('9 faces')`));
  check('profile shows its to-verify badge', await ev(`document.querySelector('.person-row .verify').textContent.includes('1')`));
  await ev(`window.__savedPeople=peopleList; peopleList=[{id:91,name:'amy',faces:2,photos:2,toCheck:0},{id:92,name:'Zoe',faces:9,photos:5,toCheck:0},{id:93,name:'Bea',faces:3,photos:2,toCheck:0}]; renderProfiles(); 0`);
  const profileNames = `[...document.querySelectorAll('#people-list .person-row .name')].map((e)=>e.textContent).join(',')`;
  const filterNames = `[...document.getElementById('person-filter').options].slice(1).map((o)=>o.value).join(',')`;
  await ev(`refreshPersonFilterOptions(); 0`);
  check('profiles are sorted by popularity by default', await ev(`document.getElementById('people-sort').value==='popular'`) && await ev(profileNames) === 'Zoe,Bea,amy');
  check('person filter follows the popularity order', await ev(filterNames) === 'Zoe,Bea,amy');
  await ev(`{ const s=document.getElementById('people-sort'); s.value='name'; s.dispatchEvent(new Event('change')); } 0`);
  check('profiles can be sorted by name', await ev(profileNames) === 'amy,Bea,Zoe' && await ev(`prefGet('peopleSort')==='name'`));
  check('person filter follows the name order', await ev(filterNames) === 'amy,Bea,Zoe');
  await ev(`{ const s=document.getElementById('people-sort'); s.value='popular'; s.dispatchEvent(new Event('change')); } peopleList=window.__savedPeople; renderProfiles(); refreshPersonFilterOptions(); 0`);
  await ev(`const r=document.querySelector('.group-row'); r.querySelector('input').value='Bob'; r.querySelector('button').click()`);
  check('assigning a group sends cluster and name', await waitFor(`window.__faceCalls.length===1`) && (await ev(`window.__faceCalls[0]`)).includes('"cluster":7') && (await ev(`window.__faceCalls[0]`)).includes('"name":"Bob"'));
  await ev(`document.querySelector('.person-row').click()`);
  check('profile view shows faces, unconfirmed marked', await waitFor(`document.querySelectorAll('#person-faces .face').length===4 && document.querySelectorAll('#person-faces .face.auto').length===3`));
  await ev(`const f=document.querySelectorAll('#person-faces .face'); f[1].click(); f[3].dispatchEvent(new MouseEvent('click',{bubbles:true,shiftKey:true}))`);
  check('shift+click selects a range of faces', await ev(`document.querySelectorAll('#person-faces .face.selected').length===3`));
  await ev(`document.getElementById('person-reject').click()`);
  check('"not this person" asks who it is instead', await ev(`!document.getElementById('reassign-modal').classList.contains('hidden')`));
  await ev(`document.getElementById('reassign-name').value='Carol'; document.getElementById('reassign-form').dispatchEvent(new Event('submit',{cancelable:true}))`);
  check('naming the right person unassigns, then assigns the same faces', await waitFor(`window.__faceCalls.length===3`) && (await ev(`window.__faceCalls[1]`)).includes('"unassign"') && (await ev(`window.__faceCalls[1]`)).includes('[12,13,14]') && (await ev(`window.__faceCalls[2]`)).includes('"faceIds":[12,13,14]') && (await ev(`window.__faceCalls[2]`)).includes('"name":"Carol"'));
  check('reassign dialog closes', await waitFor(`document.getElementById('reassign-modal').classList.contains('hidden')`));
  await ev(`{ const g=document.querySelectorAll('#person-faces .face'); if(g[0]) g[0].click(); } document.getElementById('person-reject').click(); document.getElementById('reassign-skip').click()`);
  check('Skip only unassigns', await waitFor(`window.__faceCalls.length===4`) && (await ev(`window.__faceCalls[3]`)).includes('"unassign"'));
  check('an undo toast appears after Skip', await waitFor(`!document.getElementById('undo-toast').classList.contains('hidden')`));
  await ev(`document.getElementById('undo-btn').click()`);
  check('Undo restores the faces to the person', await waitFor(`window.__faceCalls.length===5`) && (await ev(`window.__faceCalls[4]`)).includes('"restore"') && (await ev(`window.__faceCalls[4]`)).includes('"confirmedIds"'));
  check('the toast hides after Undo', await waitFor(`document.getElementById('undo-toast').classList.contains('hidden')`));
  await ev(`document.getElementById('people-close').click(); window.fetch=window.__realFetch; 0`);
  check('people dialog closes', await ev(`document.getElementById('people-modal').classList.contains('hidden')`));
}
await t.finish();
