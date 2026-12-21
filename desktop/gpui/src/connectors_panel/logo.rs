// The catalog is configurable. Match the service name separately from the
// account suffix and never look up a logo online.
use crate::style::px;
use gpui_kit::component::Sizable as _;
use gpui_kit::prelude::*;
use gpui_kit::*;
use std::sync::{Arc, OnceLock};
use threadbear_core::connectors::ConnectorService;

#[derive(Clone, Copy, PartialEq)]
pub(super) enum Logo {
    Notion,
    DeepWiki,
    Sentry,
    Cloudflare,
    Gmail,
    Calendar,
    MessageBear,
    Slack,
}

pub(super) fn service_logo(service: &ConnectorService) -> Option<Logo> {
    let name = service.title.split(['(', '·']).next()?.trim();
    [name, &service.id]
        .into_iter()
        .find_map(|name| match name.to_ascii_lowercase().as_str() {
            "notion" => Some(Logo::Notion),
            "deepwiki" => Some(Logo::DeepWiki),
            "sentry" => Some(Logo::Sentry),
            "cloudflare" | "cf" => Some(Logo::Cloudflare),
            "gmail" => Some(Logo::Gmail),
            "google calendar" | "gcal" => Some(Logo::Calendar),
            "messagebear" => Some(Logo::MessageBear),
            "slack" => Some(Logo::Slack),
            _ => None,
        })
}

pub(super) fn logo(service: &ConnectorService) -> AnyElement {
    macro_rules! asset {
        ($file:literal, $format:ident) => {{
            static IMAGE: OnceLock<Arc<Image>> = OnceLock::new();
            IMAGE
                .get_or_init(|| {
                    Arc::new(Image::from_bytes(
                        ImageFormat::$format,
                        include_bytes!(concat!("../../icons/connectors/", $file)).to_vec(),
                    ))
                })
                .clone()
        }};
    }
    let logo = service_logo(service);
    let image = match logo {
        Some(Logo::Notion) => asset!("notion-icon.svg", Svg),
        Some(Logo::DeepWiki) => asset!("deepwiki.png", Png),
        Some(Logo::Sentry) => asset!("sentry-icon.svg", Svg),
        Some(Logo::Cloudflare) => asset!("cloudflare-icon.svg", Svg),
        Some(Logo::Gmail) => asset!("google-gmail.svg", Svg),
        Some(Logo::Calendar) => asset!("calendar.png", Png),
        Some(Logo::MessageBear) => asset!("messagebear-icon.png", Png),
        Some(Logo::Slack) => asset!("slack-icon.svg", Svg),
        None => {
            return crate::icons::symbol("powerplug")
                .with_size(px(18.))
                .into_any_element()
        }
    };
    div()
        .size(px(18.))
        .flex_none()
        .when(logo == Some(Logo::Sentry), |el| {
            el.bg(white()).p(px(2.)).rounded(px(4.))
        })
        .child(
            img(ImageSource::Image(image))
                .size_full()
                .object_fit(ObjectFit::Contain),
        )
        .into_any_element()
}
