import { escapeHtml, previewTags } from './shareCard.ts';
import type { ArtifactTableSpec } from '../runner/src/artifact-tables.ts';

export const ARTIFACT_PATH = '/a/';
export const ARTIFACT_AUTH_PATH = '/a/auth';
const ARTIFACT_DATA_SUFFIX = '/data';
const ARTIFACT_ACCESS_REQUEST_SUFFIX = '/access-request';
const ARTIFACT_ACCESS_STATUS_SUFFIX = '/access-status';
const ARTIFACT_REQUESTER_NAME_MAX = 40;
export const MAX_ARTIFACT_BYTES = 10 * 1024 * 1024;
export const ARTIFACT_SLUG = /^[a-f0-9]{32}$/;
export const ARTIFACT_TICKET_COOKIE = 'tb_a';
const ARTIFACT_TICKET_VALUE = /^[a-f0-9]{48}$/;

export function artifactSlug(path: string): string | null {
  const slug = path.slice(ARTIFACT_PATH.length);
  return path.startsWith(ARTIFACT_PATH) && ARTIFACT_SLUG.test(slug) ? slug : null;
}

export function artifactDataSlug(path: string): string | null {
  if (!path.startsWith(ARTIFACT_PATH) || !path.endsWith(ARTIFACT_DATA_SUFFIX)) return null;
  const slug = path.slice(ARTIFACT_PATH.length, -ARTIFACT_DATA_SUFFIX.length);
  return ARTIFACT_SLUG.test(slug) ? slug : null;
}

export function artifactAccessRequestSlug(path: string): string | null {
  if (!path.startsWith(ARTIFACT_PATH) || !path.endsWith(ARTIFACT_ACCESS_REQUEST_SUFFIX)) return null;
  const slug = path.slice(ARTIFACT_PATH.length, -ARTIFACT_ACCESS_REQUEST_SUFFIX.length);
  return ARTIFACT_SLUG.test(slug) ? slug : null;
}

export function artifactAccessStatusSlug(path: string): string | null {
  if (!path.startsWith(ARTIFACT_PATH) || !path.endsWith(ARTIFACT_ACCESS_STATUS_SUFFIX)) return null;
  const slug = path.slice(ARTIFACT_PATH.length, -ARTIFACT_ACCESS_STATUS_SUFFIX.length);
  return ARTIFACT_SLUG.test(slug) ? slug : null;
}

export function sanitizeRequesterName(raw: unknown): string | undefined {
  if (typeof raw !== 'string') return undefined;
  const stripped = raw
    // Strip Unicode format/bidi/zero-width characters and combining marks to prevent text spoofing.
    .replace(/[\p{Cf}\p{Mn}\p{Me}]/gu, '')
    // Replace C0, DEL, and C1 control characters with spaces.
    .replace(/[\u0000-\u001f\u007f-\u009f]/g, ' ');
  const normalized = stripped.replace(/\s+/g, ' ').trim();
  if (!normalized) return undefined;
  return Array.from(normalized).slice(0, ARTIFACT_REQUESTER_NAME_MAX).join('').trim() || undefined;
}

export function slugFromUrl(value: string): string | null {
  try {
    return artifactSlug(new URL(value).pathname);
  } catch {
    return null;
  }
}

export function readArtifactTicket(cookieHeader: string | null): string | null {
  if (!cookieHeader) return null;
  for (const part of cookieHeader.split(';')) {
    const eq = part.indexOf('=');
    if (eq === -1) continue;
    const name = part.slice(0, eq).trim();
    if (name !== ARTIFACT_TICKET_COOKIE) continue;
    const value = part.slice(eq + 1).trim();
    if (ARTIFACT_TICKET_VALUE.test(value)) return value;
  }
  return null;
}

export function artifactTicketCookie(slug: string, ticket: string, secure: boolean): string {
  return `${ARTIFACT_TICKET_COOKIE}=${ticket}; Path=${ARTIFACT_PATH}${slug}; HttpOnly; SameSite=Lax; Max-Age=30${secure ? '; Secure' : ''}`;
}

export function clearArtifactTicketCookie(slug: string, secure: boolean): string {
  return `${ARTIFACT_TICKET_COOKIE}=; Path=${ARTIFACT_PATH}${slug}; HttpOnly; SameSite=Lax; Max-Age=0${secure ? '; Secure' : ''}`;
}

function validDataEndpoint(endpoint: string): string | null {
  try {
    const parsed = new URL(endpoint);
    if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') return null;
    if (parsed.username || parsed.password || parsed.search || parsed.hash) return null;
    if (!artifactDataSlug(parsed.pathname)) return null;
    const href = parsed.href;
    if (/[\s;,]/.test(href)) return null;
    return href;
  } catch {
    return null;
  }
}

// The trusted viewer owns the top-level document. Authored HTML runs only in
// an opaque srcdoc child; the inherited parent frame-src policy also blocks
// that child's later self-navigation (a child sandbox alone does not).
// allow-forms only lets a submit event reach the page's own script (without
// it the browser drops the submit first); form-action 'none' still stops the
// form going anywhere. The bridge cancels any form submit the page leaves
// alone, so a form without a script stays put instead of erroring the frame:
// it re-adds that listener as each submit starts, so it runs after every
// handler the page added, window ones included.
export function artifactCsp(dataEndpoint?: string): string {
  const checked = dataEndpoint ? validDataEndpoint(dataEndpoint) : null;
  return [
    // Only the outer viewer can save, on a click in the tray. Removing
    // allow-downloads here would also disable that button. The authored
    // iframe has its own stricter sandbox, including for native links.
    'sandbox allow-scripts allow-forms allow-popups allow-popups-to-escape-sandbox allow-downloads',
    "default-src 'none'",
    "script-src 'unsafe-inline' 'unsafe-eval' blob: data:",
    "style-src 'unsafe-inline' blob: data:",
    'img-src data: blob:',
    'font-src data: blob:',
    'media-src data: blob:',
    'worker-src blob:',
    "webrtc 'block'",
    checked ? `connect-src ${checked}` : "connect-src 'none'",
    "frame-src 'none'",
    // Only the bridge's about:srcdoc base (see buildIframeBridge); nothing
    // can load anyway, so this only keeps a page from basing anywhere real.
    "base-uri about:",
    "form-action 'none'",
    "frame-ancestors 'none'",
  ].join('; ');
}

export const ARTIFACT_CSP = artifactCsp();

const baseHeaders = {
  'Cache-Control': 'no-store',
  // A tab that opened this one could otherwise hear from the page through
  // top.opener.postMessage, round connect-src (cross-lab review of 229).
  'Cross-Origin-Opener-Policy': 'same-origin',
  'Referrer-Policy': 'no-referrer',
  'X-Content-Type-Options': 'nosniff',
  'X-DNS-Prefetch-Control': 'off',
  'X-Frame-Options': 'DENY',
  'X-Robots-Tag': 'noindex, nofollow',
} as const;

const missingHeaders = {
  ...baseHeaders,
  'Content-Security-Policy': "default-src 'none'; sandbox; frame-ancestors 'none'",
  'Content-Type': 'text/plain; charset=utf-8',
} as const;

export type ArtifactDataConfig = {
  endpoint: string;
  mode: 'owner' | 'public';
  tables: readonly ArtifactTableSpec[];
  ownerToken?: string;
  ownerSignInUrl?: string;
  // Tests only: tighter bridge limits than DATA_BRIDGE_LIMITS.
  bridgeLimits?: Partial<DataBridgeLimits>;
};

// What one page's scripts may ask of its data URL (Daybreak 244). The frame
// runs authored code, which can post requests to the viewer itself, past the
// helper, so the viewer holds the limits: so many requests going at once,
// a queue behind them (past it a request fails at once with 429), a budget
// that refills (`burst` straight away, then `perSecond`), a time limit on
// each, and a size check before anything goes out (the data URL's own cap).
// A new document in the frame (a reload) cancels what the old one asked for,
// but the budget carries on.
export const DATA_BRIDGE_LIMITS = { inFlight: 4, queue: 64, burst: 40, perSecond: 2, timeoutMs: 20_000, maxBytes: 32 * 1024 };
type DataBridgeLimits = typeof DATA_BRIDGE_LIMITS;

// The bridge goes first, straight after a leading doctype so the page stays
// in standards mode, and before any authored markup: a search for <head>
// could land inside a comment, a script's string or an attribute. A script
// before <html> starts the head itself; the page's own <html> attributes
// still apply.
//
// A linear scan, not a regex (a repeated comment group backtracks
// exponentially on a page of many comments and no doctype). It's also sent
// to the viewer page as source, so it holds no "<" character.
export function leadingDoctypeEnd(h: string): number {
  const lt = String.fromCharCode(60);
  let i = h.charCodeAt(0) === 0xfeff ? 1 : 0;
  for (;;) {
    // Only what the parser skips before a doctype: anything else (a no-break
    // space, say) starts the body, where the bridge's CSP meta would be ignored.
    while (i !== h.length && ' \t\n\f\r'.includes(h[i]!)) i++;
    if (!h.startsWith(lt + '!--', i)) break;
    if (h.startsWith(lt + '!-->', i)) { i += 5; continue; }
    if (h.startsWith(lt + '!--->', i)) { i += 6; continue; }
    let dash = h.indexOf('--', i + 4);
    while (dash !== -1 && !h.startsWith('-->', dash) && !h.startsWith('--!>', dash)) dash = h.indexOf('--', dash + 1);
    if (dash === -1) return 0;
    i = dash + (h[dash + 2] === '!' ? 4 : 3);
  }
  if (h.slice(i, i + 9).toLowerCase() !== lt + '!doctype') return 0;
  const end = h.indexOf('>', i);
  return end === -1 ? 0 : end + 1;
}

export function injectBridge(html: string, bridge: string): string {
  const at = leadingDoctypeEnd(html);
  return html.slice(0, at) + bridge + html.slice(at);
}

// The viewer swaps in its own #hash and its URL, as JSON strings.
const FIRST_HASH = '"tb:first-hash"';
const VIEWER_URL = '"tb:viewer-url"';

// No browser enforces CSP `webrtc 'block'` yet, and an RTCPeerConnection
// reaches STUN/TURN servers round connect-src. So the frame's first script,
// before anything authored:
// - takes WebRTC away (workers never had RTCPeerConnection: it's Window-only);
// - removes every nested frame as soon as one appears, since a nested srcdoc
//   gets fresh globals of its own (and is cross-origin, so it can't be
//   guarded from here). A mutation observer runs before the nested document
//   can load, on the light DOM and on every shadow root, which attachShadow
//   now reports; one we can't see (window.length still counts it) clears the
//   whole page. A shadow root made without attachShadow can't be seen, so
//   declarative ones are switched off: the viewer renames shadowrootmode in
//   the page, and here in what scripts parse; a document.write ending with
//   the start of that name, where an attribute name could start, gets a
//   zero-width space, so what's parsed next (the next write, or the page after
//   the script) can't finish it (writeln's newline already ends a name); and
//   clones never copy one (clonable is turned off).
// It never [[Set]]s on anything the page could give a setter (roots grow by
// defineProperty, with a descriptor of its own), so Array.prototype or
// Object.prototype accessors can't hide a root from it; if a root still
// can't be added, the page is cleared.
// The frame also gets connect-src 'none' of its own: on a page with tables
// only the viewer talks to the data URL, so the frame can't even make a
// synchronous request (a nested event loop in some engines) to the one
// address the viewer's policy allows. That meta only counts in the head, so
// a guard that finds the body already started stops the page.
// Anything this can't set up stops the page before authored markup loads.
// Everything it uses later is taken now, before the page can replace it.
const DSD_OFF = 'tbDsdOff';
const FRAME_GUARD = `(()=>{const W=window,D=document,O=Object,apply=Reflect.apply,def=O.defineProperty,own=O.getOwnPropertyDescriptor,proto=O.getPrototypeOf;
try{
if(D.body!==null)throw 0;
const names=O.getOwnPropertyNames(W);for(const n of ['RTCPeerConnection','webkitRTCPeerConnection','mozRTCPeerConnection','RTCDataChannel','RTCIceTransport','RTCRtpSender','RTCRtpReceiver','RTCRtpTransceiver'])names.push(n);
for(const n of names)if(/^(?:webkit|moz)?RTC/.test(n)){delete W[n];def(W,n,{value:undefined,writable:false,configurable:false})}
if(W.RTCPeerConnection!==undefined||W.webkitRTCPeerConnection!==undefined)throw 0;
const getter=(o,k)=>{for(;o;o=proto(o)){const d=own(o,k);if(d)return d.get}};
const len=getter(W,'length'),count=getter(NodeList.prototype,'length'),item=NodeList.prototype.item,remove=Element.prototype.remove,clear=Document.prototype.replaceChildren,qsD=Document.prototype.querySelectorAll,qsF=DocumentFragment.prototype.querySelectorAll,attach=Element.prototype.attachShadow,observe=MutationObserver.prototype.observe,cc=String.prototype.charCodeAt,slice=String.prototype.slice,str=String,create=O.create;
if(typeof len!=='function'||typeof count!=='function')throw 0;
const roots=[];const frames='iframe,frame,object,embed,fencedframe,portal';
const sweep=(root,qs)=>{const l=apply(qs,root,[frames]);for(let i=apply(count,l,[]);i--;)apply(remove,apply(item,l,[i]),[])};
const check=()=>{sweep(D,qsD);for(let i=0;i<roots.length;i++)sweep(roots[i],qsF);if(apply(len,W,[]))apply(clear,D,[])};
const mo=new MutationObserver(check);const opts=create(null);opts.childList=true;opts.subtree=true;
apply(observe,mo,[D,opts]);
const lock=(o,k,value)=>def(o,k,{value,writable:false,configurable:false});
const keys=['mode','delegatesFocus','slotAssignment','serializable','customElementRegistry','referenceTarget'];
lock(Element.prototype,'attachShadow',function attachShadow(init){const o=create(null);if(init!==null&&init!==undefined)for(let i=0;i<keys.length;i++)o[keys[i]]=init[keys[i]];o.clonable=false;const root=apply(attach,this,[o]);try{apply(observe,mo,[root,opts]);const d=create(null);d.value=root;d.writable=d.enumerable=d.configurable=true;def(roots,roots.length,d)}catch(e){apply(clear,D,[]);throw e}return root});
const T=[];for(const c of 'shadowrootmode')T[T.length]=c.charCodeAt(0);
const at=(s,i)=>{if(i<0||i+14>s.length)return false;for(let k=0;k<14;k++)if((apply(cc,s,[i+k])|32)!==T[k])return false;return true};
const off=s=>{let out='',from=0;for(let i=0;i+14<=s.length;i++)if(at(s,i)){out+=apply(slice,s,[from,i])+'${DSD_OFF}';from=i+14;i+=13}return out+apply(slice,s,[from])};
const wrap=f=>function(html,options){return apply(f,this,arguments.length>1?[off(str(html)),options]:[off(str(html))])};
for(const [o,names] of [[Element.prototype,['setHTMLUnsafe','setHTML']],[ShadowRoot.prototype,['setHTMLUnsafe','setHTML']],[Document,['parseHTMLUnsafe','parseHTML']]])for(const k of names)if(typeof o[k]==='function')lock(o,k,wrap(o[k]));
for(const o of [Element.prototype,ShadowRoot.prototype,Document.prototype,Document,Range.prototype])for(const k of O.getOwnPropertyNames(o))if(/^stream\\w*HTML/i.test(k))lock(o,k,()=>{throw new TypeError('Not available here')});
const delim=c=>c===9||c===10||c===12||c===13||c===32||c===47||c===34||c===39;
const opensName=s=>{for(let n=s.length<13?s.length:13;n>0;n--){const b=s.length-n;if(b>0&&!delim(apply(cc,s,[b-1])))continue;let k=0;while(k<n&&(apply(cc,s,[b+k])|32)===T[k])k++;if(k===n)return true}return false};
for(const k of ['write','writeln']){const f=Document.prototype[k];lock(Document.prototype,k,function(){let s='';for(let i=0;i<arguments.length;i++)s+=str(arguments[i]);s=off(s);if(k==='write'&&opensName(s))s+='\u200b';return apply(f,this,[s])})}
}catch{try{W.stop()}finally{D.documentElement.replaceChildren()}}})();`;

const FRAME_OFFLINE = `<meta http-equiv="Content-Security-Policy" content="connect-src 'none'">`;

// A page's download buttons. Safari and Firefox count saving a blob: or data:
// link from the frame as loading it there, which the viewer's frame-src 'none'
// blocks (Chrome doesn't), and that rule is what keeps the page from loading a
// document without the guard. So the frame keeps each Blob a script makes a URL
// for, and when a link with a download attribute to one of them (or to a data:
// URL) is followed and nothing cancelled it, it hands the file to the viewer,
// which offers it for approval. The iframe itself can't download anything.
// It decides as late as it can, so the page's own handlers (React's, delegated
// on the root, included) can set the link up or cancel it first: as a click
// starts, a listener goes on the end of each node it will pass, both phases,
// and it decides at the last one the click reaches (the window, or wherever the
// page stopped it); a stopImmediatePropagation, or a stop in another window
// capture listener, decides there and then (after that handler, for a real
// click). A click the window never sees (on a detached link, or one kept inside
// a shadow root) is decided on the link, around the click() or dispatchEvent
// that sent it. A click that can't be cancelled (FileSaver.js sends one) has its
// href taken off until the click is over. Listeners go on through EventTarget's
// own methods, taken now, so a page wrapping addEventListener doesn't see them.
const DOWNLOAD_BRIDGE = `{const apply=Reflect.apply,blobs=new Map(),make=URL.createObjectURL,drop=URL.revokeObjectURL,on=EventTarget.prototype.addEventListener,off=EventTarget.prototype.removeEventListener,send=EventTarget.prototype.dispatchEvent,seen=new WeakSet(),done=new WeakSet(),restore=[],tracked=new WeakMap();
URL.createObjectURL=function(o){const u=apply(make,URL,[o]);if(o instanceof Blob)blobs.set(u,o);return u};
URL.revokeObjectURL=function(u){blobs.delete(String(u));return apply(drop,URL,[u])};
const enc=new TextEncoder(),dec=new TextDecoder();
const unescape=t=>{if(!t.includes('%'))return enc.encode(t);const out=[];for(let i=0;i<t.length;){const c=t.charCodeAt(i);if(c===37&&/^[0-9a-f]{2}$/i.test(t.slice(i+1,i+3))){out.push(parseInt(t.slice(i+1,i+3),16));i+=3}else if(c<128){out.push(c);i++}else{const ch=String.fromCodePoint(t.codePointAt(i));for(const b of enc.encode(ch))out.push(b);i+=ch.length}}return Uint8Array.from(out)};
const fromData=h=>{const c=h.indexOf(',');if(c<0)return null;let head=h.slice(5,c).trim();const b64=/;\\s*base64$/i.test(head);if(b64)head=head.replace(/;\\s*base64$/i,'');const raw=h.slice(c+1);let body;try{if(b64){const s=atob((raw.includes('%')?dec.decode(unescape(raw)):raw).replace(/[\\t\\n\\f\\r ]/g,''));body=new Uint8Array(s.length);for(let i=0;i<s.length;i++)body[i]=s.charCodeAt(i)}else body=unescape(raw)}catch{return null}return new Blob([body],{type:head.split(';')[0].trim()||'text/plain'})};
const isLink=n=>n instanceof HTMLAnchorElement||n instanceof HTMLAreaElement;
const flush=()=>{for(const f of restore.splice(0))f()};
const decide=(e,a)=>{if(!a||done.has(e)||e.defaultPrevented||!(e instanceof MouseEvent)||!a.hasAttribute('download'))return;const h=a.href.split('#')[0];const blob=h.startsWith('blob:')?blobs.get(h):/^data:/i.test(h)?fromData(h):null;if(!blob)return;done.add(e);
if(e.cancelable)e.preventDefault();else{flush();const href=a.getAttribute('href');a.removeAttribute('href');restore.push(()=>{if(!a.hasAttribute('href'))a.setAttribute('href',href)});queueMicrotask(flush)}
parent.postMessage({type:'threadbear.artifact.download',blob,name:a.download},'*')};
apply(on,globalThis,['click',e=>{const path=e.composedPath();const a=e.bubbles?path.find(isLink):isLink(path[0])?path[0]:null;if(!a)return;seen.add(e);
const nodes=e.bubbles?path:[path[0]];const end=nodes[nodes.length-1];
const fins=[];const clear=()=>{tracked.delete(e);for(const [n,f,c] of fins.splice(0))apply(off,n,['click',f,c])};const now=()=>{clear();decide(e,a)};tracked.set(e,now);
for(const n of nodes){const f=ev=>{if(ev===e&&(e.cancelBubble||n===end))now()};fins.push([n,f,false]);apply(on,n,['click',f]);if(n!==globalThis){const c=ev=>{if(ev===e&&e.cancelBubble)now()};fins.push([n,c,true]);apply(on,n,['click',c,true])}}
setTimeout(clear)},true]);
const E=Event.prototype,stop=E.stopPropagation,stopAll=E.stopImmediatePropagation,soon=(e,go)=>{if(e.isTrusted)queueMicrotask(go);else go()};
E.stopImmediatePropagation=function(){const go=tracked.get(this);const r=apply(stopAll,this,[]);if(go)soon(this,go);return r};
E.stopPropagation=function(){const go=tracked.get(this);const r=apply(stop,this,[]);if(go&&this.currentTarget===globalThis&&this.eventPhase===1)soon(this,go);return r};
const around=(a,go)=>{const here=e=>{if(!seen.has(e))decide(e,e.currentTarget)};apply(on,a,['click',here]);try{return go()}finally{apply(off,a,['click',here]);flush()}};
for(const P of [HTMLAnchorElement.prototype,HTMLAreaElement.prototype]){const click=P.click;
P.click=function(){return around(this,()=>apply(click,this,[]))};
P.dispatchEvent=function(e){return e?.type==='click'?around(this,()=>apply(send,this,[e])):apply(send,this,[e])}}}`;

function buildIframeBridge(dataConfig?: ArtifactDataConfig): string {
  // #links: the bridge's <base href="about:srcdoc"> makes every #link (a,
  // area, SVG, shadow DOM, el.click()) a native jump within the frame's own
  // document, which sets :target and its own history entry (a srcdoc
  // otherwise resolves them against the viewer's URL, and loading that in
  // the frame hits frame-src). The frame tells the viewer each hash it
  // reaches, and the viewer swaps it into the address bar without a history
  // entry of its own. The viewer puts its hash in the frame's URL before any
  // authored script runs (FIRST_HASH), scrolls there once the frame has
  // loaded, and sends down a hash changed in the address bar. "#" (the top)
  // is sent as such, since location.hash reads "" for it. Each hash sent down
  // is numbered and the frame's reports carry the last number it had, so a
  // report from before it (WebKit replays one on Back) can't undo it.
  const fragmentBridge = [
    `{const first=${FIRST_HASH};if(first[0]==='#')try{history.replaceState(history.state,'','about:srcdoc'+first)}catch{}`,
    "const frag=()=>{const at=location.href.indexOf('#');return at===-1?'':location.href.slice(at)};",
    "let seq=0;const report=()=>parent.postMessage({type:'threadbear.artifact.hash',hash:frag(),seq},'*');",
    "addEventListener('message',e=>{if(e.source!==parent||e.data?.type!=='threadbear.artifact.fragment')return;if(!Number.isSafeInteger(e.data.seq))return;seq=e.data.seq;const h=e.data.hash;if(typeof h!=='string'||h.length>20000||(h&&h[0]!=='#'))return;",
    "if(e.data.initial){if(h)location.replace('about:srcdoc'+h);else if(frag())report();return}",
    "if(h!==frag()&&(h||frag()!=='#'))location.replace('about:srcdoc'+(h||'#'))});",
    "addEventListener('hashchange',report);}",
  ].join('');
  // Other links resolve against the viewer's URL, as they would without the base.
  const linkBridge = fragmentBridge + "addEventListener('click',e=>{const a=e.target.closest?.('a[href]');if(!a)return;const raw=(a.getAttribute('href')??'').trim();if(raw.startsWith('#')||(raw===''&&a.hasAttribute('download')))return;let u;try{u=new URL(raw," + VIEWER_URL + ")}catch{return}if(!['http:','https:'].includes(u.protocol))return;e.preventDefault();parent.postMessage({type:'threadbear.artifact.open',url:u.href},'*')},true);{const ga=Element.prototype.getAttribute;const last=e=>{if(!(e.target instanceof HTMLFormElement))return;const m=((e.submitter?ga.call(e.submitter,'formmethod'):null)??ga.call(e.target,'method')??'').toLowerCase();if(m!=='dialog')e.preventDefault()};addEventListener('submit',()=>{removeEventListener('submit',last);addEventListener('submit',last)},true);}";
  if (!dataConfig) {
    return `<base href="about:srcdoc">${FRAME_OFFLINE}<script>${FRAME_GUARD}</script><script>${linkBridge}${DOWNLOAD_BRIDGE}</script>`;
  }
  const meta = JSON.stringify({
    mode: dataConfig.mode,
    tables: dataConfig.tables,
  }).replace(/</g, '\\u003c');
  const dataBridge = `(()=>{parent.postMessage({type:'threadbear.artifact.data.reset'},'*');const pending=new Map();let seq=0;const doc=Math.random().toString(36).slice(2,12);const meta=${meta};addEventListener('message',e=>{if(e.source!==parent||e.data?.type!=='threadbear.artifact.data.result')return;const entry=pending.get(e.data.reqId);if(!entry)return;pending.delete(e.data.reqId);if(e.data.ok)entry.resolve(e.data.result);else{const err=new Error(e.data.error||'Request failed');err.status=e.data.status;entry.reject(err);}});const call=(req)=>new Promise((resolve,reject)=>{const reqId='tb_'+doc+'_'+String(++seq);pending.set(reqId,{resolve,reject});parent.postMessage({type:'threadbear.artifact.data',reqId,req},'*');});const api=Object.freeze({mode:meta.mode,tables:Object.freeze(meta.tables),list:(table,opts)=>call({op:'list',table,...(opts&&typeof opts==='object'?{limit:opts.limit,order:opts.order,...(typeof opts.cursor==='string'?{cursor:opts.cursor}:{})}:{})}),add:(table,data,opts)=>call({op:'add',table,data,...(opts&&typeof opts==='object'&&opts.id!==undefined?{id:opts.id}:{})}),update:(table,id,patch)=>call({op:'update',table,id,patch}),remove:(table,id)=>call({op:'remove',table,id})});Object.defineProperty(window,'threadbear',{value:Object.freeze({data:api}),configurable:false,writable:false});})();`;
  return `<base href="about:srcdoc">${FRAME_OFFLINE}<script>${FRAME_GUARD}</script><script>${linkBridge}${DOWNLOAD_BRIDGE}${dataBridge}</script>`;
}

// Sent to the viewer as source. A suggested name must describe a supported
// export, never a path. Generic Blob types still need an allowed extension.
// Save as octet-stream regardless of what the page called the bytes.
export function findDownloadName(name: unknown, type: string, size: number): string | null {
  if (typeof name !== 'string' || name.length > 160 || !Number.isSafeInteger(size) || size < 0 || size > 32 * 1024 * 1024) return null;
  const formats = new Map([
    ['text/plain', 'txt log md csv tsv json har'], ['text/csv', 'csv'], ['text/tab-separated-values', 'tsv'],
    ['text/markdown', 'md'], ['application/json', 'json har'], ['application/pdf', 'pdf'],
    ['image/png', 'png'], ['image/jpeg', 'jpg jpeg'], ['image/gif', 'gif'], ['image/webp', 'webp'],
    ['image/avif', 'avif'], ['audio/mpeg', 'mp3'], ['audio/wav', 'wav'], ['audio/ogg', 'ogg'],
    ['video/mp4', 'mp4'], ['video/webm', 'webm'], ['application/zip', 'zip'], ['application/gzip', 'gz'],
  ]);
  if (type.length > 255) return null;
  const base = type.split(';', 1)[0]!.trim().toLowerCase();
  const generic = !base || base === 'application/octet-stream';
  const extensions = generic ? [...formats.values()].join(' ') : formats.get(base);
  if (!extensions) return null;
  if (!name) return generic ? null : 'download.' + extensions.split(' ')[0];
  const parts = name.split('.');
  const extension = parts.pop()!;
  if (!extensions.split(' ').includes(extension.toLowerCase())) return null;
  if (!parts.length || parts.some((part) => !/^[\p{L}\p{N}_][\p{L}\p{N}\p{M}_ ()+-]*$/u.test(part))) return null;
  if (parts.slice(1).some((part) => /^(exe|bat|cmd|lnk|app|msi|js|sh|html?|scr|vbs|ps1)$/i.test(part.trim()))) return null;
  if (/^(?:con|prn|aux|nul|com[0-9¹²³]|lpt[0-9¹²³]) *\./i.test(name)) return null;
  if (new TextEncoder().encode(name).length > 240) return null;
  return name;
}

export function canQueueDownload(count: number, pendingBytes: number, size: number): boolean {
  return count < 8 && pendingBytes + size <= 64 * 1024 * 1024;
}

export function artifactPage(
  body: Blob | string | { title?: string; html: string } | null,
  extraHeaders?: Record<string, string>,
  title = 'Threadbear page',
  dataConfig?: ArtifactDataConfig,
  preview?: { url: URL; title: string; description: string; image: string },
): Response {
  const content = body && typeof body === 'object' && !(body instanceof Blob) ? body.html : body;
  if (content === null) {
    return new Response('This artifact is unavailable.', { status: 404, headers: { ...missingHeaders, ...extraHeaders } });
  }
  const blob = content instanceof Blob ? content : new Blob([content]);
  if (blob.size > MAX_ARTIFACT_BYTES) return new Response('This artifact is too large.', { status: 413, headers: { ...missingHeaders, ...extraHeaders } });

  const endpoint = dataConfig ? validDataEndpoint(dataConfig.endpoint) : null;
  const activeData = endpoint && dataConfig ? { ...dataConfig, endpoint } : undefined;

  const safeTitle = escapeHtml(body && typeof body === 'object' && !(body instanceof Blob) ? body.title ?? title : title);
  let headerRight = '';
  if (activeData) {
    if (activeData.mode === 'owner') {
      headerRight = '<span class="badge">Owner access</span>';
    } else if (activeData.ownerSignInUrl) {
      headerRight = `<a class="owner-link" href="${escapeHtml(activeData.ownerSignInUrl)}">Owner sign-in</a>`;
    }
  }
  // Plain pages get the whole viewport; the strip only earns its space when it carries data access controls.
  const header = activeData ? `<header><span>${safeTitle}</span>${headerRight}</header>` : '';

  const tags = preview ? previewTags({ ...preview, imageType: 'image/png', width: 1200, height: 630 }, preview.url) : '';
  const head = `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>${safeTitle}</title>${tags}<style>
  :root {color-scheme:light dark;font:14px system-ui} body{margin:0;display:flex;flex-direction:column;height:100dvh} header{padding:8px 12px;border-bottom:1px solid #8885;display:flex;gap:12px;align-items:center;justify-content:space-between} .badge{font-size:12px;opacity:.75;padding:2px 8px;border:1px solid #8885;border-radius:999px} .owner-link{font-size:12px;color:inherit;opacity:.75;text-decoration:none;padding:2px 8px;border:1px solid #8885;border-radius:999px} .owner-link:hover{opacity:1} #link[hidden]{display:none} #destination{overflow-wrap:anywhere} iframe{border:0;flex:1;width:100%;min-height:0} button,a{font:inherit} #link{padding:10px;background:Canvas;border-bottom:1px solid #8885}
    #downloads{position:fixed;bottom:14px;right:14px;width:min(412px,calc(100% - 28px));max-height:47dvh;overflow:auto;box-sizing:border-box;border:1px solid #8886;border-radius:14px;padding:4px 14px;background:Canvas;color:CanvasText;box-shadow:0 15px 45px #0004}
    #downloads:empty{display:none}
    #downloads .file{display:flex;align-items:center;gap:7px;padding:13px 0}
    #downloads .file+.file{border-top:1px solid #8885}
    #downloads span{flex:1;min-width:0;overflow-wrap:anywhere}
    #downloads small{display:block;margin-top:3px;opacity:.78}
    #downloads button{cursor:pointer;border:0;border-radius:8px;padding:8px 11px;background:none;color:inherit}
    #downloads button:hover{box-shadow:inset 0 0 0 1px currentColor}
    #downloads .save{background:#d4e4ff;color:#102542;font-weight:600}
    @media(prefers-color-scheme:dark){#downloads{background:#28292e}}
    @media(max-width:450px){#downloads{inset:auto 0 0;width:100%;border-radius:15px 15px 0 0;font-size:13px;padding-bottom:max(4px,env(safe-area-inset-bottom))}#downloads button{padding:8px}}
  </style></head><body>${header}<div id="link" hidden><span id="destination"></span> <a id="open" target="_blank" rel="noopener noreferrer">Open link</a> <button id="dismiss">Dismiss</button></div><iframe title="Page content" sandbox="allow-scripts allow-forms"></iframe><aside id="downloads" aria-label="Downloads" aria-live="polite"></aside><script>const parts=[];</script>`;

  const bridgeLit = JSON.stringify(buildIframeBridge(activeData)).replace(/</g, '\\u003c');
  const bridgeLimits: DataBridgeLimits = { ...DATA_BRIDGE_LIMITS };
  for (const [k, n] of Object.entries(activeData?.bridgeLimits ?? {})) {
    if (k in bridgeLimits && Number.isFinite(n) && n > 0) bridgeLimits[k as keyof DataBridgeLimits] = n;
  }
  const dataHandler = activeData
    ? `const dataEndpoint=${JSON.stringify(activeData.endpoint).replace(/</g, '\\u003c')};
    const ownerToken=${JSON.stringify(activeData.ownerToken ?? '').replace(/</g, '\\u003c')};
    const L=${JSON.stringify(bridgeLimits)};
    const headers={'Content-Type':'application/json'};
    if(ownerToken)headers.Authorization='Bearer '+ownerToken;
    // DATA_BRIDGE_LIMITS: each document in the frame is a generation; a reset
    // aborts the last one's requests and drops their answers.
    const active=new Set();const queue=[];let gen=0,tokens=L.burst,last=Date.now(),timer=0;
    const reply=(job,ok,status,result,error)=>{if(job.gen===gen)frame.contentWindow?.postMessage({type:'threadbear.artifact.data.result',reqId:job.reqId,ok,status,result,error},'*')};
    const refill=()=>{const now=Date.now();tokens=Math.min(L.burst,tokens+Math.max(0,now-last)*L.perSecond/1000);last=now};
    const pump=()=>{
      refill();
      while(queue.length&&active.size<L.inFlight&&tokens>=1){tokens--;start(queue.shift())}
      if(queue.length&&active.size<L.inFlight&&!timer)timer=setTimeout(()=>{timer=0;pump()},Math.max(1,Math.ceil((1-tokens)*1000/L.perSecond)));
    };
    const start=job=>{
      const ctl=new AbortController();job.ctl=ctl;active.add(job);
      const limit=setTimeout(()=>{job.timedOut=true;ctl.abort()},L.timeoutMs);
      fetch(dataEndpoint,{method:'POST',credentials:'omit',headers,body:job.body,signal:ctl.signal}).then(async res=>{
        let body=null;try{body=await res.json()}catch{}
        if(job.timedOut)throw new Error('timeout');
        const ok=Boolean(res.ok&&body&&body.ok);
        reply(job,ok,res.status,body?.result,body?.error||(ok?undefined:'Request failed'));
      }).catch(()=>{
        reply(job,false,job.timedOut?408:0,undefined,job.timedOut?'The data service took too long. Try again.':'Could not reach Threadbear data service.');
      }).finally(()=>{clearTimeout(limit);if(active.delete(job))pump()});
    };
    // Request ids are the document's own (the helper numbers them after a
    // random prefix), so an answer the old document missed can't settle a
    // new one's call. What a reset drops goes unanswered: the document that
    // asked is gone.
    const dropped=job=>reply(job,false,0,undefined,'Could not reach Threadbear data service.');
    const reset=()=>{gen++;queue.length=0;for(const job of active)job.ctl.abort();active.clear()};
    // Leaving the page stops its requests; each still answers (an error), so
    // a page brought back from the back-forward cache isn't left waiting.
    addEventListener('pagehide',()=>{for(const job of queue.splice(0))dropped(job);for(const job of active)job.ctl.abort()});
    let encoder;
    // Before JSON.stringify: a small message can share one value many times
    // over, which stringify writes out each time. This walks it the same way
    // but stops once it's past the cap, and takes only plain objects, arrays
    // and JSON's own values: true, 'big', or false for anything else.
    const fits=req=>{
      let left=L.maxBytes;
      const walk=(v,depth)=>{
        if(depth>64||left<0)return left<0?'big':false;
        if(v===undefined){left-=1;return true}
        if(v===null||typeof v==='boolean'){left-=String(v).length;return true}
        if(typeof v==='number'){if(!Number.isFinite(v))return false;left-=String(v).length;return true}
        if(typeof v==='string'){left-=v.length+2;return true}
        if(typeof v!=='object')return false;
        if(Array.isArray(v)){left-=2;if(v.length>left)return 'big';for(let i=0;i<v.length;i++){left-=1;const r=walk(v[i],depth+1);if(r!==true)return r}return true}
        if(Object.getPrototypeOf(v)!==Object.prototype)return false;
        left-=2;
        for(const k in v){left-=k.length+4;const r=walk(v[k],depth+1);if(r!==true)return r}
        return true;
      };
      const r=walk(req,0);
      return left<0?'big':r;
    };
    addEventListener('message',e=>{
      if(e.source!==frame.contentWindow)return;
      if(e.data?.type==='threadbear.artifact.data.reset'){reset();return}
      if(e.data?.type!=='threadbear.artifact.data')return;
      const reqId=e.data.reqId;const req=e.data.req;
      if(typeof reqId!=='string'||!reqId||reqId.length>64||!req||typeof req!=='object')return;
      const job={reqId,gen};
      if(queue.length>=L.queue){reply(job,false,429,undefined,'Too many requests from this page at once. Wait for some to finish.');return}
      const size=fits(req);
      if(size==='big'){reply(job,false,413,undefined,'Request is too large.');return}
      let body;if(size)try{body=JSON.stringify(req)}catch{}
      if(typeof body!=='string'){reply(job,false,400,undefined,'Invalid request.');return}
      if(body.length>L.maxBytes||(encoder??=new TextEncoder()).encode(body).length>L.maxBytes){reply(job,false,413,undefined,'Request is too large.');return}
      job.body=body;queue.push(job);pump();
    });`
    : '';

  const finish = `<script>(()=>{
    const frame=document.querySelector('iframe');
    const box=document.getElementById('link');
    const link=document.getElementById('open');
    document.getElementById('dismiss').onclick=()=>{box.hidden=true;link.removeAttribute('href')};
    addEventListener('message',e=>{
      if(e.source!==frame.contentWindow||!box.hidden||e.data?.type!=='threadbear.artifact.open'||typeof e.data.url!=='string'||e.data.url.length>4096)return;
      let url;try{url=new URL(e.data.url)}catch{return}
      if(!['https:','http:'].includes(url.protocol)||url.username||url.password)return;
      document.getElementById('destination').textContent=url.href;
      link.href=url.href;box.hidden=false;
    });
    const downloadName=${findDownloadName.toString()};
    const hasRoom=${canQueueDownload.toString()};
    const tray=document.getElementById('downloads');
    let pendingBytes=0;
    function showDownloadNotice(message){
      const existing=tray.querySelector('.notice span');
      if(existing){existing.textContent=message;return}
      const row=document.createElement('div'),label=document.createElement('span'),dismiss=document.createElement('button');
      row.className='file notice';label.textContent=message;dismiss.textContent='Dismiss';
      dismiss.onclick=()=>row.remove();row.append(label,dismiss);tray.prepend(row);
    }
    addEventListener('message',e=>{
      if(e.source!==frame.contentWindow||e.data?.type!=='threadbear.artifact.download'||!(e.data.blob instanceof Blob))return;
      const blob=e.data.blob;
      const name=downloadName(e.data.name,blob.type,blob.size);
      if(!name)return showDownloadNotice('Cannot save this file. Check its name, format and size (up to 32 MiB).');
      if(!hasRoom(tray.querySelectorAll('.save').length,pendingBytes,blob.size))
        return showDownloadNotice('Downloads full. Save or dismiss a file and try again.');
      pendingBytes+=blob.size;
      const row=document.createElement('div'),label=document.createElement('span');
      const title=document.createElement('bdi'),size=document.createElement('small');
      title.textContent=name;
      size.textContent=blob.size>=1048576?(blob.size/1048576).toFixed(1)+' MiB':blob.size>=1024?Math.ceil(blob.size/1024)+' KiB':blob.size+' B';
      row.className='file';label.append(title,size);
      row.setAttribute('role','group');row.setAttribute('aria-label',name);
      const save=document.createElement('button'),dismiss=document.createElement('button');
      save.className='save';save.textContent='Save';dismiss.className='dismiss';dismiss.textContent='Dismiss';
      const removeFile=()=>{
        if(!row.isConnected)return;
        pendingBytes-=blob.size;row.remove();
      };
      dismiss.onclick=removeFile;
      save.onclick=event=>{
        if(!event.isTrusted||!row.isConnected)return;
        removeFile();
        const a=document.createElement('a');
        a.href=URL.createObjectURL(new Blob([blob],{type:'application/octet-stream'}));
        a.download=name;a.click();
        setTimeout(()=>URL.revokeObjectURL(a.href),60000);
      };
      row.append(label,save,dismiss);
      // Insert above earlier offers so the bottom row stays put.
      const notice=tray.querySelector('.notice');
      if(notice)notice.after(row);else tray.prepend(row);
    });
    const hasSecret=h=>{try{const p=new URLSearchParams(h.replace(/^#/,''));for(const k of p.keys()){const l=k.toLowerCase();if(l==='code'||l==='token')return true;}}catch{}return /(?:^|[#&])(?:code|token)=/i.test(h)};
    const fragment=()=>{const at=location.href.indexOf('#');if(at===-1)return '';const h=location.href.slice(at);return hasSecret(h)?'':h};
    const same=(a,b)=>a===b||(a===''&&b==='#')||(a==='#'&&b==='');
    let loaded=false,seq=0;
    const send=initial=>frame.contentWindow?.postMessage({type:'threadbear.artifact.fragment',hash:fragment(),seq:++seq,initial},'*');
    frame.addEventListener('load',()=>{loaded=true;send(true)});
    addEventListener('hashchange',()=>send(false));
    addEventListener('message',e=>{
      // Before load the page may still be setting up a hash of its own; the link's wins.
      if(!loaded||e.source!==frame.contentWindow||e.data?.type!=='threadbear.artifact.hash'||e.data.seq!==seq)return;
      const hash=e.data.hash;
      if(typeof hash!=='string'||(hash&&hash[0]!=='#')||hash.length>20000||same(hash,fragment()))return;
      // Safari refuses after about 100 a minute; the address bar then just lags.
      try{history.replaceState(history.state,'',hash||location.pathname+location.search)}catch{}
    });
    ${dataHandler}
    const decoder=new TextDecoder();let html='';
    for(const part of parts)html+=decoder.decode(Uint8Array.from(atob(part),c=>c.charCodeAt(0)),{stream:true});
    html=(html+decoder.decode()).replace(/shadowrootmode/gi,${JSON.stringify(DSD_OFF)});parts.length=0;
    const literal=value=>()=>JSON.stringify(value).replace(/</g,'\\\\u003c');
    const bridge=${bridgeLit}.replace(${JSON.stringify(FIRST_HASH)},literal(fragment())).replace(${JSON.stringify(VIEWER_URL)},literal(location.href.split('#')[0]));
    const doctypeEnd=${leadingDoctypeEnd.toString()};
    const inject=(h,b)=>{const at=doctypeEnd(h);return h.slice(0,at)+b+h.slice(at)};
    frame.srcdoc=inject(html,bridge);
  })();</script></body></html>`;

  const encoder = new TextEncoder();
  const reader = blob.stream().getReader();
  let cancelled = false;
  let released = false;
  const release = () => { if (!released) { reader.releaseLock(); released = true; } };
  const stream = new ReadableStream<Uint8Array>({
    start(controller) { controller.enqueue(encoder.encode(head)); },
    async pull(controller) {
      try {
        const { done, value } = await reader.read();
        if (cancelled) return;
        if (done) {
          release();
          controller.enqueue(encoder.encode(finish));
          controller.close();
          return;
        }
        for (let at = 0; at < value.length; at += 16_384) {
          const encoded = btoa(String.fromCharCode(...value.subarray(at, at + 16_384)));
          controller.enqueue(encoder.encode(`<script>parts.push("${encoded}")</script>`));
        }
      } catch (error) { if (!cancelled) { release(); controller.error(error); } }
    },
    async cancel(reason) {
      cancelled = true;
      if (!released) { try { await reader.cancel(reason); } finally { release(); } }
    },
  });
  return new Response(stream, {
    status: 200,
    headers: {
      ...baseHeaders,
      'Content-Security-Policy': artifactCsp(activeData?.endpoint),
      'Content-Type': 'text/html; charset=utf-8',
      ...extraHeaders,
    },
  });
}

// Shown on GET /a/<slug> when an artifact is private (or ?owner=1 is requested)
// and the request didn't carry a valid one-use ticket cookie. Runs on
// Threadbear's origin with a strict nonce CSP and ZERO authored HTML, checks
// localStorage for this browser's Threadbear token, trades it for a one-use
// HttpOnly cookie via POST /a/auth, and reloads the clean URL.
export function privateArtifactGate(
  slug: string,
  extraHeaders?: Record<string, string>,
  opts?: { publicFallbackUrl?: string },
): Response {
  const nonce = btoa(String.fromCharCode(...crypto.getRandomValues(new Uint8Array(16))));
  const safeSlug = escapeHtml(slug);
  const fallback = opts?.publicFallbackUrl ?? null;
  const requestPath = `${ARTIFACT_PATH}${slug}${ARTIFACT_ACCESS_REQUEST_SUFFIX}`;
  const statusPath = `${ARTIFACT_PATH}${slug}${ARTIFACT_ACCESS_STATUS_SUFFIX}`;
  const policy = [
    "default-src 'none'",
    `script-src 'nonce-${nonce}'`,
    "style-src 'unsafe-inline'",
    "connect-src 'self'",
    "base-uri 'none'",
    "form-action 'none'",
    "frame-ancestors 'none'",
  ].join('; ');
  const script = `(() => {
  const slug = ${JSON.stringify(slug)};
  const fallbackUrl = ${JSON.stringify(fallback)};
  const requestPath = ${JSON.stringify(requestPath)};
  const statusPath = ${JSON.stringify(statusPath)};
  const signInUrl = 'threadbear://sign-in?page=' + slug + (fallbackUrl ? '&owner=1' : '');
  const titleEl = document.getElementById('title');
  const noteEl = document.getElementById('note');
  const actionsEl = document.getElementById('actions');
  const actionEl = document.getElementById('action');
  const secondaryEl = document.getElementById('secondary');
  const reqForm = document.getElementById('req-form');
  const reqName = document.getElementById('req-name');
  const reqSubmit = document.getElementById('req-submit');
  const reqError = document.getElementById('req-error');
  const reqWait = document.getElementById('req-wait');
  const ownerFooter = document.getElementById('owner-footer');
  const ownerSignIn = document.getElementById('owner-signin');
  const otherBtn = document.getElementById('other');
  const otherPrimaryBtn = document.getElementById('other-primary');
  const helpEl = document.getElementById('help');
  const toggleHelp = (btn) => {
    helpEl.hidden = !helpEl.hidden;
    otherBtn.setAttribute('aria-expanded', String(!helpEl.hidden));
    otherPrimaryBtn.setAttribute('aria-expanded', String(!helpEl.hidden));
    if (btn) btn.setAttribute('aria-expanded', String(!helpEl.hidden));
  };
  otherBtn.addEventListener('click', () => toggleHelp(otherBtn));
  otherPrimaryBtn.addEventListener('click', () => toggleHelp(otherPrimaryBtn));
  ownerSignIn.href = signInUrl;
  let pollTimer = null;
  let pollUntil = 0;
  const stopPolling = () => {
    if (pollTimer !== null) { clearInterval(pollTimer); pollTimer = null; }
  };
  const show = (title, note, linkLabel, linkHref, showOther) => {
    stopPolling();
    titleEl.textContent = title;
    noteEl.textContent = note;
    reqForm.hidden = true;
    reqError.hidden = true;
    reqWait.hidden = true;
    ownerFooter.hidden = true;
    if (linkLabel && linkHref) {
      actionEl.textContent = linkLabel;
      actionEl.href = linkHref;
      actionEl.hidden = false;
    } else {
      actionEl.hidden = true;
    }
    if (fallbackUrl) {
      secondaryEl.href = fallbackUrl;
      secondaryEl.hidden = false;
    } else {
      secondaryEl.hidden = true;
    }
    otherPrimaryBtn.hidden = !showOther;
    actionsEl.hidden = actionEl.hidden && secondaryEl.hidden && otherPrimaryBtn.hidden;
    if (!showOther) {
      helpEl.hidden = true;
      otherBtn.setAttribute('aria-expanded', 'false');
      otherPrimaryBtn.setAttribute('aria-expanded', 'false');
    }
  };
  const showRequestGate = (note) => {
    stopPolling();
    titleEl.textContent = 'This page is private';
    noteEl.textContent = note;
    actionsEl.hidden = true;
    reqWait.hidden = true;
    reqError.hidden = true;
    reqForm.hidden = false;
    reqName.disabled = false;
    reqSubmit.disabled = false;
    reqSubmit.textContent = 'Request access';
    ownerFooter.hidden = false;
  };
  const checkPublic = (finalCheck = false) => {
    const expired = Date.now() > pollUntil;
    if (!finalCheck && document.visibilityState === 'hidden') return;
    fetch(statusPath, { credentials: 'omit', cache: 'no-store' })
      .then((res) => {
        if (res.status === 404) {
          stopPolling();
          show('This page is unavailable', 'It may have been removed by its owner.', 'Open Threadbear', '/', false);
          return null;
        }
        return res.ok ? res.json() : null;
      })
      .then((body) => {
        if (body && body.public === true) {
          stopPolling();
          location.reload();
          return;
        }
        if (expired) {
          stopPolling();
          show('Still waiting', 'The owner has not made this page public yet.', 'Reload', location.href, false);
        }
      })
      .catch(() => {
        if (expired) {
          stopPolling();
          show('Still waiting', 'The owner has not made this page public yet.', 'Reload', location.href, false);
        }
      });
  };
  const startWaiting = (who) => {
    titleEl.textContent = 'Request sent';
    noteEl.textContent = who ? 'Asked as ' + who + '.' : 'Waiting for the owner.';
    reqForm.hidden = true;
    reqError.hidden = true;
    actionsEl.hidden = true;
    reqWait.hidden = false;
    ownerFooter.hidden = false;
    stopPolling();
    pollUntil = Date.now() + 15 * 60 * 1000;
    pollTimer = setInterval(() => checkPublic(false), 3000);
  };
  document.addEventListener('visibilitychange', () => {
    if (pollTimer !== null && document.visibilityState === 'visible') checkPublic(true);
  });
  let sending = false;
  reqForm.addEventListener('submit', (e) => {
    e.preventDefault();
    if (sending) return;
    sending = true;
    reqError.hidden = true;
    const who = (reqName.value || '').trim().slice(0, ${ARTIFACT_REQUESTER_NAME_MAX});
    reqName.disabled = true;
    reqSubmit.disabled = true;
    reqSubmit.textContent = 'Sending…';
    fetch(requestPath, {
      method: 'POST',
      credentials: 'omit',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(who ? { name: who } : {}),
    }).then(async (res) => {
      sending = false;
      let body = null;
      try { body = await res.json(); } catch {}
      if (res.ok && body && body.ok) {
        if (body.status === 'public') {
          location.reload();
          return;
        }
        startWaiting(who);
        return;
      }
      if (res.status === 404) {
        show('This page is unavailable', 'It may have been removed by its owner.', 'Open Threadbear', '/', false);
        return;
      }
      reqName.disabled = false;
      reqSubmit.disabled = false;
      reqSubmit.textContent = 'Request access';
      reqError.textContent = (body && body.error) || 'Could not send request. Try again.';
      reqError.hidden = false;
    }).catch(() => {
      sending = false;
      reqName.disabled = false;
      reqSubmit.disabled = false;
      reqSubmit.textContent = 'Request access';
      reqError.textContent = 'Check your connection and try again.';
      reqError.hidden = false;
    });
  });
  let checking = false;
  let retry = false;
  const tryAuth = () => {
    if (checking) return;
    retry = false;
    let token = '';
    try { token = localStorage.getItem('threadbear.token') || ''; } catch {}
    if (!token) {
      if (fallbackUrl) {
        show(
          'Owner sign-in required',
          'Sign in to Threadbear in this browser for owner access, or return to the public page.',
          'Sign in with Threadbear',
          signInUrl,
          true,
        );
      } else {
        showRequestGate('Ask the owner to make it viewable.');
      }
      return;
    }
    const probeName = 'tb_a_probe';
    document.cookie = probeName + '=1; Path=/a/' + slug + '; SameSite=Lax';
    const cookiesWork = document.cookie.split(';').some((c) => c.trim() === probeName + '=1');
    document.cookie = probeName + '=; Path=/a/' + slug + '; SameSite=Lax; Max-Age=0';
    if (!cookiesWork) {
      show('Cookies are needed', 'Enable cookies for this site in your browser to view private Threadbear pages.', 'Try again', location.href, false);
      return;
    }
    const loopKey = 'tb_a_loop:' + slug;
    try {
      const raw = JSON.parse(sessionStorage.getItem(loopKey) || 'null');
      const now = Date.now();
      const recent = raw && typeof raw.at === 'number' && now - raw.at < 3000 ? Number(raw.count || 0) : 0;
      if (recent >= 4) {
        sessionStorage.removeItem(loopKey);
        show('Cookies are needed', 'Your browser did not send the sign-in cookie. Enable cookies for this site and try again.', 'Try again', location.href, false);
        return;
      }
      sessionStorage.setItem(loopKey, JSON.stringify({ at: now, count: recent + 1 }));
    } catch {}
    checking = true;
    fetch(${JSON.stringify(ARTIFACT_AUTH_PATH)}, {
      method: 'POST',
      credentials: 'same-origin',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + token },
      body: JSON.stringify({ slug }),
    }).then((res) => {
      checking = false;
      if (res.status === 204) {
        location.reload();
        return;
      }
      let currentToken = '';
      try { currentToken = localStorage.getItem('threadbear.token') || ''; } catch {}
      if (retry || (currentToken && currentToken !== token)) {
        retry = false;
        tryAuth();
        return;
      }
      if (res.status === 401 || res.status === 403) {
        if (res.status === 401) {
          try {
            if (localStorage.getItem('threadbear.token') === token) localStorage.removeItem('threadbear.token');
          } catch {}
        }
        if (fallbackUrl) {
          show('Sign in to Threadbear', 'Your sign-in on this browser has expired.', 'Sign in with Threadbear', signInUrl, true);
        } else {
          showRequestGate('Ask the owner to make it viewable, or sign in again below.');
        }
        return;
      }
      if (res.status === 404) {
        show('This page is unavailable', 'It may have been removed by its owner.', 'Open Threadbear', '/', false);
        return;
      }
      if (res.status === 429) {
        // Not a cookie problem: Try again shouldn't count toward that message.
        try { sessionStorage.removeItem(loopKey); } catch {}
        const mins = Math.max(1, Math.ceil(Number(res.headers.get('Retry-After') || 60) / 60));
        const wait = mins === 1 ? 'a minute' : mins <= 60 ? mins + ' minutes' : Math.ceil(mins / 60) === 1 ? 'an hour' : Math.ceil(mins / 60) + ' hours';
        // Without the fragment, so the link loads the page again rather than jumping within it.
        show('Too many sign-ins', 'This page was opened too many times in a short while. Try again in ' + wait + '.', 'Try again', location.href.split('#')[0], false);
        return;
      }
      show('Could not open this page', 'Something went wrong while checking access. Try reloading.', 'Try again', location.href, false);
    }).catch(() => {
      checking = false;
      if (retry) {
        retry = false;
        tryAuth();
        return;
      }
      show('Could not open this page', 'Check your connection and try reloading.', 'Try again', location.href, false);
    });
  };
  addEventListener('storage', (e) => {
    if (e.key === 'threadbear.token' && e.newValue) {
      if (checking) retry = true;
      else tryAuth();
    }
  });
  tryAuth();
})();`;
  return new Response(`<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${fallback ? 'Owner sign-in' : 'Private page'} · Threadbear</title>
<style>
  * { box-sizing: border-box; }
  :root { color-scheme: light dark; font-family: -apple-system, BlinkMacSystemFont, "Helvetica Neue", sans-serif; }
  body { margin: 0; min-height: 100vh; display: grid; place-items: center; padding: 24px; background: #f6f5f1; color: #191d25; }
  .card { max-width: 420px; width: 100%; padding: 24px; border-radius: 14px; background: #fff; border: 1px solid #d7d9dc; }
  h1 { margin: 0 0 8px; font-size: 18px; font-weight: 650; }
  p { margin: 0; font-size: 14px; line-height: 1.5; color: #545b69; }
  .actions { display: flex; gap: 10px; flex-wrap: wrap; align-items: center; margin-top: 16px; }
  .btn, a.primary { display: inline-block; height: 36px; line-height: 36px; padding: 0 14px; border-radius: 8px; background: #2d6cdf; color: #fff; text-decoration: none; font: inherit; font-size: 14px; font-weight: 600; border: 0; cursor: pointer; white-space: nowrap; }
  .btn:hover, a.primary:hover { background: #3776e8; }
  .btn:disabled { opacity: .6; cursor: default; }
  a.secondary { display: inline-block; height: 36px; line-height: 34px; padding: 0 14px; border-radius: 8px; background: transparent; color: #191d25; border: 1px solid #d7d9dc; text-decoration: none; font-size: 14px; font-weight: 600; }
  .form { display: flex; gap: 8px; margin-top: 16px; }
  input { flex: 1; min-width: 0; height: 36px; padding: 0 11px; border-radius: 8px; border: 1px solid #d0d3d8; background: #f9f9fa; color: #191d25; font: inherit; font-size: 14px; outline: none; }
  input:focus { border-color: #2d6cdf; }
  input:disabled { opacity: .6; }
  .err { margin-top: 10px; font-size: 13px; color: #c43d3d; }
  .wait { display: flex; align-items: center; gap: 10px; margin-top: 16px; padding: 11px 13px; border-radius: 9px; background: #f3f4f6; border: 1px solid #e1e3e8; font-size: 13.5px; color: #3d434f; }
  .spin { width: 14px; height: 14px; border: 2px solid #cbd0d8; border-top-color: #2d6cdf; border-radius: 50%; animation: tbspin .9s linear infinite; flex: none; }
  @keyframes tbspin { to { transform: rotate(360deg); } }
  .footer { margin-top: 18px; padding-top: 14px; border-top: 1px solid #e6e7ea; display: flex; align-items: center; gap: 14px; flex-wrap: wrap; font-size: 13px; color: #6b7280; }
  .link, .ghost { font: inherit; font-size: 13px; font-weight: 500; padding: 0; border: 0; background: none; color: #545b69; cursor: pointer; text-decoration: none; }
  .ghost { padding: 8px 6px; }
  .link:hover, .ghost:hover { color: #191d25; }
  .help { margin-top: 14px; padding-top: 14px; border-top: 1px solid #e6e7ea; font-size: 13px; line-height: 1.5; color: #545b69; }
  .help strong { color: #191d25; font-weight: 600; }
  [hidden] { display: none !important; }
  /* After the light rules, so the dark ones win in dark mode. */
  @media (prefers-color-scheme: dark) {
    body { background: #16181a; color: #eff1ee; }
    .card { background: #202326; border-color: #32373c; }
    p, .help { color: #a7afb8; }
    a.secondary { color: #eff1ee; border-color: #32373c; }
    input { border-color: #353b42; background: #16181a; color: #eff1ee; }
    input::placeholder { color: #717b86; }
    .err { color: #f08a8a; }
    .wait { background: #181b1e; border-color: #2d3238; color: #c7ced6; }
    .spin { border-color: #394048; border-top-color: #2d6cdf; }
    .footer { border-top-color: #2c3035; color: #8c96a2; }
    .link, .ghost { color: #96a0ac; }
    .link:hover, .ghost:hover { color: #eff1ee; }
    .help { border-top-color: #2c3035; }
    .help strong { color: #eff1ee; }
  }
</style>
</head>
<body data-slug="${safeSlug}">
  <main class="card">
    <h1 id="title">${fallback ? 'Checking owner access…' : 'Opening private page…'}</h1>
    <p id="note">Checking your Threadbear sign-in in this browser.</p>
    <form id="req-form" class="form" hidden>
      <input id="req-name" type="text" placeholder="Your name (optional)" maxlength="${ARTIFACT_REQUESTER_NAME_MAX}" autocomplete="name">
      <button id="req-submit" type="submit" class="btn">Request access</button>
    </form>
    <p id="req-error" class="err" hidden></p>
    <div id="req-wait" class="wait" hidden>
      <span class="spin"></span>
      <span>This page opens automatically once it’s made public.</span>
    </div>
    <div id="actions" class="actions" hidden>
      <a id="action" class="primary" href="/" hidden>Sign in with Threadbear</a>
      <a id="secondary" class="secondary" href="/" hidden>Back to public page</a>
      <button id="other-primary" type="button" class="ghost" aria-expanded="false" hidden>Other browser?</button>
    </div>
    <div id="owner-footer" class="footer" hidden>
      <span>Owner?</span>
      <a id="owner-signin" class="link" href="/">Sign in with Threadbear</a>
      <button id="other" type="button" class="link" aria-expanded="false">Other browser?</button>
    </div>
    <div id="help" class="help" hidden>Open <strong>Threadbear › Settings › Phone &amp; browser</strong> on your Mac, or click <strong>Copy link</strong> in the approval dialog and paste it here.</div>
  </main>
  <script nonce="${nonce}">${script}</script>
</body>
</html>`, {
    status: 200,
    headers: {
      ...baseHeaders,
      'Content-Security-Policy': policy,
      'Content-Type': 'text/html; charset=utf-8',
      ...extraHeaders,
    },
  });
}
