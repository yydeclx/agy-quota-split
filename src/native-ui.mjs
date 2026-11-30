(() => {
  if (window.top !== window) return;
  const config = __QUOTA_SPLIT_CONFIG__;
  const KEY = '__quotaSplitNative';
  if (window[KEY]?.revision === config.revision && window[KEY]?.nonce === config.nonce) { window[KEY].mount(); return; }
  window[KEY]?.dispose();
  const pending = new Map();
  let button, dialog, frame, observer, motion, scheduled = 0, disposed = false;
  let lastFocus = null, ready = false, wanted = false, lastTheme = '', visibility = false, editing = false;
  const reducedMotion = matchMedia('(prefers-reduced-motion: reduce)');
  const style = document.createElement('style');
  style.id = 'quota-split-native-style';
  style.textContent = `
    #quota-split-trigger {display:inline-flex;align-items:center;justify-content:center;width:28px;height:28px;flex-shrink:0;padding:6px;border:0;border-radius:8px;color:var(--muted-foreground,#71717a);background:transparent;cursor:pointer;-webkit-app-region:no-drag;transition:color 150ms ease;}
    #quota-split-trigger:hover {background:var(--secondary,rgba(10,10,12,.06));border-radius:9999px;color:var(--foreground,#27272a);}
    #quota-split-trigger[aria-expanded=true] {background:var(--secondary,rgba(10,10,12,.06));border-radius:9999px;color:var(--foreground,#27272a);}
    #quota-split-trigger:focus-visible {outline:2px solid var(--ring,#888);outline-offset:2px;}
    #quota-split-trigger svg {width:16px;height:16px;flex-shrink:0;}
    #quota-split-trigger[aria-busy=true] {opacity:.6;}
    #quota-split-dialog {box-sizing:border-box;display:block!important;position:fixed;z-index:6000;inset:auto;margin:0;width:min(940px,calc(100vw - 24px));height:clamp(420px,76vh,760px);max-width:calc(100vw - 24px);max-height:calc(100vh - 84px);padding:0;border:1px solid var(--border,#0a0a0c11);border-radius:12px;background:var(--card,#fff);color:var(--foreground,#202124);box-shadow:inset 0 1px 0 #ffffff80,0 14px 34px -10px #0a0a0c10,0 2px 6px -1px #0a0a0c06;overflow:hidden;visibility:hidden;pointer-events:none;opacity:0;outline:none;}
    #quota-split-dialog[open] {visibility:visible;pointer-events:auto;opacity:1;}
    #quota-split-dialog[data-phase=closing] {pointer-events:none;}
    #quota-split-dialog .quota-split-close {position:absolute;z-index:1;top:10px;right:16px;border:0;background:transparent;color:var(--muted-foreground,#71717a);border-radius:7px;width:28px;height:28px;cursor:pointer;font:22px system-ui;}
    #quota-split-dialog .quota-split-close:hover {background:#80808020;}
    #quota-split-dialog iframe {display:block;border:0;width:100%;height:100%;background:inherit;}
    #quota-split-dialog[data-theme=dark] {background:var(--card,#202124);color:var(--foreground,#eee);}
    @media(prefers-reduced-motion:reduce) {#quota-split-trigger {transition:none;}}
  `;
  document.head.append(style);
  const send = data => frame?.contentWindow?.postMessage({channel:'quota-split-native',nonce:config.nonce,...data},'*');
  function theme() {return document.body.classList.contains('theme-dark') || document.documentElement.classList.contains('dark') ? 'dark' : 'light';}
  function syncTheme(force=false) {
    if (!dialog) return;
    const current=theme();
    if(!force&&lastTheme===current)return;
    lastTheme=current;dialog.dataset.theme=current;send({theme:current});
  }
  function position() {
    if(!dialog||!button?.isConnected)return;
    const r=button.getBoundingClientRect();
    const width=Math.min(940,innerWidth-24);
    const left=Math.max(12,Math.min(r.right-width,innerWidth-width-12));
    const top=Math.max(12,Math.min(r.bottom+8,innerHeight-100));
    dialog.style.width=`${width}px`;dialog.style.left=`${left}px`;dialog.style.top=`${top}px`;
    dialog.style.maxHeight=`${Math.max(80,innerHeight-top-12)}px`;
    dialog.style.transformOrigin=`${r.left+r.width/2-left}px -8px`;
  }
  function setVisibility(value) {
    if(visibility===value)return;
    visibility=value;send({visible:value});
  }
  function animate(show, done) {
    const current=motion?{opacity:getComputedStyle(dialog).opacity,transform:getComputedStyle(dialog).transform}:null;
    motion?.cancel();motion=null;
    const collapsed={opacity:0,transform:'translateY(-8px) scaleY(.95)'};
    const expanded={opacity:1,transform:'translateY(0) scaleY(1)'};
    if(reducedMotion.matches){done();return;}
    const animation=dialog.animate([current||(show?collapsed:expanded),show?expanded:collapsed],{duration:150,easing:'cubic-bezier(.16,1,.3,1)',fill:'both'});
    motion=animation;
    animation.finished.then(()=>{if(motion!==animation||disposed)return;done();animation.cancel();motion=null;}).catch(()=>{});
  }
  function close(immediate=false) {
    wanted=false;button?.setAttribute('aria-busy','false');button?.setAttribute('aria-expanded','false');
    if(!dialog?.open)return;
    setVisibility(false);
    dialog.dataset.phase='closing';
    const finish=()=>{
      dialog.close();dialog.inert=true;dialog.setAttribute('aria-hidden','true');dialog.dataset.phase='closed';setVisibility(false);
      if(!disposed&&(dialog.contains(document.activeElement)||document.activeElement===document.body)) (lastFocus?.isConnected?lastFocus:button)?.focus();
    };
    if(immediate){motion?.cancel();motion=null;finish();}else animate(false,finish);
  }
  function reveal() {
    if(disposed||!wanted||!ready)return;
    position();syncTheme();
    dialog.inert=false;dialog.removeAttribute('aria-hidden');
    if(!dialog.open)dialog.show();
    dialog.dataset.phase='opening';setVisibility(true);
    button.setAttribute('aria-busy','false');button.setAttribute('aria-expanded','true');
    animate(true,()=>{dialog.dataset.phase='open';});
    dialog.querySelector('.quota-split-close').focus({preventScroll:true});
  }
  function open() {
    if(wanted){close();return;}
    wanted=true;lastFocus=document.activeElement;
    button.setAttribute('aria-busy',String(!ready));
    if(ready)reveal();
  }
  function prepare() {
    if(dialog||disposed)return;
    dialog=document.createElement('dialog');dialog.id='quota-split-dialog';dialog.dataset.phase='closed';dialog.inert=true;
    dialog.setAttribute('aria-label','拼车额度详情');dialog.setAttribute('aria-hidden','true');
    const x=document.createElement('button');x.type='button';x.className='quota-split-close';x.textContent='×';x.title='关闭（Esc）';x.setAttribute('aria-label','关闭拼车额度');x.onclick=()=>close();
    frame=document.createElement('iframe');frame.title='拼车额度详情';frame.setAttribute('sandbox','allow-scripts');
    const settings=JSON.stringify({nonce:config.nonce,theme:theme(),initialReport:config.initialReport}).replace(/</g,'\\u003c');
    frame.srcdoc=config.html.replace('<head>',()=>`<head><script>window.__QUOTA_SPLIT_NATIVE__=${settings};<\/script>`);
    dialog.append(x,frame);document.body.append(dialog);position();syncTheme(true);
    dialog.addEventListener('cancel',event=>{event.preventDefault();close();});
  }
  function mount() {
    if(disposed)return;
    const reference=document.querySelector('[data-testid="agy-titlebar-quick-trigger"]')||document.querySelector('[data-testid="titlebar-more-actions"]')||document.querySelector('[data-testid="toggle-aux-sidebar"]');
    if(!reference)return;
    const anchor=reference.parentElement?.tagName==='SPAN'?reference.parentElement:reference;
    if(!button){
      button=document.createElement('button');button.id='quota-split-trigger';button.type='button';button.title='拼车额度';
      button.setAttribute('aria-label','拼车额度');button.setAttribute('aria-haspopup','dialog');button.setAttribute('aria-expanded','false');button.innerHTML=config.logo;button.onclick=open;
    }
    if(!button.isConnected||button.nextElementSibling!==anchor)anchor.before(button);
    prepare();position();syncTheme();
  }
  function onMessage(event) {
    const msg=event.data;
    if(!frame||event.source!==frame.contentWindow||msg?.channel!=='quota-split-native'||msg.nonce!==config.nonce)return;
    if(msg.method==='close'){close();return;}
    if(msg.method==='ready'){syncTheme(true);send({visible:visibility});return;}
    if(msg.method==='rendered'){editing=msg.editing===true;if(!ready){ready=true;dialog.dataset.ready='true';if(wanted)reveal();}return;}
    if(!['refresh_quota_snapshot','set_account_meta'].includes(msg.method)||typeof msg.id!=='string'||msg.id.length>100||pending.size>=20)return;
    pending.set(msg.id,frame.contentWindow);
    window.__quotaSplitRequest(JSON.stringify({id:msg.id,nonce:config.nonce,method:msg.method,args:msg.args||{}}));
  }
  function onOutside(event){if(wanted&&!dialog.contains(event.target)&&!button.contains(event.target))close();}
  function onKey(event){if(wanted&&event.key==='Escape'){event.preventDefault();event.stopPropagation();close();}}
  window.addEventListener('message',onMessage);window.addEventListener('resize',position);
  document.addEventListener('pointerdown',onOutside,true);document.addEventListener('keydown',onKey,true);
  observer=new MutationObserver(()=>{if(!disposed&&!scheduled)scheduled=requestAnimationFrame(()=>{scheduled=0;if(!disposed)mount();});});
  observer.observe(document.body,{childList:true,subtree:true,attributes:true,attributeFilter:['class']});
  window[KEY]={version:config.version,revision:config.revision,nonce:config.nonce,mount,close,
    get editing(){return editing;},
    reply(message){const recipient=pending.get(message.id);if(!recipient)return;pending.delete(message.id);recipient.postMessage({channel:'quota-split-native',nonce:config.nonce,...message},'*');},
    dispose(){disposed=true;observer.disconnect();if(scheduled)cancelAnimationFrame(scheduled);motion?.cancel();close(true);pending.clear();window.removeEventListener('message',onMessage);window.removeEventListener('resize',position);document.removeEventListener('pointerdown',onOutside,true);document.removeEventListener('keydown',onKey,true);dialog?.remove();button?.remove();style.remove();delete window[KEY];}
  };
  mount();
})();
