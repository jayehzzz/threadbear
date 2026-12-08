// An answer to one of a page's requests, made by the app: a local page's
// file (preview.rs), or a picture made fit for the browser (pictures.rs), for
// a local page or a sealed one (sealed.rs). One that makes a picture is made
// on the pictures' own thread, never Chromium's IO thread: it decodes, and
// may wait for room in the app's books.
use crate::pictures;
use cef::*;
use std::os::raw::c_int;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};

/// One answer being given: the bytes and how far they've been read.
#[derive(Default)]
pub(crate) struct Answer {
    pub status: i32,
    pub mime: String,
    pub data: Arc<[u8]>,
    pub sent: usize,
    /// A shelf's picture, which never changes at its address: Chromium may
    /// keep it, so every frame of the page shares the one it was charged for.
    pub lasting: bool,
}

impl Answer {
    pub(crate) fn ok(mime: impl Into<String>, data: Arc<[u8]>) -> Answer {
        Answer {
            status: 200,
            mime: mime.into(),
            data,
            sent: 0,
            lasting: false,
        }
    }

    pub(crate) fn missing() -> Answer {
        Answer {
            status: 404,
            mime: "text/plain".into(),
            data: Arc::from(&b"Not available to this page."[..]),
            sent: 0,
            lasting: false,
        }
    }

    /// The picture `url` names on the app's picture address, made fit, from
    /// its shelf (`only` that one, when given). Blocks.
    pub(crate) fn picture(url: &str, only: Option<&Arc<pictures::Shelf>>) -> Answer {
        let Some((shelf, n)) = pictures::find(url) else {
            return Answer::missing();
        };
        if only.is_some_and(|only| !Arc::ptr_eq(only, &shelf)) {
            return Answer::missing();
        }
        match shelf.made(n) {
            Ok(made) => Answer {
                lasting: true,
                ..Answer::ok("image/png", made.png.clone())
            },
            Err(_) => Answer::missing(),
        }
    }
}

pub(crate) type Make = Box<dyn FnOnce() -> Answer + Send>;
/// The headers an answer goes with, by what it turned out to be.
pub(crate) type Headers = Arc<dyn Fn(&Answer) -> Vec<(&'static str, String)> + Send + Sync>;

/// The headers every app-made answer has: nothing kept, sniffed or sent on.
pub(crate) fn plain_headers(answer: &Answer) -> Vec<(&'static str, String)> {
    let cache = if answer.lasting && answer.status == 200 {
        "private, max-age=86400, immutable"
    } else {
        "no-store"
    };
    vec![
        ("X-Content-Type-Options", "nosniff".into()),
        ("Cache-Control", cache.into()),
        ("Referrer-Policy", "no-referrer".into()),
    ]
}

/// A handler that answers with what `make` makes: on the pictures' thread
/// when `slow`, there and then otherwise.
pub(crate) fn answering(make: Make, slow: bool, headers: Headers) -> ResourceHandler {
    Answering::new(
        Arc::new(Mutex::new(Some(make))),
        slow,
        headers,
        Arc::new(Mutex::new(Answer::default())),
        Arc::new(AtomicBool::new(false)),
    )
}

wrap_resource_handler! {
    struct Answering {
        make: Arc<Mutex<Option<Make>>>,
        slow: bool,
        headers: Headers,
        answer: Arc<Mutex<Answer>>,
        // Chromium no longer wants it (its page closed): a picture still
        // waiting its turn isn't made, and lets go of its page's shelf.
        cancelled: Arc<AtomicBool>,
    }

    impl ResourceHandler {
        fn open(&self, _request: Option<&mut Request>, handle_request: Option<&mut c_int>, callback: Option<&mut Callback>) -> c_int {
            let Some(make) = self.make.lock().ok().and_then(|mut m| m.take()) else {
                return 0;
            };
            if self.slow {
                let Some(callback) = callback.map(|c| c.clone()) else {
                    return 0;
                };
                let (answer, cancelled) = (self.answer.clone(), self.cancelled.clone());
                pictures::later(move || {
                    if cancelled.load(Ordering::Acquire) {
                        return;
                    }
                    let made = make();
                    if let Ok(mut now) = answer.lock() {
                        *now = made;
                    }
                    callback.cont();
                });
                if let Some(handle) = handle_request {
                    *handle = 0;
                }
                return 1;
            }
            let made = make();
            if let Ok(mut now) = self.answer.lock() {
                *now = made;
            }
            if let Some(handle) = handle_request {
                *handle = 1;
            }
            1
        }

        fn response_headers(&self, response: Option<&mut Response>, response_length: Option<&mut i64>, _redirect_url: Option<&mut CefString>) {
            let Ok(answer) = self.answer.lock() else { return };
            if let Some(response) = response {
                response.set_status(answer.status);
                response.set_status_text(Some(&CefString::from(if answer.status == 200 { "OK" } else { "Not Found" })));
                let (mime, charset) = answer.mime.split_once("; charset=").unwrap_or((answer.mime.as_str(), ""));
                response.set_mime_type(Some(&CefString::from(mime)));
                if !charset.is_empty() {
                    response.set_charset(Some(&CefString::from(charset)));
                }
                for (name, value) in (self.headers)(&answer) {
                    response.set_header_by_name(Some(&CefString::from(name)), Some(&CefString::from(value.as_str())), 1);
                }
            }
            if let Some(length) = response_length {
                *length = answer.data.len() as i64;
            }
        }

        fn read(&self, data_out: *mut u8, bytes_to_read: c_int, bytes_read: Option<&mut c_int>, _callback: Option<&mut ResourceReadCallback>) -> c_int {
            let Ok(mut answer) = self.answer.lock() else { return 0 };
            let left = answer.data.len().saturating_sub(answer.sent);
            let n = left.min(usize::try_from(bytes_to_read).unwrap_or(0));
            if n > 0 && !data_out.is_null() {
                // Safety: Chromium hands a buffer of bytes_to_read bytes.
                unsafe { std::ptr::copy_nonoverlapping(answer.data.as_ptr().add(answer.sent), data_out, n) };
                answer.sent += n;
            }
            if let Some(read) = bytes_read {
                *read = n as c_int;
            }
            // Nothing left: the answer's complete.
            i32::from(n > 0)
        }

        fn cancel(&self) {
            self.cancelled.store(true, Ordering::Release);
        }
    }
}
