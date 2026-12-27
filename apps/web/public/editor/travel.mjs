import { GameUiState } from '../ui/state.js';
import { C } from '../shared.js';
// Regional transport uses a native map warp in the same running game.
// Party, items, money and the authored map stay in that session.
// A route can need a key item (route.item, a game item id): without it the Board button plays the map's refusal scene
// (route.refuse) instead of the ride. The game page's gate (shell.travelGate) can also take the boarding for the story
// (the train that the team takes together, sections.md#train-to-asturias); the story then starts the ride (ride()).
// The panel's words: text(key, params). The map editor keeps these English words; the game page passes its catalog
// (ui.travel_<key>, sandbox/game-map.mjs).
const ENGLISH = {
  mode_train: () => 'Train', mode_ferry: () => 'Ferry',
  board_train: (p) => `Board train to ${p.destination}`, board_ferry: (p) => `Board ferry to ${p.destination}`,
  board: (p) => `Board ${String(p.mode).toLowerCase()} to ${p.destination}`,
  return: () => 'Return to Valencia', walk: () => 'Walk to the station or ferry terminal to board.',
  failed: () => 'The journey did not finish. Please try again.', back: () => 'Welcome back to Valencia.',
  arrived: (p) => `Welcome to ${p.destination}. Return from this station or ferry terminal.`, ticket: () => 'You need a ticket for this journey.',
  riding: (p) => `On the way to ${p.destination}`,
};
const english = (key, params = {}) => ENGLISH[key]?.(params) ?? key;
/** The native travel word (EditorConfig.travel) of a ride: the train 1 (back 2), the ferry 3 (back 4); 0 for no ride. */
export function travelCode(mode, { returning = false, reduced = false } = {}) {
  const base = { train: 1, ferry: 3 }[mode];
  return reduced || !base ? 0 : base + (returning ? 1 : 0);
}
const FREE_MS = 300; // the panel shows again after the field is free this long (no flash between two message boxes)
export function createTravel(editor, { className = 'hgme-travel', buttonClass = 'hgme-btn primary', text = english } = {}) {
  const panel=document.createElement('div');panel.className=className;panel.hidden=true;
  const label=document.createElement('span'),button=document.createElement('button');
  button.className=buttonClass;panel.append(label,button);editor.viewEl.append(panel);
  const state=new GameUiState(()=>editor.shell.session,C);
  let trip=null,offered=null,busy=false,last='',riding='',freeSince=0;
  let generation=0;
  let unlock=()=>{};
  for(const key of ['keydown','keyup'])panel.addEventListener(key,event=>{if(event.code==='Enter'||event.code==='Space')event.stopPropagation();});
  const near=(p,q)=>!!p&&!!q&&Math.max(Math.abs(p.x-q.x),Math.abs(p.z-q.z))<=5;
  // a route's mode by its key (train, ferry); another route keeps its own mode word
  const modeName=r=>['train','ferry'].includes(r.key)?text(`mode_${r.key}`):r.mode;
  const boardText=r=>['train','ferry'].includes(r.key)?text(`board_${r.key}`,{destination:r.destination}):text('board',{mode:r.mode,destination:r.destination});
  const update=()=>{
    const e=editor,away=e.live?.away();
    if(!away&&!busy)trip=null;
    const player=e.live?.player(),here=state.read() || state.last;
    offered=away?trip:(here?.mapId===538?(e.doc?.transport || []).find(r=>player&&near(player,r.from)):null);
    // a native script or talk runs (a person, a sign, a story scene): the panel would cover the message box. It shows
    // again a moment after the field is free.
    const free=!!e.live?.canTravel()&&!e.scenePending?.();
    if(!free)freeSince=0;else if(!freeSince)freeSince=performance.now();
    // the page can hide it (a battle scene over the game, or a story step where the stop does not take a ride: app.js travelHidden)
    const visible=e.mode==='play'&&!!offered&&!e.applying&&!!freeSince&&performance.now()-freeSince>=FREE_MS&&!e.shell?.travelHidden?.();
    if(panel.hidden===visible)panel.hidden=!visible; // every frame: write only a change (a same-value write still invalidates style)
    if(!visible)return;
    const returning=!!away,mode=modeName(offered),title=returning?`${offered.destination} · ${mode}`:`${mode} · ${offered.destination}`;
    const words=returning?text('return'):boardText(offered);
    const viewKey=title+'|'+words;
    if(viewKey!==last){label.textContent=title;button.textContent=words;last=viewKey;}
    button.disabled=busy||!e.live.canTravel()||(returning&&here?.mapId!==offered.to.map)||!near(player,returning?offered.to:offered.from);
    button.title=button.disabled?text('walk'):'';
  };
  /**
   * The ride: the original train (or ferry) travel to target { map, x, z, dir } (or back to the route's stop). Resolves
   * true when the player arrived. The Board button and the story (shell.intro.ride) use it.
   */
  async function ride(route,target,returning=false){
    const e=editor;
    if(busy||e.applying||!route||!e.live.canTravel())return false;
    if(!Number.isInteger(target?.map)||(!e.data.maps[target.map]&&!(route.local&&target.map===538))||!Number.isInteger(target.x)||!Number.isInteger(target.z))return false;
    busy=true;button.disabled=true;
    // the page's title while the ride plays (the original ride uses the top screen only: the page shows it alone)
    // back to a city section (sandbox/valencia-city.json): the city's name ("Valencia · Ciutat Vella" -> "Valencia")
    riding=text('riding',{destination:returning?(e.current?.def?.city?e.current.def.title.split(' · ')[0]:e.doc?.name||'Valencia'):route.destination});
    const current=++generation,session=e.shell.session,doc=e.doc;
    const controls=[editor.el,document.getElementById('app-header'),document.getElementById('sandbox-panel')].filter(Boolean).flatMap(el=>[...el.querySelectorAll('button,input,select')]).map(el=>[el,el.disabled]);
    for(const [el] of controls)el.disabled=true;
    let released=false,arrivedOk=false;
    const release=()=>{if(released)return;released=true;for(const [el,disabled]of controls)el.disabled=disabled;};
    unlock=release;
    e.shell.blockTravelInput(true);
    if(!returning&&!route.local)trip=route;
    try {
      const reduced=globalThis.matchMedia?.('(prefers-reduced-motion: reduce)').matches;
      const travel=route.local?0:travelCode(route.key==='ferry'?'ferry':'train',{returning,reduced});
      await e.applyNow({...target,travel});
      if(current!==generation||session!==e.shell.session||doc!==e.doc) return false;
      let arrived=state.read();const deadline=performance.now()+2000;
      while((!arrived||arrived.mapId!==target.map)&&performance.now()<deadline){await new Promise(r=>setTimeout(r,16));arrived=state.read();}
      if(arrived?.mapId!==target.map||e.live.away()!==(!returning&&!route.local)||!near(e.live.player(),target)||e.live.reloads().asked!==e.live.reloads().done)throw new Error(text('failed'));
      e.toast(returning?text('back'):text('arrived',{destination:route.destination}));
      if(returning)trip=null;
      arrivedOk=true;
    }catch(error){if(error.name!=='AbortError')e.toast(error.message,true);}
    finally{release();if(current===generation){riding='';e.shell.blockTravelInput(false);busy=false;update();}}
    return arrivedOk;
  }
  button.addEventListener('click',async()=>{
    if(button.disabled||busy||editor.applying||!offered||!editor.live.canTravel())return;
    const route=offered,e=editor,returning=e.live.away();
    if(!returning){
      // the route's key item, and the story's own boarding (the team's train)
      const gate=e.shell.travelGate?.(route)||'ride';
      if(gate==='refuse'){if(Number.isInteger(route.refuse)&&e.doc?.scenes?.some(sc=>sc.id===route.refuse))e.requestScene?.(route.refuse);else e.toast(text('ticket'),true);return;}
      if(gate!=='ride')return;
    }
    await ride(route,returning?{map:538,...route.from,dir:1}:route.to,returning);
  });
  return {update,ride,busy:()=>busy,riding:()=>busy?riding:'',reset(){generation++;unlock();editor.shell.blockTravelInput(false);busy=false;riding='';trip=null;offered=null;panel.hidden=true;}};
}
