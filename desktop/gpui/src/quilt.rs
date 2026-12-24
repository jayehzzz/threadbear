// The quilt: felt squares earned as you go (docs/protocol/quilt.md, an
// experiment). This is the app's side of it: asking the runner, choosing when
// to celebrate a square, the small note, and opening the quilt over the
// window (quilt/view.rs) from the left bar and ⌘K. The rules, timing and
// geometry are core's quilt.rs.
//
// The runner only holds its own threads, so it's told how many there are
// across every runner, once they've all been heard from. A thousand threads
// and up takes the window over; everything else is a note at the top. Neither
// comes while Mike's away, typing, or anything else is up.
mod art;
mod paint;
mod video_file;
mod view;

use crate::a11y::A11yRole as _;
use crate::app::Threadbear;
use crate::style::{self, px};
use crate::tips::Tip as _;
use crate::{call, call_action};
use gpui_kit::base::TestSupportExt as _;
use gpui_kit::prelude::*;
use gpui_kit::*;
use serde_json::{json, Value};
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::{Duration, Instant};
use threadbear_core::quilt::{self as rules, Moment, Quilt};
use view::{Page, QuiltView};

/// A celebration waits for a pause this long, so it doesn't land on someone
/// mid-sentence.
const PAUSE: f64 = 3.;
const NOTE_FOR: Duration = Duration::from_secs(6);

#[derive(Default)]
pub(crate) struct QuiltState {
    /// The runner's answered since it connected, on or not.
    pub(crate) loaded: bool,
    /// None while the experiment's off.
    pub(crate) quilt: Option<Quilt>,
    view: Option<Entity<QuiltView>>,
    /// What had the keyboard before the quilt came up.
    before: Option<FocusHandle>,
    /// The small note, and its square.
    pub(crate) note: Option<(usize, Entity<NoteSquare>)>,
    /// Waiting for a good moment.
    waiting: bool,
    asked: u64,
    /// The count the runner was last told.
    told: Option<usize>,
    /// A script asked for moments, which otherwise only the installed app on
    /// real data has.
    #[cfg(feature = "automation")]
    scripted: bool,
}

impl QuiltState {
    pub(crate) fn is_open(&self) -> bool {
        self.view.is_some()
    }

    pub(crate) fn is_scripted(&self) -> bool {
        #[cfg(feature = "automation")]
        return self.scripted;
        #[cfg(not(feature = "automation"))]
        false
    }
}

impl Threadbear {
    pub(crate) fn quilt_on(&self) -> bool {
        self.quilt.quilt.is_some()
    }

    /// A square nobody's looked at yet: the left-bar button's dot.
    pub(crate) fn has_new_square(&self) -> bool {
        self.quilt
            .quilt
            .as_ref()
            .is_some_and(|q| !q.unseen().is_empty())
    }

    /// The runner may have changed, or restarted: ask again.
    pub(crate) fn quilt_connected(&mut self, cx: &mut Context<Self>) {
        self.quilt.told = None;
        self.tell_quilt_count(cx);
    }

    /// Tells the runner how many threads there are when that's changed. Not
    /// before every runner's been heard from: a count short of the truth
    /// would celebrate a milestone long gone.
    pub(crate) fn tell_quilt_count(&mut self, cx: &mut Context<Self>) {
        if !self.sidebar.loaded || !self.remote.heard {
            return;
        }
        let threads = self.milestone_count();
        if self.quilt.told != Some(threads) {
            self.quilt.told = Some(threads);
            self.load_quilt(cx);
        }
    }

    fn load_quilt(&mut self, cx: &mut Context<Self>) {
        let params = json!({ "threads": self.milestone_count() });
        let answer = call(self.client.clone(), "quilt.get", params);
        self.take_quilt(answer, cx);
    }

    /// Marks squares shown or seen, here at once and on the runner.
    fn mark_quilt(&mut self, method: &'static str, squares: &[usize], cx: &mut Context<Self>) {
        let Some(quilt) = self.quilt.quilt.as_mut() else {
            return;
        };
        for square in squares {
            quilt.squares[*square].shown = true;
            quilt.squares[*square].seen |= method == "quilt.seen";
        }
        let ids: Vec<&str> = squares.iter().map(|i| rules::DESIGNS[*i].id).collect();
        let answer = call_action(self.client.clone(), method, json!({ "ids": ids }));
        self.take_quilt(answer, cx);
        cx.notify();
    }

    pub(crate) fn mark_quilt_seen(&mut self, celebrating: bool, cx: &mut Context<Self>) {
        let seen = if celebrating {
            Quilt::seen_celebrating
        } else {
            Quilt::unseen
        };
        let unseen = self.quilt.quilt.as_ref().map(seen);
        if let Some(unseen) = unseen.filter(|u| !u.is_empty()) {
            self.mark_quilt("quilt.seen", &unseen, cx);
        }
    }

    fn take_quilt(
        &mut self,
        answer: impl std::future::Future<Output = Result<Value, crate::RpcError>> + 'static,
        cx: &mut Context<Self>,
    ) {
        self.quilt.asked += 1;
        let asked = self.quilt.asked;
        cx.spawn(async move |this, cx| {
            let answer = answer.await;
            this.update(cx, |this, cx| {
                if this.quilt.asked != asked {
                    return;
                }
                match answer {
                    Ok(v) => this.set_quilt(Quilt::decode(&v), cx),
                    // A runner from before the quilt.
                    Err(e) if e.code == -32601 => this.set_quilt(None, cx),
                    // Not connected, say: asked again once it is.
                    Err(_) => {}
                }
            })
            .ok();
        })
        .detach();
    }

    /// `quilt.updated`: the whole thing again.
    pub(crate) fn quilt_updated(&mut self, params: &Value, cx: &mut Context<Self>) {
        // An answer still on its way was read before this.
        self.quilt.asked += 1;
        self.set_quilt(Quilt::decode(params), cx);
    }

    fn set_quilt(&mut self, quilt: Option<Quilt>, cx: &mut Context<Self>) {
        self.quilt.loaded = true;
        match (&quilt, self.quilt.view.clone()) {
            (Some(quilt), Some(view)) => {
                let quilt = quilt.clone();
                view.update(cx, |view, cx| view.update_quilt(quilt, cx));
            }
            // Switched off with it open.
            (None, Some(_)) => self.close_quilt(cx),
            _ => {}
        }
        self.quilt.quilt = quilt;
        self.consider_quilt(cx);
        // One held back until it was known whether the quilt has it.
        self.consider_milestone(cx);
        cx.notify();
    }

    /// Whether this is a good moment: he's here and nothing else is up, and
    /// for the whole window, his hands are still.
    fn can_show_quilt(&self, moment: Moment, cx: &App) -> bool {
        let idle = self.milestone_idle_seconds();
        let here = self.milestone.active && idle < 60.;
        let toast = self.archived_note.is_some()
            || self.inbox_end_note.is_some()
            || self.import_note.is_some()
            || self.milestone.note.is_some()
            || self.quilt.note.is_some();
        let covered = self.quilt.is_open()
            || self.hello.at.is_some()
            || self.tour.tour.is_on()
            || self.updates_panel.tour.is_open()
            || self.anything.is_some()
            || self.share_popover.is_some()
            || self.side.read(cx).viewer.is_open();
        let still =
            self.quilt.is_scripted() || idle >= PAUSE || !matches!(moment, Moment::Celebration(_));
        here && !toast && !covered && still
    }

    /// Shows the next square owed, once it's a good moment.
    pub(crate) fn consider_quilt(&mut self, cx: &mut Context<Self>) {
        let owed = |this: &Self| this.quilt.quilt.as_ref().and_then(Quilt::next_moment);
        if self.quilt.waiting
            || owed(self).is_none()
            || !(self.milestone.is_enabled() || self.quilt.is_scripted())
        {
            return;
        }
        self.quilt.waiting = true;
        cx.spawn(async move |this, cx| loop {
            cx.background_executor()
                .timer(Duration::from_millis(400))
                .await;
            let more = this.update(cx, |this, cx| {
                let Some(moment) = owed(this) else {
                    this.quilt.waiting = false;
                    return false;
                };
                if this.can_show_quilt(moment, cx) {
                    match moment {
                        Moment::Celebration(square) => {
                            this.mark_quilt("quilt.shown", &[square], cx);
                            this.open_quilt(Page::Celebration(square), cx);
                        }
                        Moment::Note(square) => {
                            this.mark_quilt("quilt.shown", &[square], cx);
                            this.show_quilt_note(square, cx);
                        }
                    }
                }
                true
            });
            if !more.unwrap_or(false) {
                break;
            }
        })
        .detach();
    }

    fn show_quilt_note(&mut self, square: usize, cx: &mut Context<Self>) {
        let view = cx.new(|cx| NoteSquare::new(square, cx));
        self.quilt.note = Some((square, view));
        cx.notify();
        cx.spawn(async move |this, cx| {
            cx.background_executor().timer(NOTE_FOR).await;
            loop {
                let up = this
                    .update(cx, |this, cx| {
                        if this.quilt.note.as_ref().is_none_or(|(i, _)| *i != square) {
                            return false;
                        }
                        // Gone back to it, or away from the Mac: it waits.
                        let here = this.milestone.active && this.milestone_idle_seconds() <= 5.;
                        if here && !this.toast_hovered {
                            this.clear_quilt_note(cx);
                            return false;
                        }
                        true
                    })
                    .unwrap_or(false);
                if !up {
                    break;
                }
                cx.background_executor()
                    .timer(Duration::from_millis(300))
                    .await;
            }
        })
        .detach();
    }

    fn clear_quilt_note(&mut self, cx: &mut Context<Self>) {
        if let Some((_, view)) = self.quilt.note.take() {
            view.update(cx, |view, cx| view.drop_picture(cx));
            self.toast_hovered = false;
            cx.notify();
        }
    }

    /// The quilt as it hangs, from the left bar, ⌘K or the note.
    pub(crate) fn show_quilt(&mut self, cx: &mut Context<Self>) {
        if !self.quilt_on() || self.quilt.is_open() {
            return;
        }
        self.clear_quilt_note(cx);
        // Its progress may have moved on: that alone sends no update.
        self.load_quilt(cx);
        self.open_quilt(Page::Hanging, cx);
        self.mark_quilt_seen(false, cx);
    }

    fn open_quilt(&mut self, page: Page, cx: &mut Context<Self>) {
        let Some(quilt) = self.quilt.quilt.clone() else {
            return;
        };
        let app = cx.weak_entity();
        self.quilt.view = Some(cx.new(|cx| QuiltView::new(app, quilt, page, cx)));
        self.quilt.before = None;
        cx.notify();
    }

    pub(crate) fn close_quilt(&mut self, cx: &mut Context<Self>) {
        if let Some(view) = self.quilt.view.take() {
            view.update(cx, |view, cx| view.drop_pictures(cx));
            cx.notify();
        }
    }

    /// Over the whole window, and the keyboard with it. Drawn by the shell.
    pub(crate) fn render_quilt(
        &mut self,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) -> Option<AnyElement> {
        let Some(view) = self.quilt.view.clone() else {
            if let Some(before) = self.quilt.before.take() {
                window.focus(&before, cx);
                crate::web_panels::keyboard_to_app(window);
            }
            return None;
        };
        let focus = view.read(cx).focus().clone();
        if self.quilt.before.is_none() {
            self.quilt.before = window.focused(cx).filter(|f| *f != focus);
            if !focus.is_focused(window) {
                window.focus(&focus, cx);
                crate::web_panels::keyboard_to_app(window);
            }
        }
        Some(
            deferred(div().absolute().top_0().left_0().size_full().child(view))
                .with_priority(3)
                .into_any_element(),
        )
    }

    /// The small note for a square: sewing itself as it comes in.
    pub(crate) fn render_quilt_note(
        &self,
        square: usize,
        view: Entity<NoteSquare>,
        cx: &mut Context<Self>,
    ) -> AnyElement {
        let design = rules::DESIGNS[square];
        self.toast_capsule("quilt-note", cx)
            .gap(px(9.))
            .pl(px(6.))
            .py(px(5.))
            .rounded(px(14.))
            .test_support()
            .role(Role::Button)
            .aria_label("See your quilt")
            .tip("See your quilt")
            .cursor_pointer()
            .on_click(cx.listener(|this, _: &ClickEvent, _, cx| this.show_quilt(cx)))
            .child(view)
            .child(
                div()
                    .id("quilt-note-name")
                    .test_support()
                    .a11y_role(Role::GenericContainer)
                    .aria_label(design.name)
                    .font_weight(FontWeight::SEMIBOLD)
                    .child(design.name),
            )
            .child(
                div()
                    .text_color(style::secondary_text(cx))
                    .child(design.how),
            )
            .into_any_element()
    }

    #[cfg(feature = "automation")]
    pub(crate) fn quilt_dump(&self, cx: &App) -> Value {
        json!({
            "on": self.quilt_on(),
            "loaded": self.quilt.loaded,
            "earned": self.quilt.quilt.as_ref().map(Quilt::earned_count),
            "new": self.quilt.quilt.as_ref().map(|q| q.unseen().len()),
            "open": self.quilt.view.as_ref().map(|v| v.read(cx).dump()),
            "note": self.quilt.note.as_ref().map(|(i, _)| rules::DESIGNS[*i].name),
        })
    }
}

/// The note's square, sewn as the note comes in: a view of its own, so its
/// frames redraw nothing else.
pub(crate) struct NoteSquare {
    square: usize,
    picture: Option<Arc<RenderImage>>,
    started: Instant,
}

impl NoteSquare {
    fn new(square: usize, cx: &mut Context<Self>) -> Self {
        let drawn = cx
            .background_executor()
            .spawn(async move { art::note_picture(square) });
        cx.spawn(async move |this, cx| {
            let drawn = drawn.await;
            this.update(cx, |this, cx| {
                this.picture = drawn.ok();
                this.started = Instant::now();
                cx.notify();
            })
            .ok();
        })
        .detach();
        NoteSquare {
            square,
            picture: None,
            started: Instant::now(),
        }
    }

    fn drop_picture(&mut self, cx: &mut Context<Self>) {
        if let Some(picture) = self.picture.take() {
            cx.drop_image(picture, None);
        }
    }
}

impl Render for NoteSquare {
    fn render(&mut self, window: &mut Window, cx: &mut Context<Self>) -> impl IntoElement {
        let place = div().flex_none().size(px(40.));
        let Some(picture) = self.picture.clone() else {
            return place.into_any_element();
        };
        let t = if cx.reduce_motion() {
            rules::NOTE_STILL
        } else {
            self.started.elapsed().as_secs_f32()
        };
        if t < rules::NOTE_STILL {
            window.request_animation_frame();
        }
        let (sewn, scale) = rules::note_square(t);
        let shades = art::thread_colours(self.square);
        place
            .child(
                canvas(
                    |_, _, _| {},
                    move |bounds, _, window, _| {
                        paint::note(bounds, scale, &picture, sewn, shades, window)
                    },
                )
                .size_full(),
            )
            .into_any_element()
    }
}

fn log(message: &str) {
    threadbear_client::log::write("quilt", message);
}

/// Whether a file can be copied, to paste into a post or a message. GPUI's
/// clipboard only reads them, so Windows and Linux need code of their own;
/// there, the video is saved and the picture is what's copied.
pub(super) const COPIES_FILES: bool = cfg!(target_os = "macos");

#[cfg(target_os = "macos")]
fn copy_file(path: &Path) {
    use objc2_app_kit::{NSPasteboard, NSPasteboardTypeFileURL};
    use objc2_foundation::{NSString, NSURL};
    let url = NSURL::fileURLWithPath(&NSString::from_str(&path.to_string_lossy()));
    let Some(address) = url.absoluteString() else {
        return;
    };
    let board = NSPasteboard::generalPasteboard();
    board.clearContents();
    // SAFETY: AppKit's own constant, there for as long as the app runs.
    let _ = board.setString_forType(&address, unsafe { NSPasteboardTypeFileURL });
}

#[cfg(not(target_os = "macos"))]
fn copy_file(_path: &Path) {}

/// Writes the video to the app's own cache, where a copied one has to stay
/// until it's pasted.
fn keep_video(threads: u64, film: &[u8]) -> std::io::Result<PathBuf> {
    let dir = Path::new(&crate::files::home_dir()).join(if cfg!(target_os = "macos") {
        "Library/Caches/Threadbear/quilt"
    } else {
        ".cache/threadbear/quilt"
    });
    let path = dir.join(format!("threadbear-{threads}-threads.mp4"));
    threadbear_core::private_file::write(&path, film)?;
    Ok(path)
}

/// Copies the video to Downloads, not over one that's there.
fn save_to_downloads(film: &Path) -> std::io::Result<PathBuf> {
    let downloads = Path::new(&crate::files::home_dir()).join("Downloads");
    std::fs::create_dir_all(&downloads)?;
    save_beside(&downloads, film)
}

fn save_beside(dir: &Path, film: &Path) -> std::io::Result<PathBuf> {
    let name = film.file_stem().unwrap_or_default().to_string_lossy();
    for n in 1..1000 {
        let path = dir.join(if n == 1 {
            format!("{name}.mp4")
        } else {
            format!("{name}-{n}.mp4")
        });
        match std::fs::File::create_new(&path) {
            Ok(mut file) => {
                std::io::copy(&mut std::fs::File::open(film)?, &mut file)?;
                return Ok(path);
            }
            Err(e) if e.kind() == std::io::ErrorKind::AlreadyExists => {}
            Err(e) => return Err(e),
        }
    }
    Err(std::io::ErrorKind::AlreadyExists.into())
}

/// `{"cmd":"quilt"}`: opens a page (`hanging`, `share`, or a square's id to
/// celebrate), holds its motion at `at` seconds for a picture, points at a
/// square, or turns the moments on as the installed app has them.
#[cfg(feature = "automation")]
pub(crate) fn automation(app: &Entity<Threadbear>, cmd: &Value, cx: &mut App) -> Value {
    app.update(cx, |this, cx| {
        if let Some(on) = cmd["moments"].as_bool() {
            this.quilt.scripted = on;
            this.milestone.active = cmd["active"].as_bool().unwrap_or(true);
            this.consider_quilt(cx);
        }
        let place = |id: &str| rules::DESIGNS.iter().position(|d| d.id == id);
        if let Some(page) = cmd["open"].as_str() {
            this.close_quilt(cx);
            let page = match page {
                "hanging" => Page::Hanging,
                "share" => Page::Share,
                id => match place(id) {
                    Some(square) => Page::Celebration(square),
                    None => return json!({ "error": format!("no square {id}") }),
                },
            };
            this.open_quilt(page, cx);
        }
        let Some(view) = this.quilt.view.clone() else {
            return json!("ok quilt");
        };
        view.update(cx, |view, cx| {
            if !cmd["at"].is_null() {
                view.held_at = cmd["at"].as_f64().map(|t| t as f32);
            }
            if let Some(id) = cmd["pointAt"].as_str() {
                view.point_at(place(id), cx);
            }
            cx.notify();
        });
        json!("ok quilt")
    })
}

#[cfg(test)]
mod tests {
    // Not all of it: GPUI has a `test` of its own.
    use super::save_beside;

    #[test]
    fn saving_twice_keeps_both() {
        let dir = tempfile::tempdir().unwrap();
        let film = dir.path().join("made").join("threadbear-5000-threads.mp4");
        std::fs::create_dir(film.parent().unwrap()).unwrap();
        std::fs::write(&film, b"one").unwrap();
        let first = save_beside(dir.path(), &film).unwrap();
        std::fs::write(&film, b"two").unwrap();
        let second = save_beside(dir.path(), &film).unwrap();
        assert_eq!(first.file_name().unwrap(), "threadbear-5000-threads.mp4");
        assert_eq!(second.file_name().unwrap(), "threadbear-5000-threads-2.mp4");
        assert_eq!(std::fs::read(first).unwrap(), b"one");
    }
}
