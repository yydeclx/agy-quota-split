(() => {
  if (window.top !== window) return;
  const config = __QUOTA_SPLIT_CONFIG__;
  if (location.origin !== config.origin) return;
  const KEY = '__quotaSplitNative';
  if (window[KEY]?.revision === config.revision && window[KEY]?.nonce === config.nonce) { window[KEY].mount(); return; }
  window[KEY]?.dispose();
  const pending = new Map();
  let button, dialog, frame, observer, motion, scheduled = 0, disposed = false;
  let lastFocus = null, ready = false, wanted = false, lastTheme = '', visibility = false, editing = false;
  let resetNotice, resetNoticeTimer, lastResetNotice;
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
    #quota-split-dialog {--quota-edge-fill:var(--card,#fff);box-sizing:border-box;display:block!important;position:fixed;z-index:6000;inset:auto;margin:0;width:min(940px,calc(100vw - 24px));height:clamp(680px,76vh,760px);max-width:calc(100vw - 24px);max-height:calc(100vh - 84px);padding:0;border:1px solid color-mix(in srgb,var(--border,#0a0a0c18) 75%,transparent);border-radius:14px;background:var(--quota-edge-fill);color:var(--foreground,#202124);box-shadow:0 2px 8px #0a0a0c12,0 18px 44px -15px #0a0a0c36;overflow:hidden;visibility:hidden;pointer-events:none;opacity:0;outline:none;}
    #quota-split-dialog::after {content:'';position:absolute;inset:auto 4px 0 0;height:12px;background:linear-gradient(transparent,var(--quota-edge-fill));pointer-events:none;}
    #quota-split-dialog[open] {visibility:visible;pointer-events:auto;opacity:1;}
    #quota-split-dialog[data-phase=closing] {pointer-events:none;}
    #quota-split-dialog .quota-split-close {position:absolute;z-index:1;top:10px;right:16px;border:0;background:transparent;color:var(--muted-foreground,#71717a);border-radius:7px;width:28px;height:28px;cursor:pointer;font:22px system-ui;}
    #quota-split-dialog .quota-split-close:hover {background:#80808020;}
    #quota-split-dialog iframe {display:block;border:0;width:100%;height:100%;background:inherit;}
    #quota-split-dialog[data-theme=dark] {--quota-edge-fill:var(--card,#202124);color:var(--foreground,#eee);}
    #quota-split-reset-notice {box-sizing:border-box;position:fixed;z-index:6002;width:min(288px,calc(100vw - 24px));padding:12px 13px;border:1px solid var(--border,#8884);border-inline-start:3px solid #16966b;border-radius:11px;background:var(--card,#fff);color:var(--foreground,#202124);box-shadow:0 8px 24px #0002;font:12px/1.45 system-ui,sans-serif;}
    #quota-split-reset-notice[data-theme="dark"] {background:var(--card,#202124);color:var(--foreground,#eee);}
    #quota-split-reset-notice[data-kind="scheduled"],#quota-split-reset-notice[data-kind="watch"],#quota-split-reset-notice[data-kind^="weekly-"] {border-inline-start-color:#df9c2c;}
    #quota-split-reset-notice .quota-notice-head {display:flex;align-items:center;justify-content:space-between;gap:8px;font-size:13px;}
    #quota-split-reset-notice p {margin:4px 0 7px;color:var(--muted-foreground,#6b7280);overflow-wrap:anywhere;}
    #quota-split-reset-notice .quota-notice-links {display:flex;gap:9px;align-items:center;flex-wrap:wrap;}
    #quota-split-reset-notice button {border:0;background:transparent;color:inherit;cursor:pointer;border-radius:5px;padding:2px 4px;font:inherit;line-height:1.3;}
    #quota-split-reset-notice button:hover {background:#8882;}
    #quota-split-reset-notice .quota-notice-source {color:var(--muted-foreground,#6b7280);margin-left:auto;}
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
    if(resetNotice){
      resetNotice.style.left=`${Math.max(12,Math.min(r.right-resetNotice.offsetWidth,innerWidth-resetNotice.offsetWidth-12))}px`;
      resetNotice.style.top=`${Math.max(12,Math.min(r.bottom+8,innerHeight-resetNotice.offsetHeight-12))}px`;
    }
  }
  function openResetLink(url) {
    if(url!=='https://agyresets.com/' && (typeof url!=='string'||!/^https:\/\/x\.com\/[a-z0-9_]{1,30}\/status\/\d{10,25}$/i.test(url)))return;
    window.open(url,'_blank','noopener,noreferrer');
  }
  function dismissResetNotice() {
    clearTimeout(resetNoticeTimer);
    resetNotice?.remove();resetNotice=null;
  }
  function notifyReset(item) {
    if(disposed||!button?.isConnected)return false;
    const titles={reset:'Antigravity 重置已公告',scheduled:'Antigravity 重置预告',watch:'Antigravity 重置观察信号'};
    const activation=item?.type==='weekly-account'||item?.type==='weekly-all';
    if(!item||(!activation&&!Object.hasOwn(titles,item.type))||!Number.isFinite(item.at))return false;
    const key=`${item.type}:${item.id}:${item.level||''}`;
    if(lastResetNotice===key)return true;
    if(resetNotice)return false;
    const card=document.createElement('aside');card.id='quota-split-reset-notice';card.dataset.kind=item.type;card.dataset.theme=theme();card.setAttribute('role','status');
    const head=document.createElement('div');head.className='quota-notice-head';
    const title=document.createElement('strong');title.textContent=activation?item.title:titles[item.type];
    const dismiss=document.createElement('button');dismiss.type='button';dismiss.textContent='×';dismiss.setAttribute('aria-label','关闭重置提醒');dismiss.onclick=dismissResetNotice;
    head.append(title,dismiss);
    const detail=document.createElement('p');
    const at=new Intl.DateTimeFormat('zh-CN',{month:'2-digit',day:'2-digit',hour:'2-digit',minute:'2-digit',hour12:false}).format(item.at);
    detail.textContent=activation?item.detail:item.type==='watch'?`第三方观察信号 · ${at}`:`${item.scope} · ${at}`;
    const links=document.createElement('div');links.className='quota-notice-links';
    if(activation){
      const view=document.createElement('button');view.type='button';view.textContent='查看账户';
      view.onclick=()=>{dismissResetNotice();if(!wanted)open();};
      links.append(view);
    }
    if(item.url){
      const original=document.createElement('button');original.type='button';original.textContent='查看原帖 ↗';original.onclick=()=>openResetLink(item.url);
      const source=document.createElement('button');source.type='button';source.className='quota-notice-source';source.textContent='AGY Resets';source.onclick=()=>openResetLink('https://agyresets.com/');
      links.append(original,source);
    }
    card.append(head,detail,links);document.body.append(card);
    resetNotice=card;lastResetNotice=key;position();
    const delayDismiss=()=>{clearTimeout(resetNoticeTimer);resetNoticeTimer=setTimeout(dismissResetNotice,18_000);};
    card.addEventListener('pointerenter',()=>clearTimeout(resetNoticeTimer));card.addEventListener('pointerleave',delayDismiss);
    delayDismiss();
    if(!reducedMotion.matches)card.animate([{opacity:0,transform:'translateY(-5px)'},{opacity:1,transform:'translateY(0)'}],{duration:160,easing:'ease-out'});
    return true;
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
    if(msg.method==='openResetLink'){openResetLink(msg.url);return;}
    if(msg.method==='ready'){syncTheme(true);send({visible:visibility});return;}
    if(msg.method==='rendered'){editing=msg.editing===true;if(!ready){ready=true;dialog.dataset.ready='true';if(wanted)reveal();}return;}
    if(!['refresh_quota_snapshot','set_account_meta','confirm_weekly_activation'].includes(msg.method)||typeof msg.id!=='string'||msg.id.length>100||pending.size>=20)return;
    pending.set(msg.id,frame.contentWindow);
    window.__quotaSplitRequest(JSON.stringify({id:msg.id,nonce:config.nonce,method:msg.method,args:msg.args||{}}));
  }
  function onOutside(event){if(wanted&&!dialog.contains(event.target)&&!button.contains(event.target)&&!resetNotice?.contains(event.target))close();}
  function onKey(event){if(wanted&&event.key==='Escape'){event.preventDefault();event.stopPropagation();close();}}
  window.addEventListener('message',onMessage);window.addEventListener('resize',position);
  document.addEventListener('pointerdown',onOutside,true);document.addEventListener('keydown',onKey,true);
  observer=new MutationObserver(()=>{if(!disposed&&!scheduled)scheduled=requestAnimationFrame(()=>{scheduled=0;if(!disposed)mount();});});
  observer.observe(document.body,{childList:true,subtree:true,attributes:true,attributeFilter:['class']});
  window[KEY]={version:config.version,revision:config.revision,nonce:config.nonce,mount,close,notifyReset,
    get editing(){return editing;},
    reply(message){const recipient=pending.get(message.id);if(!recipient)return;pending.delete(message.id);recipient.postMessage({channel:'quota-split-native',nonce:config.nonce,...message},'*');},
    dispose(){disposed=true;observer.disconnect();if(scheduled)cancelAnimationFrame(scheduled);motion?.cancel();close(true);dismissResetNotice();pending.clear();window.removeEventListener('message',onMessage);window.removeEventListener('resize',position);document.removeEventListener('pointerdown',onOutside,true);document.removeEventListener('keydown',onKey,true);dialog?.remove();button?.remove();style.remove();delete window[KEY];}
  };
  mount();
})();
