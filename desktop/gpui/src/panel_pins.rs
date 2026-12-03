// Pin notes on a web panel's page (the pin on a url panel's bar): Mike clicks
// anything on the page to pin a note to it, and Send puts the notes, each
// naming the element under its pin (and, on Storybook, the story and its
// file), in the thread's message box with a picture of the page and its
// pins. GPUI can't draw over a panel's native view, so the pins are drawn
// in the page by panel_pins.js, run through DevTools; this side starts it,
// asks it every so often what's happened, takes the picture and fills the box.
use crate::composer::{paste_base, stage_private, Composer, RestoreDraft};
use gpui_kit::component::WindowExt as _;
use gpui_kit::{App, AsyncApp, WeakEntity};
use serde_json::{json, Value};
use std::cell::RefCell;
use std::collections::HashSet;
use std::rc::Rc;
use std::time::Duration;
use threadbear_core::reducer::ImageRef;
use threadbear_web::PanelPage;

const SCRIPT: &str = include_str!("panel_pins.js");

thread_local! {
    /// The pages with pins up, by their pool key: their bar's pin is lit, and
    /// pressing it again sends.
    static ACTIVE: RefCell<HashSet<String>> = RefCell::new(HashSet::new());
}

pub(crate) fn active(key: &str) -> bool {
    ACTIVE.with(|a| a.borrow().contains(key))
}

/// What the page said when asked.
#[derive(Debug, PartialEq)]
enum Taken {
    /// Still pinning.
    Open,
    /// Sent: the message's words.
    Send(String),
    /// Cancelled, or the page moved on and took the pins with it.
    Gone,
}

fn taken(value: &Value) -> Taken {
    match value["kind"].as_str() {
        Some("open") => Taken::Open,
        Some("send") => match value["text"].as_str() {
            Some(text) if !text.trim().is_empty() => Taken::Send(text.to_owned()),
            _ => Taken::Gone,
        },
        _ => Taken::Gone,
    }
}

/// The box's words: the picture, then the notes.
fn draft_text(notes: &str) -> String {
    format!(
        "{}\n{}",
        threadbear_core::composer::PICTURE_MARK_STR,
        notes.trim()
    )
}

async fn evaluate(page: &PanelPage, expression: &str) -> Result<Value, String> {
    let answer = page
        .devtools(
            "Runtime.evaluate",
            json!({ "expression": expression, "returnByValue": true, "awaitPromise": true }),
        )
        .await
        .map_err(|_| "the page closed".to_owned())??;
    if let Some(error) = answer.get("exceptionDetails") {
        return Err(error["exception"]["description"]
            .as_str()
            .or(error["text"].as_str())
            .unwrap_or("the page's script failed")
            .to_owned());
    }
    Ok(answer["result"]["value"].clone())
}

/// The pin on the bar: puts the pins up, or, when they're up, sends them.
pub(crate) fn press(
    key: String,
    page: Rc<PanelPage>,
    composer: WeakEntity<Composer>,
    cx: &mut App,
) {
    if active(&key) {
        cx.spawn(async move |_| {
            let _ = evaluate(&page, "window.__tbPins && window.__tbPins.send()").await;
        })
        .detach();
        return;
    }
    ACTIVE.with(|a| a.borrow_mut().insert(key.clone()));
    cx.refresh_windows();
    cx.spawn(async move |cx| {
        let outcome = run(&page, &composer, cx).await;
        ACTIVE.with(|a| a.borrow_mut().remove(&key));
        cx.update(|cx| {
            if let Err(error) = outcome {
                if let Some(window) = cx.active_window() {
                    let _ = window.update(cx, |_, window, cx| {
                        window.push_notification(
                            format!("Couldn't pin notes on the page: {error}"),
                            cx,
                        )
                    });
                }
            }
            cx.refresh_windows();
        });
    })
    .detach();
}

async fn run(
    page: &PanelPage,
    composer: &WeakEntity<Composer>,
    cx: &mut AsyncApp,
) -> Result<(), String> {
    evaluate(page, &format!("{SCRIPT}\n;window.__tbPins.start(); true")).await?;
    let text = loop {
        cx.background_executor()
            .timer(Duration::from_millis(250))
            .await;
        // A page that's moved on has lost the script: that's the pins gone.
        let now = evaluate(page, "window.__tbPins ? window.__tbPins.take() : null")
            .await
            .map(|v| taken(&v))
            .unwrap_or(Taken::Gone);
        match now {
            Taken::Open => continue,
            Taken::Gone => return Ok(()),
            Taken::Send(text) => break text,
        }
    };
    // Let the toolbar's going reach the screen before the picture.
    cx.background_executor()
        .timer(Duration::from_millis(120))
        .await;
    let picture = picture(page).await;
    let _ = evaluate(page, "window.__tbPins && window.__tbPins.stop()").await;
    let images: Vec<ImageRef> = picture
        .into_iter()
        .map(|path| ImageRef::new(&path.to_string_lossy(), "image/png"))
        .collect();
    let words = if images.is_empty() {
        text
    } else {
        draft_text(&text)
    };
    cx.update(|cx| {
        composer
            .update(cx, |c, cx| {
                c.restore_draft(RestoreDraft::plain(words, images), cx)
            })
            .map_err(|_| "the thread's message box went".to_owned())
    })
}

/// The page as it shows, pins and all, staged as a pasted picture is.
async fn picture(page: &PanelPage) -> Option<std::path::PathBuf> {
    let shot = page
        .devtools("Page.captureScreenshot", json!({ "format": "png" }))
        .await
        .ok()?
        .ok()?;
    let bytes = threadbear_core::folders::base64_decode(shot["data"].as_str()?)?;
    let stamp = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis())
        .unwrap_or_default();
    stage_private(&paste_base(), &format!("panel-pins-{stamp:x}.png"), &bytes)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn reads_what_the_page_says() {
        assert_eq!(taken(&json!({ "kind": "open" })), Taken::Open);
        assert_eq!(taken(&json!({ "kind": "gone" })), Taken::Gone);
        assert_eq!(taken(&json!({ "kind": "cancel" })), Taken::Gone);
        assert_eq!(taken(&Value::Null), Taken::Gone);
        assert_eq!(taken(&json!({ "kind": "send", "text": "  " })), Taken::Gone);
        assert_eq!(
            taken(&json!({ "kind": "send", "text": "1. button: bigger" })),
            Taken::Send("1. button: bigger".into())
        );
    }

    #[test]
    fn the_picture_comes_first() {
        assert_eq!(
            draft_text("Notes on x:\n1. a: b\n"),
            format!(
                "{}\nNotes on x:\n1. a: b",
                threadbear_core::composer::PICTURE_MARK_STR
            )
        );
    }
}
