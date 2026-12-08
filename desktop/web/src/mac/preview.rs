// A local page previewed in the pane or on the review window's stage: the
// handlers that hold it to preview_rules.rs. The page is a PanelPage of kind
// Preview (panel.rs), so it's placed, hidden, kept and given the keyboard as a
// web panel's page is, but it lives in the sealed pages' request context (no
// network, keeps nothing: sealed.rs) and every request it makes is answered
// here or cancelled.
use super::answer::{answering, plain_headers, Answer, Headers, Make};
use crate::preview_rules::{
    answer_for, asked_address, may_browse, may_request, own_path, policy, PreviewSite,
};
use cef::*;
use std::os::raw::c_int;
use std::sync::Arc;

wrap_request_handler! {
    pub(crate) struct PreviewRequests {
        preview: PreviewSite,
    }

    impl RequestHandler {
        // The main frame shows its page and nothing else; a frame inside it
        // its own origin, or what preview_rules allows.
        fn on_before_browse(&self, _browser: Option<&mut Browser>, frame: Option<&mut Frame>, request: Option<&mut Request>, _user_gesture: c_int, _is_redirect: c_int) -> c_int {
            let url = request.map(|r| CefString::from(&r.url()).to_string()).unwrap_or_default();
            let main = frame.is_some_and(|f| f.is_main() == 1);
            if may_browse(&url, &self.preview, main) {
                0
            } else {
                1
            }
        }

        // Every request from this view comes here, before the sealed
        // context's own handler: answered from the site, or cancelled.
        fn resource_request_handler(
            &self,
            _browser: Option<&mut Browser>,
            _frame: Option<&mut Frame>,
            _request: Option<&mut Request>,
            _is_navigation: c_int,
            _is_download: c_int,
            _request_initiator: Option<&CefString>,
            _disable_default_handling: Option<&mut c_int>,
        ) -> Option<ResourceRequestHandler> {
            Some(PreviewResources::new(self.preview.clone()))
        }
    }
}

wrap_resource_request_handler! {
    struct PreviewResources {
        preview: PreviewSite,
    }

    impl ResourceRequestHandler {
        fn on_before_resource_load(&self, _browser: Option<&mut Browser>, _frame: Option<&mut Frame>, request: Option<&mut Request>, _callback: Option<&mut Callback>) -> ReturnValue {
            let url = request.map(|r| CefString::from(&r.url()).to_string()).unwrap_or_default();
            if may_request(&url, &self.preview) {
                ReturnValue::CONTINUE
            } else {
                ReturnValue::CANCEL
            }
        }

        // The view's own origin is answered from its site, and never reaches
        // the network: a 404 for anything the site won't serve. A picture is
        // never handed over as the file holds it (Daybreak 238): a request
        // for one, or a picture file asked for any way, is made fit by the
        // app (pictures.rs) on the pictures' thread, and a page or stylesheet
        // has its data: pictures taken onto the view's shelf, which answers
        // them the same way.
        fn resource_handler(&self, _browser: Option<&mut Browser>, _frame: Option<&mut Frame>, request: Option<&mut Request>) -> Option<ResourceHandler> {
            let request = request?;
            let url = CefString::from(&request.url()).to_string();
            let picture_load = matches!(request.resource_type(), ResourceType::IMAGE | ResourceType::FAVICON);
            let headers: Headers = {
                let preview = self.preview.clone();
                Arc::new(move |answer: &Answer| {
                    let mut headers = plain_headers(answer);
                    // The page can't loosen it, and a 404's carries the stricter one.
                    headers.push(("Content-Security-Policy", policy(preview.scripts || answer.status != 200, preview.workers && answer.status == 200)));
                    headers.push(("Permissions-Policy", crate::preview_rules::PERMISSIONS.into()));
                    headers
                })
            };
            if crate::pictures::is_picture_address(&url) {
                let shelf = self.preview.shelf.clone();
                return Some(answering(Box::new(move || Answer::picture(&url, Some(&shelf))), true, headers));
            }
            let path = own_path(&url, &self.preview.origin)?;
            // The address as asked, query and all, for the preview's budget
            // (Site::serve_asked): `big.png?1` and `big.png?2` are two.
            let asked = asked_address(&url, &self.preview.origin)?;
            let picture = picture_load || threadbear_core::local_preview::is_picture_name(&path);
            let preview = self.preview.clone();
            let make: Make = Box::new(move || match answer_for(&preview, &asked, &path, picture) {
                Some((mime, data)) => Answer::ok(mime, data),
                None => Answer::missing(),
            });
            Some(answering(make, picture, headers))
        }

        // Nothing of the page's is kept, sent or read back as a cookie.
        fn cookie_access_filter(&self, _browser: Option<&mut Browser>, _frame: Option<&mut Frame>, _request: Option<&mut Request>) -> Option<CookieAccessFilter> {
            Some(NoCookies::new())
        }
    }
}

wrap_cookie_access_filter! {
    struct NoCookies;

    impl CookieAccessFilter {
        fn can_send_cookie(&self, _browser: Option<&mut Browser>, _frame: Option<&mut Frame>, _request: Option<&mut Request>, _cookie: Option<&Cookie>) -> c_int {
            0
        }
        fn can_save_cookie(&self, _browser: Option<&mut Browser>, _frame: Option<&mut Frame>, _request: Option<&mut Request>, _response: Option<&mut Response>, _cookie: Option<&Cookie>) -> c_int {
            0
        }
    }
}

/// What a preview does when its page closes: the panel fails the calls still
/// waiting on it. A callback rather than the panel's own state, so this file
/// needn't know the panel (deslop-please's module-cycle).
pub(crate) type OnClose = Arc<dyn Fn(&str) + Send + Sync>;

wrap_life_span_handler! {
    pub(crate) struct PreviewLife {
        on_close: OnClose,
    }

    impl LifeSpanHandler {
        // No new windows: a preview has nowhere to send one.
        fn on_before_popup(
            &self,
            _browser: Option<&mut Browser>,
            _frame: Option<&mut Frame>,
            _popup_id: c_int,
            _target_url: Option<&CefString>,
            _target_frame_name: Option<&CefString>,
            _target_disposition: WindowOpenDisposition,
            _user_gesture: c_int,
            _popup_features: Option<&PopupFeatures>,
            _window_info: Option<&mut WindowInfo>,
            _client: Option<&mut Option<Client>>,
            _settings: Option<&mut BrowserSettings>,
            _extra_info: Option<&mut Option<DictionaryValue>>,
            _no_javascript_access: Option<&mut c_int>,
        ) -> c_int {
            1
        }

        // Never the window it's in (PanelLife says why).
        fn do_close(&self, _browser: Option<&mut Browser>) -> c_int {
            1
        }

        fn on_before_close(&self, _browser: Option<&mut Browser>) {
            (self.on_close)("its page closed");
        }
    }
}

wrap_drag_handler! {
    pub(crate) struct NoDrops;

    impl DragHandler {
        // Nothing is dropped onto a preview: a file dropped on a page is
        // Chromium's to load, and a preview loads only its own page.
        fn on_drag_enter(&self, _browser: Option<&mut Browser>, _drag_data: Option<&mut DragData>, _mask: DragOperationsMask) -> c_int {
            1
        }
    }
}
