// The quilt over the window: the celebration as a square is sewn on, the
// quilt as it hangs, and the share animation with its buttons. A view of its
// own, so its frames redraw it and the window's root, never the sidebar or
// the transcript (as confetti.rs).
use super::art::{ShareArtist, Sheet, Sprites};
use super::paint::{self, Stage};
use crate::app::Threadbear;
use crate::highlights::tipped;
use crate::icons;
use gpui_kit::component::{h_flex, v_flex, Sizable as _};
use gpui_kit::prelude::*;
use gpui_kit::*;
use std::path::PathBuf;
use std::sync::Arc;
use std::time::{Duration, Instant};
use threadbear_core::quilt::{self as rules, beat, Camera, Quilt, Share, SQUARES};

/// The quilt's own colours, the same in the light look: it's always on a
/// dark page.
const WHITE: u32 = 0xf2f2f3;
const MUTED: u32 = 0xa5a5ab;
const BLUE: u32 = 0x0a84ff;
const GREEN: u32 = 0x32d74b;

/// Sizes in the mockup's 1280 by 820 window, scaled to this one.
const QUILT: f32 = 560.;
const GAP: f32 = 112.;
const SIDE: f32 = 400.;
const SHARE: (f32, f32) = (800., 450.);

#[derive(Clone, Copy, Debug, PartialEq)]
pub(crate) enum Page {
    Celebration(usize),
    Hanging,
    Share,
}

/// The share animation's video, made the first time it's asked for.
#[derive(Default)]
enum Video {
    #[default]
    No,
    Making,
    Made(PathBuf),
    Failed,
}

/// What the video's for, once it's made.
#[derive(Clone, Copy, PartialEq)]
enum For {
    Copy,
    Save,
    Post,
}

/// Which share button says what it did, for a moment.
#[derive(Clone, Copy, PartialEq)]
enum Done {
    CopiedVideo,
    CopiedPicture,
    Posted,
}

#[derive(Default)]
struct Sharing {
    artist: Option<Arc<ShareArtist>>,
    share: Option<Share>,
    front: Option<Arc<RenderImage>>,
    /// The frame before, kept until the next one's up: the window may still
    /// be drawing it.
    before: Option<Arc<RenderImage>>,
    drawing: bool,
    /// Where in the animation the newest frame is from, so a held one is drawn
    /// only once.
    drawn_at: Option<f32>,
    video: Video,
    wanted: Option<For>,
    saved: Option<PathBuf>,
    done: Option<Done>,
}

pub(crate) struct QuiltView {
    app: WeakEntity<Threadbear>,
    quilt: Quilt,
    pub(crate) page: Page,
    /// The square being celebrated, the last to go on when it's shared.
    celebrated: Option<usize>,
    sheet: Option<Arc<Sheet>>,
    sprites: Option<Sprites>,
    /// When the page's motion started: once its pictures are ready.
    started: Option<Instant>,
    /// The thread's pulled tight: the words are up and the square's seen.
    pulled: bool,
    hovered: Option<usize>,
    lifted: [f32; SQUARES],
    last_frame: Instant,
    sharing: Sharing,
    focus: FocusHandle,
    /// The seconds to draw at, for scripts' pictures.
    pub(crate) held_at: Option<f32>,
}

impl QuiltView {
    pub(crate) fn new(
        app: WeakEntity<Threadbear>,
        quilt: Quilt,
        page: Page,
        cx: &mut Context<Self>,
    ) -> Self {
        let celebrated = match page {
            Page::Celebration(square) => Some(square),
            _ => None,
        };
        let mut view = QuiltView {
            app,
            quilt,
            page,
            celebrated,
            sheet: None,
            sprites: None,
            started: None,
            pulled: false,
            hovered: None,
            lifted: [0.; SQUARES],
            last_frame: Instant::now(),
            sharing: Sharing::default(),
            focus: cx.focus_handle(),
            held_at: None,
        };
        view.draw_sprites(cx);
        view
    }

    pub(crate) fn focus(&self) -> &FocusHandle {
        &self.focus
    }

    /// The runner's newest: a square earned meanwhile goes on.
    pub(crate) fn update_quilt(&mut self, quilt: Quilt, cx: &mut Context<Self>) {
        let earned = self.quilt.earned() != quilt.earned();
        self.quilt = quilt;
        if earned && self.page == Page::Hanging {
            self.draw_sprites(cx);
        }
        cx.notify();
    }

    fn draw_sprites(&mut self, cx: &mut Context<Self>) {
        let (earned, new) = (self.quilt.earned(), self.celebrated);
        let sheet = self.sheet.clone();
        let drawn = cx.background_executor().spawn(async move {
            let sheet = match sheet {
                Some(sheet) => sheet,
                None => Arc::new(Sheet::read()?),
            };
            let sprites = Sprites::draw(&sheet, &earned, new);
            Ok::<_, image::ImageError>((sheet, sprites))
        });
        cx.spawn(async move |this, cx| {
            let drawn = drawn.await;
            this.update(cx, |this, cx| match drawn {
                Ok((sheet, sprites)) => {
                    this.sheet = Some(sheet);
                    if let Some(old) = this.sprites.replace(sprites) {
                        old.all().for_each(|image| cx.drop_image(image, None));
                    }
                    if this.started.is_none() {
                        this.started = Some(Instant::now());
                        this.last_frame = Instant::now();
                    }
                    if this.page == Page::Share {
                        this.draw_share(cx);
                    }
                    cx.notify();
                }
                Err(e) => super::log(&format!("can't read its pictures: {e}")),
            })
            .ok();
        })
        .detach();
    }

    pub(crate) fn go(&mut self, page: Page, cx: &mut Context<Self>) {
        self.page = page;
        self.hovered = None;
        self.lifted = [0.; SQUARES];
        self.started = self.sprites.is_some().then(Instant::now);
        self.last_frame = Instant::now();
        if page == Page::Share {
            self.draw_share(cx);
        }
        if page == Page::Hanging {
            self.tell_seen(false, cx);
        }
        cx.notify();
    }

    /// Everything on it's been looked at, or what a celebration was for.
    fn tell_seen(&self, celebrating: bool, cx: &mut Context<Self>) {
        let app = self.app.clone();
        cx.defer(move |cx| {
            app.update(cx, |app, cx| app.mark_quilt_seen(celebrating, cx))
                .ok();
        });
    }

    fn draw_share(&mut self, cx: &mut Context<Self>) {
        let Some(sheet) = self.sheet.clone() else {
            return;
        };
        let threads = self
            .celebrated
            .and_then(rules::count_of)
            .unwrap_or(self.quilt.stats.threads);
        let share = Share::new(&Share::order(&self.quilt, self.celebrated), threads);
        self.sharing.share = Some(share.clone());
        self.sharing.video = Video::No;
        self.sharing.saved = None;
        self.sharing.drawn_at = None;
        // Twice the points of a 600 point preview, and the size it's copied at.
        let scale = 4. / 3.;
        let made = cx
            .background_executor()
            .spawn(async move { ShareArtist::new(sheet, share, scale) });
        cx.spawn(async move |this, cx| {
            let artist = Arc::new(made.await);
            this.update(cx, |this, cx| {
                this.sharing.artist = Some(artist);
                this.started = Some(Instant::now());
                cx.notify();
            })
            .ok();
        })
        .detach();
    }

    pub(crate) fn close(&mut self, cx: &mut Context<Self>) {
        let app = self.app.clone();
        cx.defer(move |cx| {
            app.update(cx, |app, cx| app.close_quilt(cx)).ok();
        });
    }

    /// Gives the pictures' memory back, as it closes.
    pub(crate) fn drop_pictures(&mut self, cx: &mut Context<Self>) {
        let sharing = std::mem::take(&mut self.sharing);
        let shares = [sharing.front, sharing.before].into_iter().flatten();
        let sprites = self.sprites.take().into_iter().flat_map(Sprites::all);
        for image in shares.chain(sprites) {
            cx.drop_image(image, None);
        }
    }

    fn seconds(&self, now: Instant) -> f32 {
        self.held_at.unwrap_or_else(|| {
            self.started
                .map_or(0., |at| now.duration_since(at).as_secs_f32())
        })
    }

    /// A click on the page: hurries the sewing along, or closes.
    fn click_behind(&mut self, cx: &mut Context<Self>) {
        if matches!(self.page, Page::Celebration(_)) && !self.pulled {
            if let Some(tight) = Instant::now().checked_sub(Duration::from_secs_f32(beat::TIGHT)) {
                self.started = Some(tight);
            }
            cx.notify();
        } else {
            self.close(cx);
        }
    }

    // The share buttons.

    /// The still picture as a PNG, made off the main thread and copied.
    fn copy_picture(&mut self, done: Done, cx: &mut Context<Self>) {
        let Some(artist) = self.sharing.artist.clone() else {
            return;
        };
        let png = cx.background_executor().spawn(async move { artist.png() });
        cx.spawn(async move |this, cx| {
            let Ok(png) = png.await else { return };
            this.update(cx, |this, cx| {
                cx.write_to_clipboard(ClipboardItem::new_image(&Image::from_bytes(
                    ImageFormat::Png,
                    png,
                )));
                if done == Done::Posted {
                    this.open_post(cx);
                }
                this.say_done(done, cx);
            })
            .ok();
        })
        .detach();
    }

    fn say_done(&mut self, done: Done, cx: &mut Context<Self>) {
        self.sharing.done = Some(done);
        cx.notify();
        cx.spawn(async move |this, cx| {
            cx.background_executor().timer(Duration::from_secs(3)).await;
            this.update(cx, |this, cx| {
                if this.sharing.done == Some(done) {
                    this.sharing.done = None;
                    cx.notify();
                }
            })
            .ok();
        })
        .detach();
    }

    /// X can't be handed a video, so it's copied and the post opened to paste
    /// it into.
    fn open_post(&self, cx: &mut Context<Self>) {
        let threads = self.sharing.share.as_ref().map_or(0, |s| s.threads);
        let text = format!("{} threads in Threadbear", rules::with_commas(threads));
        let text = text.replace(' ', "%20").replace(',', "%2C");
        crate::open_gate::open_web(&format!("https://x.com/intent/post?text={text}"), cx);
    }

    fn post(&mut self, cx: &mut Context<Self>) {
        if super::COPIES_FILES {
            self.with_video(For::Post, cx);
        } else {
            self.copy_picture(Done::Posted, cx);
        }
    }

    fn save(&mut self, cx: &mut Context<Self>) {
        if let Some(path) = &self.sharing.saved {
            let path = path.to_string_lossy().into_owned();
            crate::open_gate::reveal(&path, crate::open_gate::Origin::ThisMac, cx);
        } else {
            self.with_video(For::Save, cx);
        }
    }

    /// Makes the video if it isn't yet, off the main thread, then does what
    /// it was last wanted for.
    fn with_video(&mut self, wanted: For, cx: &mut Context<Self>) {
        self.sharing.wanted = Some(wanted);
        match &self.sharing.video {
            Video::Made(path) => return self.use_video(&path.clone(), cx),
            Video::Making => return cx.notify(),
            Video::No | Video::Failed => {}
        }
        let (Some(sheet), Some(share)) = (self.sheet.clone(), self.sharing.share.clone()) else {
            return;
        };
        self.sharing.video = Video::Making;
        let made = cx.background_executor().spawn(async move {
            let film = super::video_file::encode(sheet, &share).map_err(|e| e.to_string())?;
            super::keep_video(share.threads, &film).map_err(|e| e.to_string())
        });
        cx.spawn(async move |this, cx| {
            let made = made.await;
            this.update(cx, |this, cx| {
                match made {
                    Ok(path) => {
                        this.sharing.video = Video::Made(path.clone());
                        this.use_video(&path, cx);
                    }
                    Err(e) => {
                        super::log(&format!("can't make the video: {e}"));
                        this.sharing.video = Video::Failed;
                    }
                }
                cx.notify();
            })
            .ok();
        })
        .detach();
        cx.notify();
    }

    fn use_video(&mut self, path: &std::path::Path, cx: &mut Context<Self>) {
        match self.sharing.wanted.take() {
            Some(For::Copy) => {
                super::copy_file(path);
                self.say_done(Done::CopiedVideo, cx);
            }
            Some(For::Post) => {
                super::copy_file(path);
                self.open_post(cx);
                self.say_done(Done::Posted, cx);
            }
            Some(For::Save) => match super::save_to_downloads(path) {
                Ok(saved) => self.sharing.saved = Some(saved),
                Err(e) => {
                    super::log(&format!("can't save the video: {e}"));
                    self.sharing.video = Video::Failed;
                    self.sharing.wanted = Some(For::Save);
                }
            },
            None => {}
        }
        cx.notify();
    }

    /// A video button's words: what it does, or how that's going.
    fn video_words(&self, wanted: For, words: &'static str) -> &'static str {
        if self.sharing.wanted != Some(wanted) {
            return words;
        }
        match self.sharing.video {
            Video::Making => "Making the video…",
            Video::Failed => "Didn't work, try again",
            Video::No | Video::Made(_) => words,
        }
    }

    // Drawing.

    /// The next frame of the share animation, drawn off the main thread one
    /// at a time: a slow machine shows fewer rather than falling behind.
    fn next_share_frame(&mut self, still: bool, cx: &mut Context<Self>) {
        if self.sharing.drawing {
            return;
        }
        let (Some(artist), Some(share)) = (self.sharing.artist.clone(), &self.sharing.share) else {
            return;
        };
        let t = if still {
            self.held_at.unwrap_or(share.still_at())
        } else {
            self.seconds(Instant::now()) % share.length
        };
        if still && self.sharing.drawn_at == Some(t) {
            return;
        }
        self.sharing.drawing = true;
        self.sharing.drawn_at = Some(t);
        let drawn = cx
            .background_executor()
            .spawn(async move { artist.for_window(t) });
        cx.spawn(async move |this, cx| {
            let frame = drawn.await;
            this.update(cx, |this, cx| {
                this.sharing.drawing = false;
                if this.page != Page::Share {
                    return;
                }
                let old = this.sharing.front.replace(frame);
                if let Some(older) = std::mem::replace(&mut this.sharing.before, old) {
                    cx.drop_image(older, None);
                }
                cx.notify();
            })
            .ok();
        })
        .detach();
    }

    fn render_share(&mut self, viewport: Size<Pixels>, cx: &mut Context<Self>) -> AnyElement {
        let still = cx.reduce_motion() || self.held_at.is_some();
        self.next_share_frame(still, cx);
        let (w, h) = (f32::from(viewport.width), f32::from(viewport.height));
        let k = ((w - 100.) / SHARE.0)
            .min((h - 170.) / SHARE.1)
            .clamp(0.3, 1.3);
        let picture = div()
            .w(px(SHARE.0 * k))
            .h(px(SHARE.1 * k))
            .rounded(px(12.))
            .bg(rgb(0x0f2214))
            .overflow_hidden()
            .children(self.sharing.front.clone().map(|frame| {
                canvas(
                    |_, _, _| {},
                    move |bounds, _, window, _| {
                        window
                            .paint_image(bounds, bounds, Corners::all(px(12.)), frame, 0, false)
                            .ok();
                    },
                )
                .size_full()
            }));
        let done = self.sharing.done;
        let copy_video = match done {
            Some(Done::CopiedVideo) => "Copied",
            _ => self.video_words(For::Copy, "Copy video"),
        };
        let save = match self.sharing.saved {
            Some(_) => ("Show in Downloads", "Show the video in its folder"),
            None => (
                self.video_words(For::Save, "Save video"),
                "Save the video in Downloads",
            ),
        };
        let post = match done {
            Some(Done::Posted) => "Copied, paste it in",
            _ => self.video_words(For::Post, "Post on X"),
        };
        let copies = super::COPIES_FILES;
        let buttons = h_flex()
            .justify_center()
            .gap(px(10.))
            .children(copies.then(|| {
                button(
                    "quilt-copy-video",
                    copy_video,
                    "Copy the video, to paste into a post or a message",
                    true,
                )
                .on_click(cx.listener(|this, _, _, cx| this.with_video(For::Copy, cx)))
            }))
            .child(
                button(
                    "quilt-copy",
                    if done == Some(Done::CopiedPicture) {
                        "Copied"
                    } else {
                        "Copy picture"
                    },
                    "Copy the finished picture",
                    !copies,
                )
                .on_click(cx.listener(|this, _, _, cx| this.copy_picture(Done::CopiedPicture, cx))),
            )
            .child(
                button("quilt-save", save.0, save.1, false)
                    .on_click(cx.listener(|this, _, _, cx| this.save(cx))),
            )
            .child(
                button(
                    "quilt-post",
                    post,
                    if copies {
                        "Copy the video and open a post to paste it into"
                    } else {
                        "Copy the picture and open a post to paste it into"
                    },
                    false,
                )
                .on_click(cx.listener(|this, _, _, cx| this.post(cx))),
            );
        v_flex()
            .id("quilt-share")
            .occlude()
            .on_mouse_down(MouseButton::Left, |_, _, cx| cx.stop_propagation())
            .p(px(20.))
            .gap(px(16.))
            .rounded(px(18.))
            .bg(rgb(0x262628))
            .border_1()
            .border_color(rgb(0x414145))
            .shadow_lg()
            .child(picture)
            .child(buttons)
            .into_any_element()
    }

    /// The words and buttons beside the quilt, once the thread's tight.
    fn celebration_words(&self, square: usize, t: f32, k: f32, cx: &mut Context<Self>) -> Div {
        let since = if cx.reduce_motion() {
            9.
        } else {
            t - beat::TIGHT
        };
        let threads = rules::count_of(square).unwrap_or(self.quilt.stats.threads);
        let stats = self.quilt.stats;
        let stat = |n: u64, what: &'static str| {
            (n > 1).then(|| {
                v_flex()
                    .child(
                        div()
                            .text_size(px(24. * k))
                            .line_height(px(30. * k))
                            .font_weight(FontWeight::BOLD)
                            .child(rules::with_commas(n)),
                    )
                    .child(
                        div()
                            .text_size(px(13. * k))
                            .text_color(rgb(MUTED))
                            .child(what),
                    )
            })
        };
        let buttons = h_flex()
            .gap(px(10.))
            .child(
                button("quilt-to-share", "Share", "Share your quilt", true)
                    .on_click(cx.listener(|this, _, _, cx| this.go(Page::Share, cx))),
            )
            .child(
                button("quilt-to-hanging", "My quilt", "See every square", false).on_click(
                    cx.listener(|this, _, _, cx| {
                        this.celebrated = None;
                        this.go(Page::Hanging, cx)
                    }),
                ),
            );
        v_flex()
            .child(line(since, 0, 0., k).child(heading(
                format!("{} threads", rules::with_commas(threads)),
                44. * rules::heading_scale(since),
                k,
            )))
            .child(
                line(since, 1, 10., k)
                    .text_size(px(16. * k))
                    .text_color(rgb(MUTED))
                    .child(rules::line_for(threads)),
            )
            .child(
                line(since, 2, 26., k).child(
                    h_flex()
                        .gap(px(30. * k))
                        .children(stat(stats.days_in_a_row, "days in a row"))
                        .children(stat(stats.most_in_a_day, "in one day"))
                        .children(stat(stats.agents, "different agents")),
                ),
            )
            .child(line(since, 3, 28., k).child(buttons))
    }

    fn hanging_words(&self, t: f32, k: f32, cx: &mut Context<Self>) -> Div {
        if let Some(square) = self.hovered {
            let design = rules::DESIGNS[square];
            let progress = self.quilt.squares[square].progress;
            return v_flex()
                .child(heading(design.name.to_owned(), 34., k))
                .child(
                    div()
                        .mt(px(8. * k))
                        .text_size(px(16. * k))
                        .text_color(rgb(MUTED))
                        .child(design.how),
                )
                .children(progress.filter(|p| p.of > 0).map(|p| {
                    let part = (p.have as f32 / p.of as f32).clamp(0., 1.);
                    div()
                        .mt(px(16. * k))
                        .w(px(240. * k))
                        .h(px(4. * k))
                        .rounded_full()
                        .bg(rgb(0x444444))
                        .child(
                            div()
                                .h_full()
                                .w(relative(part))
                                .rounded_full()
                                .bg(rgb(GREEN)),
                        )
                }));
        }
        let since = if cx.reduce_motion() { 9. } else { t };
        let left: Vec<usize> = (0..SQUARES).filter(|i| !self.quilt.is_earned(*i)).collect();
        let gap = if left.len() > 8 { 6. } else { 13. };
        let rows = left.iter().map(|i| {
            let so_far = self.quilt.squares[*i].progress;
            h_flex()
                .justify_between()
                .text_size(px(14. * k))
                .child(
                    div()
                        .font_weight(FontWeight::SEMIBOLD)
                        .child(rules::DESIGNS[*i].how),
                )
                .children(so_far.map(|p| {
                    div()
                        .text_color(rgb(MUTED))
                        .child(format!("{} so far", rules::with_commas(p.have)))
                }))
        });
        let count = self.quilt.earned_count();
        v_flex()
            .child(line(since, 0, 0., k).child(heading(format!("{count} of {SQUARES}"), 38., k)))
            .child(
                line(since, 1, 20., k)
                    .w(px(340. * k))
                    .child(v_flex().gap(px(gap * k)).children(rows)),
            )
            .when(count > 0, |s| {
                s.child(
                    line(since, 2, 28., k).child(
                        h_flex().child(
                            button("quilt-to-share", "Share", "Share your quilt", true)
                                .on_click(cx.listener(|this, _, _, cx| this.go(Page::Share, cx))),
                        ),
                    ),
                )
            })
    }

    /// The quilt with its words beside it.
    fn render_quilt(
        &mut self,
        now: Instant,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) -> AnyElement {
        let viewport = window.viewport_size();
        let (w, h) = (f32::from(viewport.width), f32::from(viewport.height));
        let across = QUILT + GAP + SIDE;
        let k = ((w - 90.) / across)
            .min((h - 120.) / QUILT)
            .clamp(0.3, 1.35);
        let (left, top) = ((w - across * k) / 2., (h - QUILT * k) / 2.);
        let square = QUILT * k / rules::SIDE as f32;
        let middle = point(px(left + QUILT * k / 2.), px(top + QUILT * k / 2.));
        let still = cx.reduce_motion();
        let mut t = self.seconds(now);
        let mut moving = false;
        let (words, patches, camera, paper) = match self.page {
            Page::Celebration(new) => {
                if still {
                    t = t.max(beat::END);
                }
                moving = !still && t < beat::TIGHT + 0.3 + rules::PAPER;
                if t >= beat::TIGHT && !self.pulled && self.sprites.is_some() {
                    self.pulled = true;
                    self.tell_seen(true, cx);
                }
                let (col, row) = rules::place(new);
                let at = (left + (col + 0.5) * square, top + (row + 0.5) * square);
                let paper: Vec<rules::Paper> = rules::cannons(at, (w, h))
                    .iter()
                    .enumerate()
                    .filter(|_| !still)
                    .flat_map(|(i, cannon)| {
                        rules::paper(cannon, 40 + i as u64, t - beat::TIGHT - cannon.delay)
                    })
                    .collect();
                (
                    (t >= beat::TIGHT).then(|| self.celebration_words(new, t, k, cx)),
                    rules::celebration(t, new, &self.quilt.earned()),
                    rules::camera(t, new),
                    paper,
                )
            }
            _ => {
                let since = now.duration_since(self.last_frame).as_secs_f32().min(0.1);
                for (i, up) in self.lifted.iter_mut().enumerate() {
                    let to = if self.hovered == Some(i) { 1. } else { 0. };
                    let left = to - *up;
                    if left.abs() < 0.004 || still {
                        *up = to;
                    } else {
                        *up += left * (1. - (-since * 16.).exp());
                        moving = true;
                    }
                }
                moving |= !still && t < 1.2;
                (
                    Some(self.hanging_words(t, k, cx)),
                    rules::hanging(&self.quilt.earned(), &self.lifted),
                    Camera::STILL,
                    Vec::new(),
                )
            }
        };
        self.last_frame = now;
        if moving && self.held_at.is_none() {
            window.request_animation_frame();
        }
        let Some(sprites) = self.sprites.clone() else {
            return div().into_any_element();
        };
        let stage = Stage {
            middle,
            square,
            camera,
        };
        let fluff = match self.page {
            Page::Celebration(new) if !still => rules::fluff(t, new),
            _ => Vec::new(),
        };
        let drawn = canvas(
            |_, _, _| {},
            move |_, _, window, _| {
                paint::quilt(&stage, &sprites, &patches, t, window);
                paint::fluff(&stage, &fluff, window);
            },
        );
        let hanging = self.page == Page::Hanging;
        div()
            .absolute()
            .top_0()
            .left_0()
            .size_full()
            // Comes up out of the dark as it opens.
            .child(
                div()
                    .absolute()
                    .top_0()
                    .left_0()
                    .size_full()
                    .opacity(camera.opacity)
                    .child(drawn.size_full()),
            )
            .when(hanging, |s| {
                s.child(
                    div()
                        .id("quilt-squares")
                        .absolute()
                        .left(px(left))
                        .top(px(top))
                        .size(px(QUILT * k))
                        .on_mouse_down(MouseButton::Left, |_, _, cx| cx.stop_propagation())
                        .on_mouse_move(cx.listener(move |this, e: &MouseMoveEvent, _, cx| {
                            let col = (f32::from(e.position.x) - left) / square;
                            let row = (f32::from(e.position.y) - top) / square;
                            let side = 0. ..rules::SIDE as f32;
                            let on = (side.contains(&col) && side.contains(&row))
                                .then(|| row as usize * rules::SIDE + col as usize);
                            this.point_at(on, cx);
                        }))
                        .on_hover(cx.listener(|this, over: &bool, _, cx| {
                            if !over {
                                this.point_at(None, cx);
                            }
                        })),
                )
            })
            .children(words.map(|words| {
                // Held in the middle of the quilt's height.
                div()
                    .absolute()
                    .left(px(left + (QUILT + GAP) * k))
                    .top(px(top))
                    .w(px(SIDE * k))
                    .h(px(QUILT * k))
                    .flex()
                    .flex_col()
                    .justify_center()
                    .text_color(rgb(WHITE))
                    .child(words)
            }))
            .child(
                canvas(
                    |_, _, _| {},
                    move |_, _, window, _| paint::paper(&paper, window),
                )
                .absolute()
                .top_0()
                .left_0()
                .size_full(),
            )
            .into_any_element()
    }

    pub(crate) fn point_at(&mut self, square: Option<usize>, cx: &mut Context<Self>) {
        if self.hovered != square {
            self.hovered = square;
            self.last_frame = Instant::now();
            cx.notify();
        }
    }

    #[cfg(feature = "automation")]
    pub(crate) fn dump(&self) -> serde_json::Value {
        let page = match self.page {
            Page::Celebration(_) => "celebration",
            Page::Hanging => "hanging",
            Page::Share => "share",
        };
        serde_json::json!({
            "page": page,
            "celebrating": self.celebrated.map(|i| rules::DESIGNS[i].id),
            "drawn": self.sprites.is_some(),
            "sewn": self.pulled,
            "pointedAt": self.hovered.map(|i| rules::DESIGNS[i].name),
            "shareFrame": self.sharing.front.is_some(),
            "saved": self.sharing.saved.as_ref().map(|p| p.to_string_lossy().into_owned()),
        })
    }
}

impl Render for QuiltView {
    fn render(&mut self, window: &mut Window, cx: &mut Context<Self>) -> impl IntoElement {
        let now = Instant::now();
        let viewport = window.viewport_size();
        let body = if self.page == Page::Share {
            div()
                .size_full()
                .flex()
                .items_center()
                .justify_center()
                .child(self.render_share(viewport, cx))
                .into_any_element()
        } else {
            self.render_quilt(now, window, cx)
        };
        let close = tipped(
            div()
                .id("quilt-close")
                .size(px(30.))
                .flex()
                .items_center()
                .justify_center()
                .rounded(px(8.))
                .cursor_pointer()
                .hover(|s| s.bg(white().opacity(0.1)))
                .on_mouse_down(MouseButton::Left, |_, _, cx| cx.stop_propagation())
                .child(
                    icons::symbol("xmark")
                        .with_size(px(14.))
                        .text_color(rgb(MUTED)),
                ),
            "Close the quilt",
        )
        .on_click(cx.listener(|this, _, _, cx| this.close(cx)));
        div()
            .id("quilt")
            .absolute()
            .top_0()
            .left_0()
            .w(viewport.width)
            .h(viewport.height)
            .bg(rgba(0x080909e0))
            .occlude()
            .track_focus(&self.focus)
            .key_context("Quilt")
            .on_key_down(cx.listener(|this, e: &KeyDownEvent, _, cx| {
                if e.keystroke.key == "escape" {
                    cx.stop_propagation();
                    this.close(cx);
                }
            }))
            .on_mouse_down(
                MouseButton::Left,
                cx.listener(|this, _: &MouseDownEvent, _, cx| {
                    cx.stop_propagation();
                    this.click_behind(cx);
                }),
            )
            .child(body)
            .child(div().absolute().top(px(16.)).right(px(16.)).child(close))
    }
}

fn heading(text: String, size: f32, k: f32) -> Div {
    div()
        .text_size(px(size * k))
        .line_height(px(size * 1.1 * k))
        .font_weight(FontWeight::BOLD)
        .whitespace_nowrap()
        .child(text)
}

/// A line of the words, on its way up into place: the `nth` of them, `above`
/// points under the last.
fn line(since: f32, nth: usize, above: f32, k: f32) -> Div {
    let on = rules::line_in(since, nth);
    div()
        .mt(px(above * k))
        .relative()
        .top(px((1. - on) * 14. * k))
        .opacity(rules::along(since - nth as f32 * 0.08, 0., 0.3))
}

fn button(
    id: &'static str,
    label: &'static str,
    tip: &'static str,
    main: bool,
) -> gpui_kit::base::ObservedElement<Stateful<Div>> {
    let fill: Hsla = if main { rgb(BLUE) } else { rgb(0x3a3a3d) }.into();
    let lit = Hsla {
        l: (fill.l * 1.15).min(1.),
        ..fill
    };
    tipped(
        div()
            .id(id)
            .h(px(36.))
            .px(px(18.))
            .flex()
            .items_center()
            .rounded(px(9.))
            .bg(fill)
            .hover(move |s| s.bg(lit))
            .active(|s| s.opacity(0.8))
            .cursor_pointer()
            .text_size(px(14.))
            .text_color(white())
            .font_weight(FontWeight::SEMIBOLD)
            .whitespace_nowrap()
            .on_mouse_down(MouseButton::Left, |_, _, cx| cx.stop_propagation())
            .child(label),
        tip,
    )
}
