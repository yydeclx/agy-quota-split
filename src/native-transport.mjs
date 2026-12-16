import { applyPanelTheme } from './panel-theme.mjs';

export function createNativeTransport(config) {
  const pending = new Map();
  let sequence=0;
  let transport;
  const send = payload => window.parent.postMessage({channel:'quota-split-native',nonce:config.nonce,...payload},'*');
  const setTheme = applyPanelTheme;
  setTheme(config.theme);
  document.documentElement.dataset.quotaNative='true';
  window.addEventListener('message',event=>{
    const msg=event.data;
    if(event.source!==window.parent || msg?.channel!=='quota-split-native' || msg.nonce!==config.nonce)return;
    if(msg.theme){setTheme(msg.theme);return;}
    if(typeof msg.visible==='boolean'){transport.onvisibilitychanged?.(msg.visible);return;}
    const request=pending.get(msg.id);if(!request)return;
    pending.delete(msg.id);clearTimeout(request.timer);
    msg.error?request.reject(new Error(msg.error)):request.resolve(msg.result);
  });
  window.addEventListener('keydown',event=>{if(event.key==='Escape'){event.preventDefault();send({method:'close'});}});
  transport = {
    async connect(){send({method:'ready'});},
    getHostContext(){return {};},
    notifyRendered({editing=false}={}){send({method:'rendered',editing});},
    openLink({url}){send({method:'openResetLink',url});},
    callServerTool({name,arguments:args}) {
      return new Promise((resolve,reject)=>{
        const id=`${Date.now()}-${++sequence}`;
        const timer=setTimeout(()=>{pending.delete(id);reject(new Error('本地额度服务暂未响应，请关闭后重试'));},10000);
        pending.set(id,{resolve,reject,timer});send({id,method:name,args});
      });
    }
  };
  return transport;
}
