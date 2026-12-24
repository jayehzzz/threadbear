// Pictures going with a comment on a PR: dropped, pasted or picked, then
// copied by the runner as the message box's are (composer.rs). They're only
// uploaded when the comment's posted, by gh 2.99.0 or newer.

use super::reply_state::{file_name, Note, Picture};
use crate::highlights::SidePane;
use gpui_kit::*;
use serde_json::json;
use std::path::PathBuf;
use std::time::Duration;
use threadbear_core::reducer::ImageRef;

impl SidePane {
    /// Whether the comment can take pictures now, saying why not over the
    /// box if it can't.
    fn takes_pictures(&mut self, url: &str, cx: &mut Context<Self>) -> bool {
        let attach = self.prs.ready(url).and_then(|pr| pr.attach);
        let ui = self.reply(url);
        let why = if ui.editing.is_some() {
            Note::Words("Pictures can go in a new comment, not in an edit.".into())
        } else if ui.is_on_line() {
            Note::Words("Pictures can go in a comment on the PR, not on a line of code.".into())
        } else {
            match attach {
                Some(true) => return true,
                Some(false) => Note::OldGh,
                None => Note::Words("This runner can't send pictures yet. Update it first.".into()),
            }
        };
        (ui.note, ui.open) = (Some(why), true);
        cx.notify();
        false
    }

    /// Pictures dropped, pasted or picked.
    pub(super) fn add_pictures(&mut self, url: &str, paths: Vec<PathBuf>, cx: &mut Context<Self>) {
        let drop_all = |paths: &[PathBuf]| {
            for path in paths {
                crate::composer::unstage(path);
            }
        };
        if paths.is_empty() || !self.takes_pictures(url, cx) {
            return drop_all(&paths);
        }
        let (pictures, others): (Vec<PathBuf>, Vec<PathBuf>) = paths
            .into_iter()
            .partition(|p| crate::composer::is_picture(p));
        drop_all(&others);
        let ui = self.reply(url);
        ui.open = true;
        ui.note = (!others.is_empty())
            .then(|| Note::Words("Only pictures can go with a comment.".into()));
        for path in pictures {
            self.import_picture(url, path, cx);
        }
        cx.notify();
    }

    /// The runner takes its own copy, as for the message box (composer.rs,
    /// `import_picture`), and the staged file goes whatever comes of it.
    fn import_picture(&mut self, url: &str, path: PathBuf, cx: &mut Context<Self>) {
        // The Desktop's thumbnail of a new screenshot goes in a moment.
        let path = crate::composer::keep_picture(path);
        let ui = self.reply(url);
        let id = ui.next_id();
        ui.pictures.push(Picture {
            id,
            name: file_name(&path.to_string_lossy()),
            path: None,
        });
        let (client, key) = (self.client.clone(), url.to_owned());
        cx.spawn(async move |this, cx| {
            let grace = cx.background_executor().timer(Duration::from_millis(500));
            let timeout = cx.background_executor().timer(Duration::from_secs(60));
            let ready = crate::composer_media::ready(&path, grace);
            futures::pin_mut!(ready, timeout);
            let prepared = match futures::future::select(ready, timeout).await {
                futures::future::Either::Left((result, _)) => result,
                futures::future::Either::Right(_) => {
                    Err("The picture took too long to arrive".into())
                }
            };
            let result = match prepared {
                Ok(mut prepared) => {
                    let mut all = std::mem::take(&mut prepared.paths).into_iter();
                    let first = all.next().unwrap_or_else(|| path.clone());
                    // One item can bring several pictures.
                    let more: Vec<PathBuf> = all.collect();
                    if !more.is_empty() {
                        this.update(cx, |this, cx| this.add_pictures(&key, more, cx))
                            .ok();
                    }
                    let params = json!({ "path": first.to_string_lossy() });
                    let answer = crate::call_action(client, "media.import", params).await;
                    crate::composer::unstage(&first);
                    answer.map_err(|e| e.message).and_then(|v| {
                        ImageRef::decode(&v["image"])
                            .ok_or_else(|| "Couldn't read that picture".to_owned())
                    })
                }
                Err(message) => Err(message),
            };
            crate::composer::unstage(&path);
            this.update(cx, |this, cx| {
                let ui = this.reply(&key);
                match result {
                    Ok(image) => {
                        // Taken off while it came in: nothing to fill in.
                        if let Some(p) = ui.pictures.iter_mut().find(|p| p.id == id) {
                            p.path = Some(image.path);
                        }
                    }
                    Err(message) => {
                        ui.pictures.retain(|p| p.id != id);
                        ui.note = Some(Note::Words(message));
                    }
                }
                this.keep_replies_soon(cx);
                cx.notify();
            })
            .ok();
        })
        .detach();
    }

    pub(super) fn remove_picture(&mut self, url: &str, id: u64, cx: &mut Context<Self>) {
        self.reply(url).pictures.retain(|p| p.id != id);
        self.keep_replies_soon(cx);
        cx.notify();
    }

    /// The picture button: the Mac's own picker.
    pub(super) fn pick_pictures(&mut self, url: &str, window: &mut Window, cx: &mut Context<Self>) {
        if !self.takes_pictures(url, cx) {
            return;
        }
        let picked = crate::composer_media::choose_images(false, window, cx);
        let key = url.to_owned();
        cx.spawn(async move |this, cx| {
            let picked = picked.await;
            this.update(cx, |this, cx| match picked {
                Ok(Some(paths)) => this.add_pictures(&key, paths, cx),
                Ok(None) => {}
                Err(message) => {
                    this.reply(&key).note = Some(Note::Words(message));
                    cx.notify();
                }
            })
            .ok();
        })
        .detach();
    }

    /// A paste into the box: pictures are taken, words are left to it.
    pub(super) fn paste_in_reply(
        &mut self,
        url: &str,
        item: &ClipboardItem,
        cx: &mut Context<Self>,
    ) -> bool {
        if let Some(paths) = crate::composer_media::read(false) {
            self.add_pictures(url, paths, cx);
            return true;
        }
        let (mut paths, mut images, mut words) = (Vec::new(), Vec::new(), false);
        for entry in item.entries() {
            match entry {
                ClipboardEntry::ExternalPaths(p) => paths.extend(p.paths().iter().cloned()),
                ClipboardEntry::Image(image) => images.push(image),
                ClipboardEntry::String(_) => words = true,
            }
        }
        // Words with a picture beside them (copied from a page) stay words.
        if paths.is_empty() && !words {
            paths = images
                .into_iter()
                .filter_map(crate::composer::save_pasted_image)
                .collect();
        }
        let took = !paths.is_empty();
        self.add_pictures(url, paths, cx);
        took
    }

    /// ⌘V with a clipboard GPUI sees nothing in (a HEIC on its own).
    pub(super) fn paste_native(&mut self, url: &str, cx: &mut Context<Self>) -> bool {
        match crate::composer_media::read(false) {
            Some(paths) => {
                self.add_pictures(url, paths, cx);
                true
            }
            None => false,
        }
    }

    pub(super) fn drop_in_reply(&mut self, url: &str, paths: Vec<PathBuf>, cx: &mut Context<Self>) {
        let paths = crate::composer_media::read(true).unwrap_or(paths);
        if paths.is_empty() {
            let ui = self.reply(url);
            ui.note = Some(Note::Words("Couldn't read that picture".into()));
            ui.open = true;
            return cx.notify();
        }
        self.add_pictures(url, paths, cx);
    }
}
