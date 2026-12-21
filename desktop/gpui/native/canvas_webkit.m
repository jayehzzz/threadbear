// Sealed macOS WKWebView host for the shared HTML comparison canvas.
//
// Security model (mirrors app/Sources/Threadbear/Views/PreviewSandbox.swift,
// LocalPreviewSchemeHandler.swift and ios/Threadbear/LivePageView.swift, plus
// Codex cross-lab review hardening):
// - Non-persistent WKWebsiteDataStore (zero cookies/cache/storage on disk).
// - Dead CONNECT proxy (127.0.0.1:9) on the store (macOS 14+), stopping DNS
//   and network connections before navigation or rule lists even run.
// - WebRTC AND DNS prefetching disabled via private WKPreferences switches
//   (_setPeerConnectionEnabled: and _setDNSPrefetchingEnabled:, fail-closed),
//   and MediaRecorder and WebCodecs (_setEnabled:forFeature:).
// - WKContentRuleList blocking every URL except tb-canvas:, tb-card:, about:,
//   data:, and blob: — compiled and attached before the canvas ever loads.
// - Main frame locked to tb-canvas://<sessionToken>/index.html; subframes
//   locked to tb-card: (and about:blank/srcdoc), with sandbox="allow-scripts"
//   on every HTML option iframe.
// - WKScriptMessageHandler registered ONLY in WKContentWorld.defaultClientWorld
//   (invisible to untrusted pageWorld in every frame), relayed solely by a
//   forMainFrameOnly script checking `e.source === window`, and verified again
//   natively against `frame.isMainFrame && tb-canvas://<sessionToken>`.
// - Subframe-only user scripts (in .defaultClientWorld and .pageWorld) block
//   external links, clipboard read/write/paste, drag-out, context menus, file
//   pickers, printing, share sheets, WebRTC and media encoder APIs inside
//   untrusted cards.
// - Native context menus are emptied on the WebView (blocks Copy Link / Share
//   pasteboard bypasses), and native edit forwarding excludes copy/cut/paste.
// - Scheme serving is concurrency- and queue-bounded (max 4 active, max 32
//   queued) with thread-safe early cancellation checks before disk I/O.
// - Cards run within a budget the app holds (card_watch.rs): the pane's page
//   is asked every second which cards are running and how long its main
//   thread was held up (tb_canvas_ping), whether it can be seen
//   (tb_canvas_visible), its processes' processor, memory and graphics
//   chip use read (tb_canvas_usage), and a frozen or
//   over-budget process killed (tb_canvas_stop); any ending of the process
//   is told to the app, which holds the cards to blame and only then loads
//   the pane again (tb_canvas_reload). A guard in every card frame
//   (card_workers.js, handed over by the app) caps its workers.
#import <AppKit/AppKit.h>
#import <Foundation/Foundation.h>
#import <IOKit/IOKitLib.h>
#import <Network/Network.h>
#import <WebKit/WebKit.h>
#import <objc/message.h>
#import <os/lock.h>
#include <libproc.h>
#include <mach/mach_time.h>
#include <math.h>
#include <signal.h>
#include <stdatomic.h>
#include <stdbool.h>
#include <stdint.h>
#include <string.h>

typedef struct {
  int32_t status;
  const char *mime;
  const char *csp;
  const char *extra_headers;
  const uint8_t *bytes;
  size_t length;
  int64_t range_start;
  int64_t range_end;
  int64_t total_length;
  void (*free_fn)(void *);
  void *free_ctx;
} TBCanvasResponse;

extern void tb_canvas_serve(
    uint64_t instance_id,
    const char *url,
    const char *range_header,
    bool is_canvas_scheme,
    TBCanvasResponse *out);

extern void tb_canvas_on_message(uint64_t instance_id, const char *json);
extern void tb_canvas_on_focus(uint64_t instance_id, bool focused);
extern void tb_canvas_on_pong(uint64_t instance_id, uint64_t seq, const char *live, int64_t blocked_ms);
extern void tb_canvas_on_terminated(uint64_t instance_id, int32_t reason);

// The watchdog's ask, in the client world (the pane's page and its cards
// can't reach it): the tokens of the cards the pane is running, then `|` and
// how many milliseconds its main thread was held up since the last ask. A
// beat every 50 ms, started by the first ask, counts each time it's late by
// more than 25 ms (a script holding the thread), up to five seconds at a
// time (a longer hold is the ask's own wait), so a page that freezes in
// bursts is measured whenever the watchdog asks. Only while WebKit has the
// page in sight: out of it, WebKit holds its timers back, so the beat starts
// again from when it's back.
static NSString *const TBCanvasPing =
    @"(() => {"
     "  const seen = () => document.visibilityState === 'visible';"
     "  let beat = window.__tbBeat;"
     "  if (!beat) {"
     "    beat = window.__tbBeat = { held: 0, next: performance.now() + 50, seen: seen() };"
     "    const tick = () => {"
     "      const now = performance.now();"
     "      const late = now - beat.next;"
     "      const was = beat.seen;"
     "      beat.seen = seen();"
     "      if (late > 25 && was && beat.seen) beat.held += Math.min(late, 5000);"
     "      beat.next = now + 50;"
     "      setTimeout(tick, 50);"
     "    };"
     "    setTimeout(tick, 50);"
     "    document.addEventListener('visibilitychange', () => {"
     "      beat.seen = seen();"
     "      beat.next = performance.now() + 50;"
     "    });"
     "  }"
     "  const now = performance.now();"
     "  const late = now - beat.next;"
     "  if (late > 25) {"
     "    if (beat.seen && seen()) beat.held += Math.min(late, 5000);"
     "    beat.next = now;"
     "  }"
     "  beat.seen = seen();"
     "  const held = Math.round(beat.held);"
     "  beat.held = 0;"
     "  const out = [];"
     "  for (const f of document.querySelectorAll('iframe')) {"
     "    const src = f.getAttribute('src') || '';"
     "    if (src.startsWith('tb-card://')) out.push(src.slice(10).split('/')[0]);"
     "  }"
     "  return out.join(' ') + '|' + held;"
     "})()";

static const int32_t TBMaxPendingSchemeTasks = 32;
static const long TBMaxConcurrentSchemeServes = 4;

// Main-frame-only bridge relay in .defaultClientWorld: pageWorld never gets
// window.webkit.messageHandlers in any frame. Subframe postMessage calls have
// e.source !== window and are dropped in JS with zero IPC allocation.
static NSString *const TBMainFrameBridgeRelay =
    @"(() => {"
     "  if (window.top !== window) return;"
     "  const prefix = '__tb_canvas__:';"
     "  window.addEventListener('message', (e) => {"
     "    if (e.source !== window || typeof e.data !== 'string') return;"
     "    if (!e.data.startsWith(prefix)) return;"
     "    const payload = e.data.slice(prefix.length);"
     "    if (payload.length > 0 && payload.length <= 2 * 1024 * 1024) {"
     "      window.webkit.messageHandlers.threadbear.postMessage(payload);"
     "    }"
     "  });"
     "})();";

// Subframe-only guard in .defaultClientWorld (untrusted page scripts cannot reach it):
// stops link navigation out of tb-card:, drag-out, copy/cut/paste, context menus, and file inputs,
// keeps card-boundary overscroll chaining into the review pane (so wheel and trackpad scrolling
// over an HTML option card isn't trapped), draws usable scrollbars inside scaled card iframes,
// and reports scrollability for card frame tracking.
static NSString *const TBSubframeClientGuard =
    @"(() => {"
     "  if (window.top === window) return;"
     "  const own = 'tb-card:';"
     "  addEventListener('click', (e) => {"
     "    const t = e.target;"
     "    if (t && t.closest && t.closest('input[type=file i]')) {"
     "      e.preventDefault(); e.stopImmediatePropagation(); return;"
     "    }"
     "    for (const node of e.composedPath()) {"
     "      if (!node || !node.getAttribute) continue;"
     "      const name = (node.localName || '').toLowerCase();"
     "      if (name !== 'a' && name !== 'area') continue;"
     "      const href = node.getAttribute('href') ?? node.getAttributeNS('http://www.w3.org/1999/xlink', 'href');"
     "      if (href == null) return;"
     "      let proto = '';"
     "      try { proto = new URL(href, document.baseURI).protocol; } catch (_) {}"
     "      if (proto !== own) e.preventDefault();"
     "      return;"
     "    }"
     "    const at = (e.target && e.target.localName || '').toLowerCase();"
     "    if (at.includes('-')) e.preventDefault();"
     "  }, true);"
     "  addEventListener('submit', (e) => { e.preventDefault(); e.stopImmediatePropagation(); }, true);"
     "  for (const type of ['dragstart', 'copy', 'cut', 'paste', 'contextmenu']) {"
     "    addEventListener(type, (e) => { e.preventDefault(); e.stopImmediatePropagation(); }, true);"
     "  }"
     "  const isDirectCard = (window.parent === window.top);"
     "  let lastScrollable = null, timer = 0, styled = false;"
     "  const ensureCardStyles = () => {"
     "    if (styled) return;"
     "    const host = document.head || document.documentElement;"
     "    if (!host) return;"
     "    styled = true;"
     // In the review pane (plain vertical scrolling), direct card iframes must chain
     // unconsumed wheel and trackpad scroll out to the pane. The old pan/zoom
     // comparison board injected `overscroll-behavior: contain !important` here,
     // which made WebKit swallow vertical wheel events over any horizontally or
     // vertically overflowing HTML card (Mike, 16 Dec 2026). Forcing `auto` on
     // html/body also keeps cards that copy app-shell `overscroll-behavior: none`
     // CSS from trapping the pane's scroll, without altering nested sub-iframes.
     "    if (isDirectCard) {"
     "      const s = document.createElement('style');"
     "      s.textContent = 'html,body{overscroll-behavior:auto!important;}';"
     "      host.appendChild(s);"
     "    }"
     // WebKit's own scrollers draw a track but no thumb inside scaled card
     // iframes (Mike, 1 Dec 2026), so draw one in the page. Always: overlay
     // scrollers (Mike's Mac) come out just as broken, a white track with no
     // handle, so leaving them be wasn't the fix (1 Dec). Put first, so a card's
     // own scrollbar styles still win.
     "    const bar = document.createElement('style');"
     "    bar.textContent = '::-webkit-scrollbar{width:10px;height:10px;background:transparent}'"
     "      + '::-webkit-scrollbar-thumb{background:rgba(140,140,150,.6);border-radius:5px;border:2px solid transparent;background-clip:content-box}'"
     "      + '::-webkit-scrollbar-thumb:hover{background-color:rgba(170,170,180,.85)}'"
     "      + '::-webkit-scrollbar-track,::-webkit-scrollbar-corner{background:transparent}';"
     "    host.insertBefore(bar, host.firstChild);"
     "  };"
     "  const isScrollStyle = (v) => v === 'auto' || v === 'scroll' || v === 'overlay';"
     // Which ways the card can scroll: 1 up and down, 2 sideways. A page a
     // little wider than its card scrolls only sideways, and an up-and-down
     // wheel there must zoom the board, not vanish into it (1 Dec 2026).
     "  const canScroll = () => {"
     "  let ways = 0;"
     "    const root = document.scrollingElement || document.documentElement;"
     "    const body = document.body;"
     "    if (root) {"
     "      const rs = getComputedStyle(root);"
     "      const bs = body ? getComputedStyle(body) : null;"
     // The page's own overflow is html's, or body's when html leaves it visible both ways.
     "      const fromBody = bs && rs.overflowX === 'visible' && rs.overflowY === 'visible';"
     "      const oy = fromBody ? bs.overflowY : rs.overflowY;"
     "      const ox = fromBody ? bs.overflowX : rs.overflowX;"
     "      if (oy !== 'hidden' && oy !== 'clip' && root.scrollHeight > root.clientHeight + 2) ways |= 1;"
     "      if (ox !== 'hidden' && ox !== 'clip' && root.scrollWidth > root.clientWidth + 2) ways |= 2;"
     "    }"
     "    if (body) {"
     "      const bs = getComputedStyle(body);"
     "      if (isScrollStyle(bs.overflowY) && body.scrollHeight > body.clientHeight + 2) ways |= 1;"
     "      if (isScrollStyle(bs.overflowX) && body.scrollWidth > body.clientWidth + 2) ways |= 2;"
     "    }"
     "    const all = body ? body.getElementsByTagName('*') : [];"
     "    const cap = Math.min(all.length, 2000);"
     "    for (let i = 0; i < cap && ways !== 3; i++) {"
     "      const el = all[i];"
     "      if (el.scrollHeight <= el.clientHeight + 2 && el.scrollWidth <= el.clientWidth + 2) continue;"
     "      const cs = getComputedStyle(el);"
     "      if (isScrollStyle(cs.overflowY) && el.scrollHeight > el.clientHeight + 2) ways |= 1;"
     "      if (isScrollStyle(cs.overflowX) && el.scrollWidth > el.clientWidth + 2) ways |= 2;"
     "    }"
     "    return ways;"
     "  };"
     "  const report = () => {"
     "    timer = 0;"
     "    ensureCardStyles();"
     "    if (!isDirectCard) return;"
     "    const now = canScroll();"
     "    if (now === lastScrollable) return;"
     "    lastScrollable = now;"
     "    try { window.webkit.messageHandlers.tbCardScroll.postMessage(now); } catch (_) {}"
     "  };"
     "  const schedule = () => { if (!timer) timer = setTimeout(report, 120); };"
     "  addEventListener('DOMContentLoaded', () => {"
     "    report();"
     "    if (!isDirectCard) return;"
     "    if (typeof ResizeObserver === 'function' && document.documentElement) {"
     "      new ResizeObserver(schedule).observe(document.documentElement);"
     "    }"
     "    if (typeof MutationObserver === 'function' && document.body) {"
     "      new MutationObserver(schedule).observe(document.body, { childList: true, subtree: true, characterData: true, attributes: true, attributeFilter: ['style', 'class'] });"
     "    }"
     "  }, { once: true });"
     "  addEventListener('load', report, { once: true });"
     "})();";

// Subframe-only guard in .pageWorld (runs before the card's own scripts):
// locks down Clipboard API, execCommand('copy'/'cut'/'paste'), print, share, file pickers, WebRTC,
// the video and audio encoders (MediaRecorder, WebCodecs; also off in the web view's settings), and
// speech (spoken by the app's own process, outside the budget card_watch.rs holds).
static NSString *const TBSubframePageGuard =
    @"(() => {"
     "  if (window.top === window) return;"
     "  const lock = (o, k, v) => { try { Object.defineProperty(o, k, { value: v, writable: false, configurable: false }); } catch (_) {} };"
     "  const no = () => Promise.reject(new DOMException('Not allowed here', 'NotAllowedError'));"
     "  try { delete Navigator.prototype.clipboard; } catch (_) {}"
     "  try { Object.defineProperty(Navigator.prototype, 'clipboard', { get: () => undefined, configurable: false }); } catch (_) {}"
     "  const exec = Document.prototype.execCommand;"
     "  const apply = Reflect.apply, toStr = String, lower = String.prototype.toLowerCase;"
     "  lock(Document.prototype, 'execCommand', function (command, showUI, value) {"
     "    const name = toStr(command);"
     "    const key = apply(lower, name, []);"
     "    if (key === 'copy' || key === 'cut' || key === 'paste') return false;"
     "    return apply(exec, this, arguments.length > 2 ? [name, showUI, value] : arguments.length > 1 ? [name, showUI] : [name]);"
     "  });"
     "  lock(window, 'print', () => {});"
     "  lock(window, 'open', () => null);"
     "  lock(Document.prototype, 'open', function () { return this; });"
     "  lock(Document.prototype, 'write', () => {});"
     "  lock(Document.prototype, 'writeln', () => {});"
     "  lock(Navigator.prototype, 'share', no);"
     "  lock(Navigator.prototype, 'canShare', () => false);"
     "  lock(HTMLInputElement.prototype, 'showPicker', () => {});"
     "  for (const name of ['RTCPeerConnection', 'webkitRTCPeerConnection', 'RTCDataChannel',"
     "      'MediaRecorder', 'VideoEncoder', 'AudioEncoder', 'VideoDecoder', 'AudioDecoder',"
     "      'speechSynthesis', 'SpeechSynthesisUtterance']) {"
     "    lock(window, name, undefined);"
     "  }"
     "})();";

// Block every network URL except our local schemes and in-memory data/blob/about URLs.
static NSString *const TBCanvasRuleList =
    @"[{\"trigger\":{\"url-filter\":\".*\"},\"action\":{\"type\":\"block\"}},"
     " {\"trigger\":{\"url-filter\":\"^tb-canvas:\"},\"action\":{\"type\":\"ignore-previous-rules\"}},"
     " {\"trigger\":{\"url-filter\":\"^tb-card:\"},\"action\":{\"type\":\"ignore-previous-rules\"}},"
     " {\"trigger\":{\"url-filter\":\"^about:\"},\"action\":{\"type\":\"ignore-previous-rules\"}},"
     " {\"trigger\":{\"url-filter\":\"^data:\"},\"action\":{\"type\":\"ignore-previous-rules\"}},"
     " {\"trigger\":{\"url-filter\":\"^blob:\"},\"action\":{\"type\":\"ignore-previous-rules\"}}]";

static WKContentRuleList *gCanvasRules = nil;
static NSMutableArray<void (^)(WKContentRuleList *)> *gRulesWaiting = nil;

static void tb_with_canvas_rules(void (^done)(WKContentRuleList * _Nullable)) {
  if (gCanvasRules) {
    done(gCanvasRules);
    return;
  }
  if (gRulesWaiting) {
    [gRulesWaiting addObject:[done copy]];
    return;
  }
  gRulesWaiting = [NSMutableArray arrayWithObject:[done copy]];
  [[WKContentRuleListStore defaultStore]
      compileContentRuleListForIdentifier:@"threadbear-canvas-rules-v1"
                   encodedContentRuleList:TBCanvasRuleList
                        completionHandler:^(WKContentRuleList *list, NSError * _Nullable error) {
                          dispatch_async(dispatch_get_main_queue(), ^{
                            (void)error;
                            gCanvasRules = list;
                            NSArray<void (^)(WKContentRuleList *)> *all = [gRulesWaiting copy];
                            gRulesWaiting = nil;
                            for (void (^cb)(WKContentRuleList *) in all) {
                              cb(list);
                            }
                          });
                        }];
}

static void tb_place_in_parent(NSView *view, NSRect slot) {
  NSView *parent = view.superview;
  NSRect frame = slot;
  if (parent && !parent.isFlipped) {
    frame.origin.y = NSHeight(parent.bounds) - frame.origin.y - frame.size.height;
  }
  frame.size.width = MAX(0.0, frame.size.width);
  frame.size.height = MAX(0.0, frame.size.height);
  if (!NSEqualRects(view.frame, frame)) {
    view.frame = frame;
  }
}

@class TBCanvasHost;

@interface TBScrollZone : NSObject
@property(nonatomic, assign) NSRect rect;
@property(nonatomic, copy) NSString *token;
@end

@implementation TBScrollZone
@end

// Custom WKWebView subclass that notifies Rust when focus enters and strips
// native context menus (blocks Copy Link, Share, Download, and Services).
@interface TBCanvasWebView : WKWebView
@property(nonatomic, assign) uint64_t instanceId;
// Where a live HTML card sits (top-left origin, in points) + its card token,
// sent by the board as `scrollZones` whenever its cards move.
@property(nonatomic, copy) NSArray<TBScrollZone *> *scrollZones;
// Card tokens that reported genuinely scrollable content (from defaultClientWorld).
@property(nonatomic, strong) NSMutableDictionary<NSString *, NSNumber *> *scrollableCards;
// Each card's frame, as its scrollability report came from (for specs to read
// how far a card's page has scrolled: tb_canvas_debug_card_scrolls).
@property(nonatomic, strong) NSMutableDictionary<NSString *, WKFrameInfo *> *cardFrames;
@property(nonatomic, strong) NSMutableDictionary<NSString *, NSNumber *> *cardScrolls;
@property(nonatomic, copy) NSString *cardScrollsJSON;
// A page that scrolls as any page does (a review beside the thread,
// review_window/pane.rs), where the board takes the wheel to zoom and pan.
@property(nonatomic, assign) BOOL plainScroll;
@end

@implementation TBCanvasWebView {
  // The mouse-wheel flick under way: the card it started over (nil = the
  // board), when its last event came, how big that event was (decaying as
  // the flick coasts), which way it turns, and the last window point inside
  // its card.
  BOOL _flickOn;
  NSString *_flickToken;
  NSTimeInterval _flickAt;
  NSTimeInterval _flickStartAt;
  double _flickSize;
  NSInteger _flickWays;
  int _flickSign;
  NSPoint _flickCardPoint;
  // Latched destination for the current trackpad gesture + its momentum phase.
  BOOL _trackpadLatched;
  NSString *_trackpadToken;
}

- (BOOL)becomeFirstResponder {
  BOOL ok = [super becomeFirstResponder];
  if (ok) {
    tb_canvas_on_focus(self.instanceId, true);
  }
  return ok;
}

- (void)mouseDown:(NSEvent *)event {
  tb_canvas_on_focus(self.instanceId, true);
  _flickOn = NO;
  [super mouseDown:event];
}

// Intercept mouse-wheel scroll (including pixel-reporting wheels, such as one
// smoothed by a tool like Mike's Mikey Mouse: phase == None &&
// momentumPhase == None, matching gpui-pre-macos), trackpad pan, and
// Cmd/Ctrl+trackpad scroll BEFORE WebKit dispatches to any
// child iframe. Only a live HTML card that actually has scrollable content
// takes plain wheel/trackpad scroll; non-scrollable cards let the wheel zoom
// the board cleanly instead of chaining into a vertical board pan.
//
// A mouse wheel goes by flicks. A smooth-scrolling tool (Mike's Mikey Mouse,
// on his Razer's notched wheel) sends each flick as a big first step and then
// a tail that coasts down to nothing over about 0.8 s, every 17 to 40 ms, with
// no phase to say which is which (recorded 2 Dec 2026: 196, 186, 137 ... 4, 2,
// 1 px). He wants the flick to
// stay with what was under the pointer when it started, and a fresh flick to
// go to what's under the pointer then, even while the last one still coasts.
// Routing each event alone sent the coasting tail into whatever the pointer
// crossed; a 0.4 s latch kept a fresh flick on the old target.
//
// So an event starts a new flick when it's clearly bigger than the coasting
// tail it would continue (TBFlickRise x the last size, halving every
// TBFlickHalfLife, plus TBFlickFloor) once the flick is TBFlickMinAge old
// (the finger's own steps jump about: -455, -6, -674 in 38 ms; a second
// flick never came sooner in his recordings), turns the other way, comes after a
// pause (TBFlickGap), or comes from a notched wheel (no precise deltas: no
// tail, so every notch is the finger). Anything else is the same flick, and
// goes where it started: a card's tail keeps scrolling that card after the
// pointer leaves it, and the board's keeps zooming over a card. Trackpad
// gestures (+ their momentum phase) latch by their phases instead.
static const double TBFlickRise = 1.5;
static const double TBFlickFloor = 8.0;
static const NSTimeInterval TBFlickHalfLife = 0.07;
static const NSTimeInterval TBFlickGap = 0.25;
static const NSTimeInterval TBFlickMinAge = 0.18;

// Hands a flick's event to WebKit as if the pointer were still at `inWindow`
// (inside the flick's card), so the card's coasting tail keeps scrolling it.
// Drops the event if the card has moved off that point (WebKit would hand it
// to the board's own page) or AppKit won't place the copy there.
- (void)scrollWheel:(NSEvent *)event intoCardAt:(NSPoint)inWindow {
  if (![[self scrollZoneTokenAtWindowPoint:inWindow ways:_flickWays] isEqualToString:_flickToken ?: @""]) {
    return;
  }
  CGEventRef copy = event.CGEvent ? CGEventCreateCopy(event.CGEvent) : NULL;
  if (!copy || !self.window) {
    if (copy) CFRelease(copy);
    return;
  }
  // CGEvent locations are global, top-left of the main display.
  double mainH = NSMaxY(NSScreen.screens.firstObject.frame);
  NSPoint onScreen = [self.window convertPointToScreen:inWindow];
  CGEventSetLocation(copy, CGPointMake(onScreen.x, mainH - onScreen.y));
  NSEvent *moved = [NSEvent eventWithCGEvent:copy];
  if (moved && moved.window == nil) {
    // A windowless event's locationInWindow is its screen point.
    CGEventSetLocation(copy, CGPointMake(inWindow.x, mainH - inWindow.y));
    moved = [NSEvent eventWithCGEvent:copy];
  }
  CFRelease(copy);
  if (moved && fabs(moved.locationInWindow.x - inWindow.x) < 1 && fabs(moved.locationInWindow.y - inWindow.y) < 1) {
    [super scrollWheel:moved];
  }
}

// The scrollable card under the event that scrolls the way it asks (1 up and
// down, 2 sideways, 3 either).
- (NSString * _Nullable)scrollZoneTokenAtEvent:(NSEvent *)event ways:(NSInteger)ways {
  return [self scrollZoneTokenAtWindowPoint:event.locationInWindow ways:ways];
}

- (NSString * _Nullable)scrollZoneTokenAtWindowPoint:(NSPoint)inWindow ways:(NSInteger)ways {
  NSPoint pt = [self convertPoint:inWindow fromView:nil];
  NSPoint top = NSMakePoint(pt.x, self.isFlipped ? pt.y : (NSHeight(self.bounds) - pt.y));
  for (TBScrollZone *zone in self.scrollZones) {
    if (NSPointInRect(top, zone.rect) && ([self.scrollableCards[zone.token] integerValue] & ways)) {
      return zone.token;
    }
  }
  return nil;
}

- (void)scrollWheel:(NSEvent *)event {
  if (self.plainScroll) {
    [super scrollWheel:event];
    return;
  }
  BOOL isWheel = (event.phase == NSEventPhaseNone && event.momentumPhase == NSEventPhaseNone);
  NSEventModifierFlags flags = event.modifierFlags & NSEventModifierFlagDeviceIndependentFlagsMask;
  BOOL zoomMod = (flags & (NSEventModifierFlagCommand | NSEventModifierFlagControl)) != 0;
  // A plain wheel flick that starts over a live HTML card that scrolls the
  // way it turns scrolls that page; anywhere else it zooms the board. Command
  // or Control zooms wherever it is.
  if (isWheel && !zoomMod) {
    NSInteger ways = fabs(event.scrollingDeltaX) > fabs(event.scrollingDeltaY) ? 2 : 1;
    double delta = ways == 2 ? event.scrollingDeltaX : event.scrollingDeltaY;
    double size = fabs(delta);
    int sign = delta > 0 ? 1 : (delta < 0 ? -1 : 0);
    NSTimeInterval gap = event.timestamp - _flickAt;
    double coasting = _flickOn ? _flickSize * exp2(-fmax(0, gap) / TBFlickHalfLife) : 0;
    BOOL rises = event.timestamp - _flickStartAt > TBFlickMinAge && size > TBFlickRise * coasting + TBFlickFloor;
    BOOL fresh = !_flickOn || !event.hasPreciseScrollingDeltas || gap > TBFlickGap || ways != _flickWays ||
                 (sign != 0 && sign != _flickSign) || rises;
    NSString *overToken = [self scrollZoneTokenAtEvent:event ways:ways];
    if (fresh) {
      _flickToken = overToken;
      _flickWays = ways;
      _flickStartAt = event.timestamp;
    }
    _flickOn = YES;
    _flickAt = event.timestamp;
    // A fresh flick (a turn the other way, say) measures from itself.
    _flickSize = fresh ? size : fmax(size, coasting);
    if (sign != 0) {
      _flickSign = sign;
    }
    if (_flickToken != nil) {
      if (overToken != nil && [overToken isEqualToString:_flickToken]) {
        _flickCardPoint = event.locationInWindow;
        [super scrollWheel:event];
      } else {
        [self scrollWheel:event intoCardAt:_flickCardPoint];
      }
      return;
    }
  } else {
    // Command, Control or a trackpad: the next wheel event starts afresh.
    _flickOn = NO;
  }
  if (isWheel || zoomMod) {
    double dy = event.scrollingDeltaY;
    if (isfinite(dy) && dy != 0.0) {
      double factor = 1.0;
      if (isWheel && !event.hasPreciseScrollingDeltas) {
        double mag = fmin(3.0, fmax(1.0, fabs(dy)));
        factor = exp(copysign(mag, dy) * 0.18);
      } else if (isWheel) {
        double clamped = fmax(-80.0, fmin(80.0, dy));
        factor = exp(clamped * 0.18 / 80.0);
      } else {
        double clamped = fmax(-50.0, fmin(50.0, dy));
        factor = exp(clamped * 0.01);
      }
      if (isfinite(factor) && factor > 0.0 && factor != 1.0) {
        NSPoint pt = [self convertPoint:event.locationInWindow fromView:nil];
        double x = pt.x;
        double y = self.isFlipped ? pt.y : (NSHeight(self.bounds) - pt.y);
        NSString *js = [NSString stringWithFormat:
            @"window.__tbCanvas?.command({kind:'zoomAt',x:%.2f,y:%.2f,factor:%.6f});",
            x, y, factor];
        [self evaluateJavaScript:js completionHandler:nil];
      }
    }
    return;
  }
  // Plain two-finger trackpad scroll: latch destination at gesture start and keep
  // it across changed + momentum phases so leaving a card doesn't pan the board
  // and panning the board doesn't get hijacked by a card sliding under the cursor.
  NSString *overToken = [self scrollZoneTokenAtEvent:event ways:3];
  if (event.phase == NSEventPhaseMayBegin || event.phase == NSEventPhaseBegan || !_trackpadLatched) {
    _trackpadToken = overToken;
    _trackpadLatched = YES;
  }
  NSString *latchedToken = _trackpadToken;
  if (event.momentumPhase == NSEventPhaseEnded || event.momentumPhase == NSEventPhaseCancelled ||
      event.phase == NSEventPhaseCancelled) {
    _trackpadLatched = NO;
    _trackpadToken = nil;
  }
  if (latchedToken != nil) {
    if (overToken != nil && [overToken isEqualToString:latchedToken]) {
      [super scrollWheel:event];
    }
    return;
  }
  double dx = event.scrollingDeltaX;
  double dy = event.scrollingDeltaY;
  if (isfinite(dx) && isfinite(dy) && (dx != 0.0 || dy != 0.0)) {
    NSString *js = [NSString stringWithFormat:
        @"window.__tbCanvas?.command({kind:'panBy',dx:%.2f,dy:%.2f});",
        dx, dy];
    [self evaluateJavaScript:js completionHandler:nil];
  }
}

// Trackpad pinch-zoom works everywhere on the board, including over live HTML cards.
// In the review pane (plain scrolling) it zooms the picture under the fingers
// (review-pane-host.tsx's `zoomAt`), as the page itself never hears a pinch.
- (void)magnifyWithEvent:(NSEvent *)event {
  double mag = event.magnification;
  if (isfinite(mag) && mag != 0.0) {
    double factor = fmax(0.5, fmin(2.0, 1.0 + mag));
    NSPoint pt = [self convertPoint:event.locationInWindow fromView:nil];
    double x = pt.x;
    double y = self.isFlipped ? pt.y : (NSHeight(self.bounds) - pt.y);
    NSString *js = [NSString stringWithFormat:
        @"window.__tbCanvas?.command({kind:'zoomAt',x:%.2f,y:%.2f,factor:%.6f});",
        x, y, factor];
    [self evaluateJavaScript:js completionHandler:nil];
  }
}

- (void)willOpenMenu:(NSMenu *)menu withEvent:(NSEvent *)event {
  (void)event;
  [menu removeAllItems];
}

// Enforce clipboard isolation at the AppKit responder boundary as well:
// untrusted card frames can never read or write the pasteboard even if DOM
// listeners are bypassed.
- (void)copy:(id)sender { (void)sender; }
- (void)cut:(id)sender { (void)sender; }
- (void)paste:(id)sender { (void)sender; }
- (void)pasteAsPlainText:(id)sender { (void)sender; }

- (BOOL)performKeyEquivalent:(NSEvent *)event {
  NSEventModifierFlags flags = event.modifierFlags & NSEventModifierFlagDeviceIndependentFlagsMask;
  if ((flags & NSEventModifierFlagCommand) && !(flags & (NSEventModifierFlagControl | NSEventModifierFlagOption))) {
    NSString *chars = event.charactersIgnoringModifiers.lowercaseString;
    if ([chars isEqualToString:@"c"] || [chars isEqualToString:@"x"] || [chars isEqualToString:@"v"]) {
      return YES;
    }
  }
  return [super performKeyEquivalent:event];
}

- (NSDraggingSession *)beginDraggingSessionWithItems:(NSArray<NSDraggingItem *> *)items
                                               event:(NSEvent *)event
                                              source:(id<NSDraggingSource>)source {
  (void)items; (void)event; (void)source;
  return nil;
}

@end

// Weak message-handler trampoline so WKUserContentController doesn't retain TBCanvasHost.
@interface TBCanvasMessageProxy : NSObject <WKScriptMessageHandler>
@property(nonatomic, weak) TBCanvasHost *host;
@end

// Turns off the WebKit features no review page needs that would make work
// outside the budget the app holds (MediaRecorder and WebCodecs drive the
// Mac's media encoders, and media sources its decoders without an address
// a card's policy could refuse; WebGPU drives the graphics chip, whose time
// can't be read reliably enough to budget). The pane's own clips play from
// addresses. False if WebKit doesn't offer them all by these names.
static bool tb_canvas_features_off(WKPreferences *prefs) {
  SEL featuresSel = NSSelectorFromString(@"_features");
  SEL setFeatureSel = NSSelectorFromString(@"_setEnabled:forFeature:");
  if (![WKPreferences respondsToSelector:featuresSel] || ![prefs respondsToSelector:setFeatureSel]) {
    return false;
  }
  NSArray<NSString *> *needed = @[
    @"MediaRecorderEnabled", @"WebCodecsVideoEnabled", @"WebCodecsAudioEnabled", @"WebGPUEnabled",
    @"MediaSourceEnabled", @"ManagedMediaSourceEnabled"
  ];
  NSSet *off = [NSSet setWithArray:[needed arrayByAddingObjectsFromArray:@[
    @"MediaRecorderEnabledWebM", @"MediaSourceInWorkerEnabled"
  ]]];
  NSMutableSet *done = [NSMutableSet set];
  NSArray *features = ((id (*)(id, SEL))objc_msgSend)(WKPreferences.class, featuresSel);
  for (id feature in features) {
    id key = [feature respondsToSelector:NSSelectorFromString(@"key")] ? [feature valueForKey:@"key"] : nil;
    if ([key isKindOfClass:NSString.class] && [off containsObject:key]) {
      ((void (*)(id, SEL, BOOL, id))objc_msgSend)(prefs, setFeatureSel, NO, feature);
      [done addObject:key];
    }
  }
  return [[NSSet setWithArray:needed] isSubsetOfSet:done];
}

@interface TBCanvasHost : NSObject <WKURLSchemeHandler, WKNavigationDelegate, WKUIDelegate> {
 @public
  os_unfair_lock _tasksLock;
  _Atomic int32_t _pendingTasks;
  _Atomic bool _closedFlag;
  // The pane's content rules are on: until then nothing is loaded.
  BOOL _rulesOn;
  // Its web content, GPU and networking processes as last read, and each
  // one's most memory then.
  pid_t _peakPid[3];
  uint64_t _peak[3];
}
@property(nonatomic, strong) TBCanvasWebView *webView;
@property(nonatomic, assign) uint64_t instanceId;
@property(nonatomic, copy) NSString *sessionToken;
@property(nonatomic, strong) dispatch_queue_t serveQueue;
@property(nonatomic, strong) dispatch_semaphore_t serveGate;
@property(nonatomic, strong) NSHashTable<id<WKURLSchemeTask>> *activeTasks;
- (void)handleMessage:(WKScriptMessage *)message;
- (void)loadPane;
- (void)processEnded:(int32_t)reason;
@end

@implementation TBCanvasMessageProxy
- (void)userContentController:(WKUserContentController *)userContentController
      didReceiveScriptMessage:(WKScriptMessage *)message {
  (void)userContentController;
  [self.host handleMessage:message];
}
@end

@implementation TBCanvasHost

- (BOOL)isTaskActive:(id<WKURLSchemeTask>)task {
  if (atomic_load(&_closedFlag)) {
    return NO;
  }
  os_unfair_lock_lock(&_tasksLock);
  BOOL active = [self.activeTasks containsObject:task];
  os_unfair_lock_unlock(&_tasksLock);
  return active;
}

- (BOOL)takeActiveTask:(id<WKURLSchemeTask>)task {
  if (atomic_load(&_closedFlag)) {
    return NO;
  }
  os_unfair_lock_lock(&_tasksLock);
  BOOL active = [self.activeTasks containsObject:task];
  if (active) {
    [self.activeTasks removeObject:task];
  }
  os_unfair_lock_unlock(&_tasksLock);
  return active;
}

- (instancetype)initWithParent:(NSView *)parent
                    instanceId:(uint64_t)instanceId
                  sessionToken:(NSString *)sessionToken
                     cardGuard:(NSString *)cardGuard {
  if ((self = [super init])) {
    _instanceId = instanceId;
    _sessionToken = [sessionToken copy];
    _tasksLock = OS_UNFAIR_LOCK_INIT;
    atomic_init(&_pendingTasks, 0);
    atomic_init(&_closedFlag, false);
    _serveQueue = dispatch_queue_create("threadbear.canvas.serve", DISPATCH_QUEUE_CONCURRENT);
    _serveGate = dispatch_semaphore_create(TBMaxConcurrentSchemeServes);
    _activeTasks = [NSHashTable hashTableWithOptions:NSPointerFunctionsObjectPointerPersonality | NSPointerFunctionsStrongMemory];

    WKWebViewConfiguration *config = [[WKWebViewConfiguration alloc] init];
    WKWebsiteDataStore *store = [WKWebsiteDataStore nonPersistentDataStore];
    if (@available(macOS 14.0, *)) {
      nw_endpoint_t ep = nw_endpoint_create_host("127.0.0.1", "9");
      nw_proxy_config_t proxy = nw_proxy_config_create_http_connect(ep, NULL);
      if (proxy) {
        store.proxyConfigurations = @[ proxy ];
      }
    }
    config.websiteDataStore = store;
    config.preferences.javaScriptCanOpenWindowsAutomatically = NO;
    config.mediaTypesRequiringUserActionForPlayback = WKAudiovisualMediaTypeNone;

    SEL rtcSel = NSSelectorFromString(@"_setPeerConnectionEnabled:");
    if ([config.preferences respondsToSelector:rtcSel]) {
      ((void (*)(id, SEL, BOOL))objc_msgSend)(config.preferences, rtcSel, NO);
    }
    SEL dnsSel = NSSelectorFromString(@"_setDNSPrefetchingEnabled:");
    if ([config.preferences respondsToSelector:dnsSel]) {
      ((void (*)(id, SEL, BOOL))objc_msgSend)(config.preferences, dnsSel, NO);
    }
    // No page here needs to record or encode video or sound, which would keep
    // the Mac's media encoders busy outside any budget the app holds (in
    // workers too), nor WebGPU, whose devices each get a queue of their own
    // on the graphics chip (tb_canvas_supported checks they can be).
    tb_canvas_features_off(config.preferences);

    WKUserContentController *ucc = config.userContentController;
    TBCanvasMessageProxy *proxy = [[TBCanvasMessageProxy alloc] init];
    proxy.host = self;
    // Register native handlers ONLY in defaultClientWorld so untrusted pageWorld
    // in card iframes never sees window.webkit.messageHandlers.
    [ucc addScriptMessageHandler:proxy contentWorld:WKContentWorld.defaultClientWorld name:@"threadbear"];
    [ucc addScriptMessageHandler:proxy contentWorld:WKContentWorld.defaultClientWorld name:@"tbCardScroll"];
    [ucc addUserScript:[[WKUserScript alloc] initWithSource:TBMainFrameBridgeRelay
                                              injectionTime:WKUserScriptInjectionTimeAtDocumentStart
                                           forMainFrameOnly:YES
                                             inContentWorld:WKContentWorld.defaultClientWorld]];
    [ucc addUserScript:[[WKUserScript alloc] initWithSource:TBSubframeClientGuard
                                              injectionTime:WKUserScriptInjectionTimeAtDocumentStart
                                           forMainFrameOnly:NO
                                             inContentWorld:WKContentWorld.defaultClientWorld]];
    [ucc addUserScript:[[WKUserScript alloc] initWithSource:TBSubframePageGuard
                                              injectionTime:WKUserScriptInjectionTimeAtDocumentStart
                                           forMainFrameOnly:NO
                                             inContentWorld:WKContentWorld.pageWorld]];
    [ucc addUserScript:[[WKUserScript alloc] initWithSource:cardGuard
                                              injectionTime:WKUserScriptInjectionTimeAtDocumentStart
                                           forMainFrameOnly:NO
                                             inContentWorld:WKContentWorld.pageWorld]];

    [config setURLSchemeHandler:self forURLScheme:@"tb-canvas"];
    [config setURLSchemeHandler:self forURLScheme:@"tb-card"];

    TBCanvasWebView *wv = [[TBCanvasWebView alloc] initWithFrame:NSZeroRect configuration:config];
    wv.instanceId = instanceId;
    wv.scrollableCards = [NSMutableDictionary dictionary];
    wv.cardFrames = [NSMutableDictionary dictionary];
    wv.cardScrolls = [NSMutableDictionary dictionary];
    wv.navigationDelegate = self;
    wv.UIDelegate = self;
    wv.allowsLinkPreview = NO;
    wv.allowsBackForwardNavigationGestures = NO;
    wv.autoresizingMask = NSViewNotSizable;
    [wv setValue:@NO forKey:@"drawsBackground"];
    wv.hidden = YES;

    _webView = wv;
    [parent addSubview:wv];

    __weak TBCanvasHost *weakSelf = self;
    tb_with_canvas_rules(^(WKContentRuleList * _Nullable rules) {
      TBCanvasHost *me = weakSelf;
      if (!me || atomic_load(&me->_closedFlag) || !rules) {
        return;
      }
      [me.webView.configuration.userContentController addContentRuleList:rules];
      me->_rulesOn = YES;
      [me loadPane];
    });
  }
  return self;
}

- (void)loadPane {
  // Never without its content rules (a reload asked for before they're on).
  if (!_rulesOn) {
    return;
  }
  NSString *urlStr = [NSString stringWithFormat:@"tb-canvas://%@/index.html", self.sessionToken];
  NSURL *url = [NSURL URLWithString:urlStr];
  if (url) {
    [self.webView loadRequest:[NSURLRequest requestWithURL:url]];
  }
}

- (void)handleMessage:(WKScriptMessage *)message {
  if (atomic_load(&_closedFlag)) {
    return;
  }
  WKFrameInfo *frame = message.frameInfo;
  if (!frame) {
    return;
  }
  NSURL *url = frame.request.URL;
  // Scrollability boolean reported by TBSubframeClientGuard (defaultClientWorld only).
  if ([message.name isEqualToString:@"tbCardScroll"]) {
    if (frame.isMainFrame || ![url.scheme isEqualToString:@"tb-card"]) {
      return;
    }
    NSString *token = url.host;
    if (token.length == 0 || token.length > 64 || ![message.body isKindOfClass:[NSNumber class]]) {
      return;
    }
    // Which ways it scrolls (1 up and down, 2 sideways); an older guard sent a bool.
    NSInteger ways = [(NSNumber *)message.body integerValue] & 3;
    BOOL scrollable = ways != 0;
    if (self.webView.cardFrames.count >= 64 && !self.webView.cardFrames[token]) {
      // Cards gone from the board make room (the board moves on, reviews change).
      NSMutableSet<NSString *> *live = [NSMutableSet set];
      for (TBScrollZone *z in self.webView.scrollZones) {
        if (z.token) [live addObject:z.token];
      }
      for (NSString *k in [self.webView.cardFrames.allKeys copy]) {
        if (![live containsObject:k]) {
          [self.webView.cardFrames removeObjectForKey:k];
          [self.webView.cardScrolls removeObjectForKey:k];
        }
      }
    }
    if (self.webView.cardFrames.count < 64 || self.webView.cardFrames[token]) {
      self.webView.cardFrames[token] = frame;
    }
    if (!scrollable) {
      [self.webView.scrollableCards removeObjectForKey:token];
      return;
    }
    if (self.webView.scrollableCards.count >= 64 && !self.webView.scrollableCards[token]) {
      // Evict any stale token not in current scrollZones before capping.
      NSMutableSet<NSString *> *live = [NSMutableSet set];
      for (TBScrollZone *z in self.webView.scrollZones) {
        if (z.token) [live addObject:z.token];
      }
      for (NSString *k in [self.webView.scrollableCards.allKeys copy]) {
        if (![live containsObject:k]) {
          [self.webView.scrollableCards removeObjectForKey:k];
        }
      }
      if (self.webView.scrollableCards.count >= 64) {
        return;
      }
    }
    self.webView.scrollableCards[token] = @(ways);
    return;
  }
  // Defense in depth: strictly allow bridge messages ONLY from our trusted main canvas frame.
  if (!frame.isMainFrame) {
    return;
  }
  if (![url.scheme isEqualToString:@"tb-canvas"] || ![url.host isEqualToString:self.sessionToken]) {
    return;
  }
  id body = message.body;
  if (![body isKindOfClass:[NSString class]]) {
    return;
  }
  NSString *json = (NSString *)body;
  if ([json hasPrefix:@"{\"type\":\"scrollZones\""]) {
    [self takeScrollZones:json];
    return;
  }
  if (json.length > 0 && json.length <= 2 * 1024 * 1024) {
    tb_canvas_on_message(self.instanceId, json.UTF8String);
  }
}

// The board's live HTML card rects + card tokens, kept on the view for scrollWheel: (main thread).
- (void)takeScrollZones:(NSString *)json {
  if (json.length > 64 * 1024) {
    return;
  }
  NSData *data = [json dataUsingEncoding:NSUTF8StringEncoding];
  id parsed = data ? [NSJSONSerialization JSONObjectWithData:data options:0 error:nil] : nil;
  id zones = [parsed isKindOfClass:[NSDictionary class]] ? parsed[@"zones"] : nil;
  if (![zones isKindOfClass:[NSArray class]]) {
    return;
  }
  NSMutableArray<TBScrollZone *> *rects = [NSMutableArray array];
  for (id zone in (NSArray *)zones) {
    if (![zone isKindOfClass:[NSArray class]] || [zone count] != 5 || rects.count >= 64) {
      continue;
    }
    double v[4];
    BOOL ok = YES;
    for (NSUInteger i = 0; i < 4; i++) {
      id n = zone[i];
      if (![n isKindOfClass:[NSNumber class]] || !isfinite([n doubleValue])) {
        ok = NO;
        break;
      }
      v[i] = [n doubleValue];
    }
    id tok = zone[4];
    if (ok && v[2] > 0 && v[3] > 0 && [tok isKindOfClass:[NSString class]] && ((NSString *)tok).length > 0 && ((NSString *)tok).length <= 64) {
      TBScrollZone *z = [[TBScrollZone alloc] init];
      z.rect = NSMakeRect(v[0], v[1], v[2], v[3]);
      z.token = (NSString *)tok;
      [rects addObject:z];
    }
  }
  self.webView.scrollZones = rects;
}

#pragma mark - WKURLSchemeHandler

- (void)webView:(WKWebView *)webView startURLSchemeTask:(id<WKURLSchemeTask>)urlSchemeTask {
  (void)webView;
  if (atomic_load(&_closedFlag)) {
    return;
  }
  NSURL *url = urlSchemeTask.request.URL;
  int32_t queued = atomic_fetch_add(&_pendingTasks, 1) + 1;
  if (queued > TBMaxPendingSchemeTasks) {
    atomic_fetch_sub(&_pendingTasks, 1);
    NSHTTPURLResponse *busy = [[NSHTTPURLResponse alloc]
        initWithURL:url
         statusCode:429
        HTTPVersion:@"HTTP/1.1"
       headerFields:@{
         @"Content-Type" : @"text/plain; charset=utf-8",
         @"Content-Length" : @"0",
         @"X-DNS-Prefetch-Control" : @"off",
       }];
    [urlSchemeTask didReceiveResponse:busy];
    [urlSchemeTask didFinish];
    return;
  }

  os_unfair_lock_lock(&_tasksLock);
  [self.activeTasks addObject:urlSchemeTask];
  os_unfair_lock_unlock(&_tasksLock);

  NSString *urlStr = url.absoluteString ?: @"";
  NSString *rangeHeader = [urlSchemeTask.request valueForHTTPHeaderField:@"Range"];
  BOOL isCanvas = [url.scheme isEqualToString:@"tb-canvas"];
  uint64_t instanceId = self.instanceId;

  __weak TBCanvasHost *weakSelf = self;
  dispatch_async(self.serveQueue, ^{
    TBCanvasHost *me = weakSelf;
    if (!me) {
      return;
    }
    dispatch_semaphore_wait(me.serveGate, DISPATCH_TIME_FOREVER);

    // Check cancellation before doing any Rust/disk I/O or allocating response memory.
    if (![me isTaskActive:urlSchemeTask]) {
      dispatch_semaphore_signal(me.serveGate);
      atomic_fetch_sub(&me->_pendingTasks, 1);
      return;
    }

    TBCanvasResponse resp;
    memset(&resp, 0, sizeof(resp));
    tb_canvas_serve(
        instanceId,
        urlStr.UTF8String,
        rangeHeader ? rangeHeader.UTF8String : NULL,
        isCanvas,
        &resp);

    // Re-check cancellation before copying bytes into NSData.
    if (![me isTaskActive:urlSchemeTask]) {
      if (resp.free_fn) {
        resp.free_fn(resp.free_ctx);
      }
      dispatch_semaphore_signal(me.serveGate);
      atomic_fetch_sub(&me->_pendingTasks, 1);
      return;
    }

    NSData *bodyData = resp.bytes && resp.length > 0
        ? [NSData dataWithBytes:resp.bytes length:resp.length]
        : [NSData data];
    int32_t status = resp.status > 0 ? resp.status : 404;
    NSString *mime = resp.mime ? [NSString stringWithUTF8String:resp.mime] : @"application/octet-stream";
    NSString *csp = resp.csp ? [NSString stringWithUTF8String:resp.csp] : nil;
    NSString *extra = resp.extra_headers ? [NSString stringWithUTF8String:resp.extra_headers] : nil;
    int64_t rangeStart = resp.range_start;
    int64_t rangeEnd = resp.range_end;
    int64_t totalLen = resp.total_length;

    if (resp.free_fn) {
      resp.free_fn(resp.free_ctx);
    }
    dispatch_semaphore_signal(me.serveGate);

    // Hold _pendingTasks until the main-queue block actually delivers and
    // releases bodyData, keeping undelivered response bodies strictly bounded.
    dispatch_async(dispatch_get_main_queue(), ^{
      TBCanvasHost *inner = weakSelf;
      if (!inner) {
        return;
      }
      BOOL active = [inner takeActiveTask:urlSchemeTask];
      if (!active) {
        atomic_fetch_sub(&inner->_pendingTasks, 1);
        return;
      }

      NSMutableDictionary<NSString *, NSString *> *headers = [NSMutableDictionary dictionary];
      headers[@"Content-Type"] = mime;
      headers[@"Content-Length"] = [NSString stringWithFormat:@"%lu", (unsigned long)bodyData.length];
      headers[@"X-Content-Type-Options"] = @"nosniff";
      headers[@"X-DNS-Prefetch-Control"] = @"off";
      headers[@"Cache-Control"] = @"no-store";
      headers[@"Referrer-Policy"] = @"no-referrer";
      if (csp.length > 0) {
        headers[@"Content-Security-Policy"] = csp;
      }
      if (status == 206 && totalLen > 0) {
        headers[@"Accept-Ranges"] = @"bytes";
        headers[@"Content-Range"] = [NSString stringWithFormat:@"bytes %lld-%lld/%lld", rangeStart, rangeEnd, totalLen];
      } else if (status == 416 && totalLen >= 0) {
        headers[@"Accept-Ranges"] = @"bytes";
        headers[@"Content-Range"] = [NSString stringWithFormat:@"bytes */%lld", totalLen];
      } else if (status == 200 && totalLen > 0) {
        headers[@"Accept-Ranges"] = @"bytes";
      }
      if (extra.length > 0) {
        for (NSString *line in [extra componentsSeparatedByString:@"\n"]) {
          NSRange colon = [line rangeOfString:@":"];
          if (colon.location != NSNotFound) {
            NSString *k = [[line substringToIndex:colon.location] stringByTrimmingCharactersInSet:[NSCharacterSet whitespaceCharacterSet]];
            NSString *v = [[line substringFromIndex:colon.location + 1] stringByTrimmingCharactersInSet:[NSCharacterSet whitespaceCharacterSet]];
            if (k.length > 0) {
              headers[k] = v;
            }
          }
        }
      }

      NSHTTPURLResponse *http = [[NSHTTPURLResponse alloc] initWithURL:url
                                                            statusCode:status
                                                           HTTPVersion:@"HTTP/1.1"
                                                          headerFields:headers];
      [urlSchemeTask didReceiveResponse:http];
      if (bodyData.length > 0) {
        [urlSchemeTask didReceiveData:bodyData];
      }
      [urlSchemeTask didFinish];
      atomic_fetch_sub(&inner->_pendingTasks, 1);
    });
  });
}

- (void)webView:(WKWebView *)webView stopURLSchemeTask:(id<WKURLSchemeTask>)urlSchemeTask {
  (void)webView;
  os_unfair_lock_lock(&_tasksLock);
  [self.activeTasks removeObject:urlSchemeTask];
  os_unfair_lock_unlock(&_tasksLock);
}

#pragma mark - WKNavigationDelegate

- (void)webView:(WKWebView *)webView
    decidePolicyForNavigationAction:(WKNavigationAction *)navigationAction
                    decisionHandler:(void (^)(WKNavigationActionPolicy))decisionHandler {
  (void)webView;
  NSURL *url = navigationAction.request.URL;
  BOOL isMain = navigationAction.targetFrame ? navigationAction.targetFrame.isMainFrame : YES;
  if (isMain) {
    BOOL ok = [url.scheme isEqualToString:@"tb-canvas"] &&
              [url.host isEqualToString:self.sessionToken] &&
              [url.path isEqualToString:@"/index.html"];
    decisionHandler(ok ? WKNavigationActionPolicyAllow : WKNavigationActionPolicyCancel);
    return;
  }
  NSString *abs = url.absoluteString ?: @"";
  BOOL ok = [url.scheme isEqualToString:@"tb-card"] ||
            [abs isEqualToString:@"about:blank"] ||
            [abs isEqualToString:@"about:srcdoc"];
  decisionHandler(ok ? WKNavigationActionPolicyAllow : WKNavigationActionPolicyCancel);
}

- (void)webView:(WKWebView *)webView
    decidePolicyForNavigationResponse:(WKNavigationResponse *)navigationResponse
                      decisionHandler:(void (^)(WKNavigationResponsePolicy))decisionHandler {
  (void)webView;
  NSURL *url = navigationResponse.response.URL;
  BOOL ok = navigationResponse.canShowMIMEType &&
            ([url.scheme isEqualToString:@"tb-canvas"] || [url.scheme isEqualToString:@"tb-card"]);
  decisionHandler(ok ? WKNavigationResponsePolicyAllow : WKNavigationResponsePolicyCancel);
}

// The process ended (killed by tb_canvas_stop, a crash, or WebKit's own
// memory limit): the app is told, holds the cards to blame, and then loads
// the pane again in a new one (tb_canvas_reload), never before, so the new
// page's ready can't be answered with them still running.
- (void)webViewWebContentProcessDidTerminate:(WKWebView *)webView {
  (void)webView;
  [self processEnded:-1];
}

// WebKit's own (WKNavigationDelegatePrivate), called in place of the one
// above where it's there: why the process ended (_WKProcessTerminationReason:
// 0 over its memory limit, 1 over its processor limit, 2 asked for by the
// app, 3 a crash), so a crash out of sight still counts (card_watch.rs).
- (void)_webView:(WKWebView *)webView webContentProcessDidTerminateWithReason:(NSInteger)reason {
  (void)webView;
  [self processEnded:(reason >= 0 && reason <= 3) ? (int32_t)reason : -1];
}

- (void)processEnded:(int32_t)reason {
  if (atomic_load(&_closedFlag)) {
    return;
  }
  [self.webView.scrollableCards removeAllObjects];
  [self.webView.cardFrames removeAllObjects];
  [self.webView.cardScrolls removeAllObjects];
  self.webView.scrollZones = @[];
  tb_canvas_on_terminated(self.instanceId, reason);
}

#pragma mark - WKUIDelegate

- (WKWebView *)webView:(WKWebView *)webView
    createWebViewWithConfiguration:(WKWebViewConfiguration *)configuration
               forNavigationAction:(WKNavigationAction *)navigationAction
                    windowFeatures:(WKWindowFeatures *)windowFeatures {
  (void)webView; (void)configuration; (void)navigationAction; (void)windowFeatures;
  return nil;
}

- (void)webView:(WKWebView *)webView
    runJavaScriptAlertPanelWithMessage:(NSString *)message
                      initiatedByFrame:(WKFrameInfo *)frame
                     completionHandler:(void (^)(void))completionHandler {
  (void)webView; (void)message; (void)frame;
  completionHandler();
}

- (void)webView:(WKWebView *)webView
    runJavaScriptConfirmPanelWithMessage:(NSString *)message
                        initiatedByFrame:(WKFrameInfo *)frame
                       completionHandler:(void (^)(BOOL))completionHandler {
  (void)webView; (void)message; (void)frame;
  completionHandler(NO);
}

- (void)webView:(WKWebView *)webView
    runJavaScriptTextInputPanelWithPrompt:(NSString *)prompt
                              defaultText:(NSString *)defaultText
                         initiatedByFrame:(WKFrameInfo *)frame
                        completionHandler:(void (^)(NSString * _Nullable))completionHandler {
  (void)webView; (void)prompt; (void)defaultText; (void)frame;
  completionHandler(nil);
}

- (void)webView:(WKWebView *)webView
    runOpenPanelWithParameters:(WKOpenPanelParameters *)parameters
              initiatedByFrame:(WKFrameInfo *)frame
             completionHandler:(void (^)(NSArray<NSURL *> * _Nullable))completionHandler {
  (void)webView; (void)parameters; (void)frame;
  completionHandler(nil);
}

- (void)close {
  if (atomic_exchange(&_closedFlag, true)) {
    return;
  }
  os_unfair_lock_lock(&_tasksLock);
  [self.activeTasks removeAllObjects];
  os_unfair_lock_unlock(&_tasksLock);
  [self.webView stopLoading];
  [self.webView.configuration.userContentController
      removeScriptMessageHandlerForName:@"threadbear"
                           contentWorld:WKContentWorld.defaultClientWorld];
  [self.webView.configuration.userContentController
      removeScriptMessageHandlerForName:@"tbCardScroll"
                           contentWorld:WKContentWorld.defaultClientWorld];
  self.webView.navigationDelegate = nil;
  self.webView.UIDelegate = nil;
  [self.webView removeFromSuperview];
  self.webView = nil;
}

@end

// ---------------------------------------------------------------- C FFI

bool tb_canvas_supported(void) {
  // Asked on every draw of a pane: worked out once.
  static dispatch_once_t once;
  static bool supported = false;
  dispatch_once(&once, ^{
    if (@available(macOS 14.0, *)) {
      WKPreferences *prefs = [[WKPreferences alloc] init];
      // And WebKit says which processes are the pane's, or its pages would
      // run unmeasured (tb_canvas_usage).
      supported = [prefs respondsToSelector:NSSelectorFromString(@"_setPeerConnectionEnabled:")] &&
                  [prefs respondsToSelector:NSSelectorFromString(@"_setDNSPrefetchingEnabled:")] &&
                  [WKWebView instancesRespondToSelector:NSSelectorFromString(@"_webProcessIdentifier")] &&
                  [WKWebView instancesRespondToSelector:NSSelectorFromString(@"_gpuProcessIdentifier")] &&
                  [WKWebView instancesRespondToSelector:NSSelectorFromString(@"_networkProcessIdentifier")] &&
                  tb_canvas_features_off(prefs);
    }
  });
  return supported;
}

void *tb_canvas_create(void *parent_nsview, uint64_t instance_id, const char *session_token, const char *card_guard) {
  if (!parent_nsview || !session_token || !card_guard || !tb_canvas_supported()) {
    return NULL;
  }
  NSView *parent = (__bridge NSView *)parent_nsview;
  NSString *token = [NSString stringWithUTF8String:session_token];
  NSString *guard = [NSString stringWithUTF8String:card_guard];
  if (!token.length || !guard.length) {
    return NULL;
  }
  TBCanvasHost *host = [[TBCanvasHost alloc] initWithParent:parent
                                                 instanceId:instance_id
                                               sessionToken:token
                                                  cardGuard:guard];
  return (__bridge_retained void *)host;
}

// The watchdog's ask (card_watch.rs): answered through tb_canvas_on_pong
// unless the page is stuck (an error is an answer too, saying nothing of the
// cards: the process heard it; one that's gone ends as well).
void tb_canvas_ping(void *handle, uint64_t seq) {
  if (!handle) {
    return;
  }
  TBCanvasHost *host = (__bridge TBCanvasHost *)handle;
  if (!host.webView || atomic_load(&host->_closedFlag)) {
    return;
  }
  uint64_t instanceId = host.instanceId;
  [host.webView evaluateJavaScript:TBCanvasPing
                           inFrame:nil
                    inContentWorld:WKContentWorld.defaultClientWorld
                 completionHandler:^(id result, NSError *error) {
                   NSString *answer = !error && [result isKindOfClass:[NSString class]] ? (NSString *)result : nil;
                   NSString *live = nil;
                   int64_t held = -1;
                   NSRange bar = answer ? [answer rangeOfString:@"|" options:NSBackwardsSearch] : NSMakeRange(NSNotFound, 0);
                   if (bar.location != NSNotFound && bar.location <= 64 * 65) {
                     live = [answer substringToIndex:bar.location];
                     NSString *tail = [answer substringFromIndex:bar.location + 1];
                     if (tail.length > 0 && tail.length <= 9 &&
                         [tail rangeOfCharacterFromSet:NSCharacterSet.decimalDigitCharacterSet.invertedSet].location == NSNotFound) {
                       held = tail.longLongValue;
                     }
                   }
                   tb_canvas_on_pong(instanceId, seq, live ? live.UTF8String : NULL, held);
                 }];
}

// One of WebKit's processes behind the pane (`selector` names it, and
// `name` is its executable's), if WebKit says which and it's really one
// (never another process that took a dead one's number): 0 if there's none,
// -1 if the one WebKit names can't be checked or isn't (a number taken
// again, or WebKit's processes renamed), which counts as not read.
static pid_t tb_canvas_helper_pid(TBCanvasHost *host, NSString *selector, const char *name) {
  WKWebView *wv = host.webView;
  SEL sel = NSSelectorFromString(selector);
  if (!wv || ![wv respondsToSelector:sel]) {
    return 0;
  }
  pid_t pid = ((pid_t (*)(id, SEL))objc_msgSend)(wv, sel);
  if (pid <= 0 || pid == getpid()) {
    return 0;
  }
  char path[PROC_PIDPATHINFO_MAXSIZE];
  if (proc_pidpath(pid, path, sizeof(path)) <= 0) {
    return -1;
  }
  const char *base = strrchr(path, '/');
  base = base ? base + 1 : path;
  if (strncmp(base, name, strlen(name)) != 0) {
    return -1;
  }
  return pid;
}

// The web content process behind the pane: the one its pages run in.
static pid_t tb_canvas_content_pid(TBCanvasHost *host) {
  return tb_canvas_helper_pid(host, @"_webProcessIdentifier", "com.apple.WebKit.WebContent");
}

// A process's processor time in nanoseconds and its footprint in bytes now,
// and (if `peak` isn't NULL) the most it has had so far.
static bool tb_canvas_read(pid_t pid, uint64_t *cpu_ns, uint64_t *footprint, uint64_t *peak) {
  struct rusage_info_v4 info;
  if (pid <= 0 || proc_pid_rusage(pid, RUSAGE_INFO_V4, (rusage_info_t *)&info) != 0) {
    return false;
  }
  // The times are in Mach ticks, not nanoseconds, on Apple silicon.
  static mach_timebase_info_data_t timebase;
  if (timebase.denom == 0) {
    mach_timebase_info(&timebase);
  }
  __uint128_t ticks = (__uint128_t)info.ri_user_time + info.ri_system_time;
  *cpu_ns = (uint64_t)(ticks * timebase.numer / (timebase.denom ? timebase.denom : 1));
  *footprint = info.ri_phys_footprint;
  if (peak) {
    *peak = MAX(info.ri_lifetime_max_phys_footprint, info.ri_phys_footprint);
  }
  return true;
}

// The graphics chip time, in nanoseconds, of each queue of work the process
// `pid` has (WebKit's GPU process: what the pane's pages draw), from what the
// GPU driver keeps for each process that uses it, readable by any app: up
// to `cap` of them in `times` (any more added to the last), how many in
// `len`. None for no process. False if it can't be read whole: the driver's
// list changed as it was read (a process opening or closing its connection
// to the chip), three times over.
static bool tb_canvas_gpu_time(pid_t pid, uint64_t *times, size_t cap, size_t *len) {
  *len = 0;
  if (pid <= 0 || cap == 0) {
    return pid == 0;
  }
  char want[32];
  snprintf(want, sizeof(want), "pid %d,", (int)pid);
  for (int attempt = 0; attempt < 3; attempt++) {
    io_iterator_t gpus = IO_OBJECT_NULL;
    if (IOServiceGetMatchingServices(kIOMainPortDefault, IOServiceMatching("IOAccelerator"), &gpus) != KERN_SUCCESS) {
      return false;
    }
    size_t count = 0;
    bool whole = true;
    io_object_t gpu;
    while ((gpu = IOIteratorNext(gpus))) {
      io_iterator_t clients = IO_OBJECT_NULL;
      if (IORegistryEntryGetChildIterator(gpu, kIOServicePlane, &clients) != KERN_SUCCESS) {
        whole = false;
        IOObjectRelease(gpu);
        continue;
      }
      io_object_t client;
      while ((client = IOIteratorNext(clients))) {
        CFTypeRef who = IORegistryEntryCreateCFProperty(client, CFSTR("IOUserClientCreator"), kCFAllocatorDefault, 0);
        char name[64] = "";
        if (who && CFGetTypeID(who) == CFStringGetTypeID()) {
          CFStringGetCString((CFStringRef)who, name, sizeof(name), kCFStringEncodingUTF8);
        }
        if (strncmp(name, want, strlen(want)) == 0) {
          CFTypeRef uses = IORegistryEntryCreateCFProperty(client, CFSTR("AppUsage"), kCFAllocatorDefault, 0);
          if (uses && CFGetTypeID(uses) == CFArrayGetTypeID()) {
            for (CFIndex i = 0; i < CFArrayGetCount((CFArrayRef)uses); i++) {
              CFTypeRef use = CFArrayGetValueAtIndex((CFArrayRef)uses, i);
              if (!use || CFGetTypeID(use) != CFDictionaryGetTypeID()) {
                continue;
              }
              CFTypeRef time = CFDictionaryGetValue((CFDictionaryRef)use, CFSTR("accumulatedGPUTime"));
              int64_t ns = 0;
              if (time && CFGetTypeID(time) == CFNumberGetTypeID() &&
                  CFNumberGetValue((CFNumberRef)time, kCFNumberSInt64Type, &ns) && ns > 0) {
                if (count < cap) {
                  times[count++] = (uint64_t)ns;
                } else {
                  times[cap - 1] += (uint64_t)ns;
                }
              }
            }
          }
          if (uses) {
            CFRelease(uses);
          }
        }
        if (who) {
          CFRelease(who);
        }
        IOObjectRelease(client);
      }
      if (!IOIteratorIsValid(clients)) {
        whole = false;
      }
      IOObjectRelease(clients);
      IOObjectRelease(gpu);
    }
    if (!IOIteratorIsValid(gpus)) {
      whole = false;
    }
    IOObjectRelease(gpus);
    if (whole) {
      *len = count;
      return true;
    }
  }
  return false;
}

// What the pane's pages have used, in the processes they make work: its web
// content process (their scripts), WebKit's GPU process (what they draw) and
// its networking process (which holds their Blobs' bytes). Only review panes
// use WebKit in the app, so the last two are theirs alone. `pids` and
// `cpu_ns` get the three's numbers (0 for a helper not started) and
// processor times, and `footprint` their memory together: each one's most
// since it was last read if that rose (a spike between reads counts), else
// its memory now. `gpu_ns` gets the
// graphics chip time of each of the GPU process's queues, up to `gpu_cap`,
// and `gpu_len` how many (SIZE_MAX if it can't be read). False if any of
// them can't be read, or a process WebKit names isn't its.
bool tb_canvas_usage(void *handle, int32_t *pids, uint64_t *cpu_ns, uint64_t *footprint, uint64_t *gpu_ns,
                     size_t gpu_cap, size_t *gpu_len) {
  if (!handle || !pids || !cpu_ns || !footprint || !gpu_ns || !gpu_len) {
    return false;
  }
  TBCanvasHost *host = (__bridge TBCanvasHost *)handle;
  if (atomic_load(&host->_closedFlag)) {
    return false;
  }
  // WebKit no longer saying which its GPU or networking process is counts as
  // not read at all: the pages would run with only part of their use seen.
  WKWebView *wv = host.webView;
  if (![wv respondsToSelector:NSSelectorFromString(@"_gpuProcessIdentifier")] ||
      ![wv respondsToSelector:NSSelectorFromString(@"_networkProcessIdentifier")]) {
    return false;
  }
  pid_t all[3] = {
      tb_canvas_content_pid(host),
      tb_canvas_helper_pid(host, @"_gpuProcessIdentifier", "com.apple.WebKit.GPU"),
      tb_canvas_helper_pid(host, @"_networkProcessIdentifier", "com.apple.WebKit.Networking"),
  };
  if (all[0] <= 0 || all[1] < 0 || all[2] < 0) {
    return false;
  }
  uint64_t cpus[3] = {0}, now[3] = {0}, most[3] = {0};
  for (int i = 0; i < 3; i++) {
    // A helper not started yet is read as nothing; one that can't be read
    // is not read at all.
    if (all[i] > 0 && !tb_canvas_read(all[i], &cpus[i], &now[i], &most[i])) {
      return false;
    }
  }
  *footprint = 0;
  for (int i = 0; i < 3; i++) {
    uint64_t bytes = now[i];
    // Its most since the last read, if that rose (a spike between reads
    // counts). The first time this pane reads it, its memory now: its most
    // so far may be from before (the GPU and networking processes serve
    // every pane, and WebKit may hand a pane a process used before).
    if (all[i] > 0 && all[i] != host->_peakPid[i]) {
      host->_peakPid[i] = all[i];
      host->_peak[i] = most[i];
    } else if (all[i] > 0 && most[i] > host->_peak[i]) {
      host->_peak[i] = most[i];
      bytes = most[i];
    }
    pids[i] = all[i];
    cpu_ns[i] = cpus[i];
    *footprint += bytes;
  }
  pid_t helpers[1] = {all[1]};
  if (!tb_canvas_gpu_time(helpers[0], gpu_ns, gpu_cap, gpu_len)) {
    *gpu_len = SIZE_MAX;
  }
  return true;
}

// Whether the pane can be seen: its window on screen, not minimised or
// covered, and the app not hidden. Out of sight WebKit may hold its page
// back or end its process.
bool tb_canvas_visible(void *handle) {
  if (!handle) {
    return false;
  }
  TBCanvasHost *host = (__bridge TBCanvasHost *)handle;
  WKWebView *wv = host.webView;
  NSWindow *window = wv.window;
  if (!wv || !window || NSApp.isHidden || wv.isHiddenOrHasHiddenAncestor) {
    return false;
  }
  return window.isVisible && !window.isMiniaturized &&
         (window.occlusionState & NSWindowOcclusionStateVisible) != 0;
}

// Loads the pane again, in a new process if its last one has ended.
void tb_canvas_reload(void *handle) {
  if (!handle) {
    return;
  }
  TBCanvasHost *host = (__bridge TBCanvasHost *)handle;
  if (!host.webView || atomic_load(&host->_closedFlag)) {
    return;
  }
  [host loadPane];
}

// Ends the pane's web content process, stuck or over its budget (WebKit's own
// _killWebContentProcess leaves a stuck one running). Its ending loads the
// pane again (webViewWebContentProcessDidTerminate:).
bool tb_canvas_stop(void *handle) {
  if (!handle) {
    return false;
  }
  TBCanvasHost *host = (__bridge TBCanvasHost *)handle;
  if (atomic_load(&host->_closedFlag)) {
    return false;
  }
  pid_t pid = tb_canvas_content_pid(host);
  return pid > 0 && kill(pid, SIGKILL) == 0;
}

// Ends WebKit's networking process too, when a stopped pane's pages left at
// least `min_bytes` in it: ending their process lets go of only some of the
// Blobs' bytes it holds for them. Only the review pane uses WebKit in the
// app, and WebKit starts another when it's next needed.
bool tb_canvas_stop_network(void *handle, uint64_t min_bytes) {
  if (!handle) {
    return false;
  }
  TBCanvasHost *host = (__bridge TBCanvasHost *)handle;
  if (atomic_load(&host->_closedFlag)) {
    return false;
  }
  pid_t pid = tb_canvas_helper_pid(host, @"_networkProcessIdentifier", "com.apple.WebKit.Networking");
  uint64_t cpu = 0, bytes = 0;
  if (pid <= 0 || !tb_canvas_read(pid, &cpu, &bytes, NULL) || bytes < min_bytes) {
    return false;
  }
  return kill(pid, SIGKILL) == 0;
}

void tb_canvas_place(void *handle, double x, double y, double w, double h) {
  if (!handle) {
    return;
  }
  TBCanvasHost *host = (__bridge TBCanvasHost *)handle;
  if (!host.webView) {
    return;
  }
  tb_place_in_parent(host.webView, NSMakeRect(x, y, w, h));
}

void tb_canvas_set_hidden(void *handle, bool hidden) {
  if (!handle) {
    return;
  }
  TBCanvasHost *host = (__bridge TBCanvasHost *)handle;
  if (host.webView && host.webView.hidden != hidden) {
    host.webView.hidden = hidden;
  }
}

void tb_canvas_set_plain_scroll(void *handle, bool plain) {
  if (!handle) {
    return;
  }
  TBCanvasHost *host = (__bridge TBCanvasHost *)handle;
  host.webView.plainScroll = plain;
}

void tb_canvas_eval(void *handle, const char *js) {
  if (!handle || !js) {
    return;
  }
  TBCanvasHost *host = (__bridge TBCanvasHost *)handle;
  if (!host.webView || atomic_load(&host->_closedFlag)) {
    return;
  }
  NSString *script = [NSString stringWithUTF8String:js];
  if (script.length > 0) {
    [host.webView evaluateJavaScript:script completionHandler:nil];
  }
}

void tb_canvas_focus(void *handle) {
  if (!handle) {
    return;
  }
  TBCanvasHost *host = (__bridge TBCanvasHost *)handle;
  if (host.webView && host.webView.window) {
    [host.webView.window makeFirstResponder:host.webView];
  }
}

bool tb_canvas_has_keyboard(void *handle) {
  if (!handle) {
    return false;
  }
  TBCanvasHost *host = (__bridge TBCanvasHost *)handle;
  NSView *wv = host.webView;
  if (!wv || !wv.window) {
    return false;
  }
  NSResponder *r = wv.window.firstResponder;
  if (![r isKindOfClass:[NSView class]]) {
    return false;
  }
  return [(NSView *)r isDescendantOf:wv];
}

// Forward non-clipboard editing shortcuts only; copy/cut/paste stay sealed out of cards.
bool tb_canvas_edit(void *handle, const char *command) {
  if (!handle || !command) {
    return false;
  }
  TBCanvasHost *host = (__bridge TBCanvasHost *)handle;
  if (!host.webView || !tb_canvas_has_keyboard(handle)) {
    return false;
  }
  SEL sel = NULL;
  if (strcmp(command, "selectAll") == 0) sel = @selector(selectAll:);
  else if (strcmp(command, "undo") == 0) sel = @selector(undo:);
  else if (strcmp(command, "redo") == 0) sel = @selector(redo:);
  if (!sel) {
    return false;
  }
  return [NSApp sendAction:sel to:nil from:host.webView];
}

// For specs (the automation build's canvasWheel): mouse-wheel notches handed
// to the board's window at a point in this view (top-left origin), through
// AppKit's own dispatch, as a notched wheel sends them. The real pointer never
// moves, so this runs on a check host's desktop, locked or not.
void tb_canvas_debug_wheel(void *handle, double x, double y, int32_t notches) {
  if (!handle || notches == 0) {
    return;
  }
  TBCanvasHost *host = (__bridge TBCanvasHost *)handle;
  NSWindow *window = host.webView.window;
  if (!window) {
    return;
  }
  TBCanvasWebView *wv = host.webView;
  NSPoint inView = NSMakePoint(x, wv.isFlipped ? y : NSHeight(wv.bounds) - y);
  NSPoint inWindow = [wv convertPoint:inView toView:nil];
  // A windowless event's locationInWindow is its screen point (bottom-left
  // origin): put it where that reads as the point in the window.
  double screenH = NSMaxY(NSScreen.screens.firstObject.frame);
  int32_t step = notches > 0 ? 1 : -1;
  for (int32_t i = 0; i < abs(notches); i++) {
    CGEventRef e = CGEventCreateScrollWheelEvent2(NULL, kCGScrollEventUnitLine, 1, step, 0, 0);
    if (!e) {
      return;
    }
    CGEventSetLocation(e, CGPointMake(inWindow.x, screenH - inWindow.y));
    // No keys held, whatever the session thinks is down.
    CGEventSetFlags(e, 0);
    NSEvent *ev = [NSEvent eventWithCGEvent:e];
    CFRelease(e);
    [window sendEvent:ev];
  }
}

// For specs: how far each live card's page has scrolled, as JSON
// ({"<card token>": scrollTop}). Reads what the last call asked each card for
// and asks again, so call it until it settles. Valid until the next call.
const char *tb_canvas_debug_card_scrolls(void *handle) {
  if (!handle) {
    return "{}";
  }
  TBCanvasHost *host = (__bridge TBCanvasHost *)handle;
  TBCanvasWebView *wv = host.webView;
  for (NSString *token in wv.cardFrames.allKeys) {
    WKFrameInfo *frame = wv.cardFrames[token];
    __weak TBCanvasWebView *weakView = wv;
    [wv evaluateJavaScript:@"(document.scrollingElement || document.documentElement).scrollTop"
                   inFrame:frame
            inContentWorld:WKContentWorld.defaultClientWorld
         completionHandler:^(id result, NSError *error) {
           if (!error && [result isKindOfClass:[NSNumber class]]) {
             weakView.cardScrolls[token] = result;
           }
         }];
  }
  NSData *json = [NSJSONSerialization dataWithJSONObject:wv.cardScrolls options:0 error:nil];
  wv.cardScrollsJSON = json ? [[NSString alloc] initWithData:json encoding:NSUTF8StringEncoding] : @"{}";
  return wv.cardScrollsJSON.UTF8String;
}

void tb_canvas_close(void *handle) {
  if (!handle) {
    return;
  }
  TBCanvasHost *host = (__bridge_transfer TBCanvasHost *)handle;
  [host close];
}
