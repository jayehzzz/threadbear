//! One What's new page's clip. The poster stays up during the download.
//! Changing pages drops the request or temporary file, and the media sweeper
//! retires the native view when its slot stops being drawn.
use crate::app::Threadbear;
use crate::highlights::tipped;
use crate::style::px;
use gpui_kit::*;

#[derive(Default)]
pub(crate) enum TourMedia {
    #[default]
    Idle,
    #[cfg(target_os = "macos")]
    Loading { _task: Task<()> },
    #[cfg(target_os = "macos")]
    Ready {
        file: tempfile::NamedTempFile,
        paused: bool,
    },
    #[cfg(target_os = "macos")]
    Failed,
}

impl TourMedia {
    pub(crate) fn render(
        &mut self,
        video: &str,
        poster: AnyElement,
        window: &mut Window,
        cx: &mut Context<Threadbear>,
    ) -> AnyElement {
        #[cfg(target_os = "macos")]
        {
            if matches!(self, Self::Idle) {
                let url = video.to_owned();
                let task = cx.spawn(async move |this, cx| {
                    let file = cx
                        .background_executor()
                        .spawn(async move { fetch_clip(&url) })
                        .await;
                    let _ = this.update(cx, |app, cx| {
                        app.updates_panel.tour.media = match file {
                            Some(file) => Self::Ready {
                                file,
                                paused: false,
                            },
                            None => Self::Failed,
                        };
                        cx.notify();
                    });
                });
                *self = Self::Loading { _task: task };
            }
            if matches!(self, Self::Loading { .. }) {
                return poster;
            }
            if let Self::Ready { file, paused } = self {
                if let Some(player) = render_player(file, *paused, window, cx) {
                    return div()
                        .relative()
                        .size_full()
                        .child(clip_frame(poster))
                        .child(player)
                        .into_any_element();
                }
                *self = Self::Failed;
            }
        }
        #[cfg(not(target_os = "macos"))]
        let _ = (window, cx);
        let link = video.to_owned();
        div()
            .relative()
            .size_full()
            .child(poster)
            .child(
                tipped(clip_button("Open clip"), "Open this clip in the browser")
                    .on_click(move |_, _, cx| crate::files::open_web(&link, cx)),
            )
            .into_any_element()
    }
}

fn clip_button(label: &'static str) -> Stateful<Div> {
    div()
        .id("tour-clip")
        .absolute()
        .bottom(px(8.))
        .right(px(8.))
        .px(px(8.))
        .py(px(4.))
        .rounded(px(7.))
        .border_1()
        .border_color(hsla(0., 0., 1., 0.2))
        .bg(hsla(0., 0., 0.06, 0.85))
        .text_color(white())
        .text_size(px(11.))
        .cursor_pointer()
        .hover(|s| s.bg(hsla(0., 0., 0.18, 1.)))
        .child(label)
}

#[cfg(target_os = "macos")]
fn render_player(
    file: &tempfile::NamedTempFile,
    paused: bool,
    window: &Window,
    cx: &mut Context<Threadbear>,
) -> Option<AnyElement> {
    use crate::{media_view, open_gate};
    let path = file.path().to_str()?;
    let key = format!("tour:{path}");
    let player = media_view::slot(&key, window, |opening| {
        open_gate::show_media(
            path,
            open_gate::Origin::ThisMac,
            media_view::Kind::CellVideo,
            opening,
        )
    })
    .ok()?;
    let label = if paused { "Play" } else { "Pause" };
    let button = tipped(clip_button(label), format!("{label} this clip")).on_click(cx.listener(
        move |app, _, _, cx| {
            if let TourMedia::Ready { paused, .. } = &mut app.updates_panel.tour.media {
                if media_view::set_playing(&key, *paused) {
                    *paused = !*paused;
                    cx.notify();
                }
            }
        },
    ));
    Some(
        div()
            .absolute()
            .inset_0()
            .child(clip_frame(player))
            .child(button)
            .into_any_element(),
    )
}

// Leave space beside the native view, which sits above GPUI controls.
// The poster occupies the same rectangle when the card scrolls.
#[cfg(target_os = "macos")]
fn clip_frame(content: AnyElement) -> Div {
    div().absolute().inset_0().px(px(64.)).child(content)
}

// Only a validated release MP4 from the tour decoder. Keep it on the same
// host and pass the local file through the same gate as a review clip.
#[cfg(target_os = "macos")]
fn fetch_clip(url: &str) -> Option<tempfile::NamedTempFile> {
    use std::io::Write as _;
    let resolver: crate::composer_url::PublicResolver = Default::default();
    let mut response = crate::composer_url::agent(resolver)
        .get(url)
        .config()
        .max_redirects(0)
        .build()
        .call()
        .ok()?;
    if !response.status().is_success() {
        return None;
    }
    let bytes = response
        .body_mut()
        .with_config()
        .limit(16 * 1024 * 1024)
        .read_to_vec()
        .ok()?;
    if bytes.get(4..8)? != b"ftyp" {
        return None;
    }
    let mut file = tempfile::Builder::new().suffix(".mp4").tempfile().ok()?;
    file.write_all(&bytes).ok()?;
    Some(file)
}
