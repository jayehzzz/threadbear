// Pictures written into a page as data: addresses (Daybreak 237, 238). A
// browser decodes those in its own process, outside the app's picture budget,
// so the pages the app shows don't let it: their policy has no data: or blob:
// for pictures (rich_block::POLICY, preview_rules::policy). The ones written
// plainly, `data:image/png;base64,...`, are taken out here and the page is
// given an address of the app's in their place, which answers only with the
// picture decoded within the budget and made a bounded PNG
// (threadbear_web::pictures). Any other spelling, an SVG, or a kind the app
// doesn't decode stays as it was, and the policy refuses it.
use base64::Engine as _;

/// The app's own picture address: never resolves (`.invalid`), answered only
/// by the app, and the one place a sealed page may take pictures from.
pub const ORIGIN: &str = "https://pictures.threadbear.invalid";

/// The kinds of picture taken out, by the type the address gives: what the
/// app's decoder reads. The bytes are what count; these are only the ones
/// worth trying.
const RASTER: &[&str] = &[
    "png", "apng", "jpeg", "jpg", "pjpeg", "gif", "webp", "bmp", "x-ms-bmp", "tiff",
];

/// `text` with every plainly written raster data: picture in it handed to
/// `put`, and replaced by the address it gives back. One `put` refuses
/// (None) is left as it was.
pub fn rewrite(text: &str, mut put: impl FnMut(Vec<u8>) -> Option<String>) -> String {
    const MARK: &str = "data:image/";
    let lower = text.to_ascii_lowercase();
    let mut out = String::new();
    let (mut kept, mut from) = (0, 0);
    while let Some(i) = lower[from..].find(MARK) {
        let start = from + i;
        match parse(&lower, text, start + MARK.len()) {
            Some((end, bytes)) => {
                if let Some(address) = put(bytes) {
                    out.push_str(&text[kept..start]);
                    out.push_str(&address);
                    kept = end;
                }
                from = end;
            }
            None => from = start + MARK.len(),
        }
    }
    if kept == 0 {
        return text.to_owned();
    }
    out.push_str(&text[kept..]);
    out
}

/// After `data:image/` at `at`: a raster type, parameters ending in
/// `;base64`, a comma, and the picture in base64. Where it ends, and its
/// bytes.
fn parse(lower: &str, text: &str, at: usize) -> Option<(usize, Vec<u8>)> {
    let rest = &lower.as_bytes()[at..];
    let kind_len = rest
        .iter()
        .take_while(|b| b.is_ascii_alphanumeric() || b"+.-".contains(b))
        .count();
    let kind = &lower[at..at + kind_len];
    if !RASTER.contains(&kind) {
        return None;
    }
    let params_len = rest[kind_len..]
        .iter()
        .take_while(|b| b.is_ascii_alphanumeric() || b";=+.-_".contains(b))
        .count();
    let params = &lower[at + kind_len..at + kind_len + params_len];
    if !params.ends_with(";base64") || rest.get(kind_len + params_len) != Some(&b',') {
        return None;
    }
    let data_at = at + kind_len + params_len + 1;
    let data_len = text.as_bytes()[data_at..]
        .iter()
        .take_while(|b| b.is_ascii_alphanumeric() || b"+/=".contains(b))
        .count();
    let end = data_at + data_len;
    let engine = base64::engine::GeneralPurpose::new(
        &base64::alphabet::STANDARD,
        base64::engine::GeneralPurposeConfig::new()
            .with_decode_padding_mode(base64::engine::DecodePaddingMode::Indifferent),
    );
    let bytes = engine.decode(&text[data_at..end]).ok()?;
    (!bytes.is_empty()).then_some((end, bytes))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn b64(bytes: &[u8]) -> String {
        base64::engine::general_purpose::STANDARD.encode(bytes)
    }

    #[test]
    fn plainly_written_raster_pictures_are_taken_out() {
        let png = b"\x89PNG\r\n\x1a\nrest";
        let page = format!(
            r#"<img src="data:image/png;base64,{}"><div style="background:url('DATA:IMAGE/JPEG;name=x;base64,{}')">"#,
            b64(png),
            b64(b"\xff\xd8\xff")
        );
        let mut got = Vec::new();
        let out = rewrite(&page, |bytes| {
            got.push(bytes);
            Some(format!("https://pictures.invalid/{}", got.len() - 1))
        });
        assert_eq!(got, vec![png.to_vec(), b"\xff\xd8\xff".to_vec()]);
        assert_eq!(
            out,
            r#"<img src="https://pictures.invalid/0"><div style="background:url('https://pictures.invalid/1')">"#
        );
    }

    #[test]
    fn svgs_other_kinds_and_other_spellings_stay_for_the_policy_to_refuse() {
        for page in [
            "<img src=\"data:image/svg+xml;base64,PHN2Zz4=\">",
            "<img src=\"data:image/svg+xml;utf8,<svg></svg>\">",
            "<img src=\"data:image/avif;base64,AAAA\">",
            "<img src=\"data:image/x-icon;base64,AAAA\">",
            "<img src=\"data:image/png,%89PNG\">",
            "<img src=\"d&#97;ta:image/png;base64,AAAA\">",
            "<p>no pictures, data: in words</p>",
        ] {
            let out = rewrite(page, |_| panic!("{page}: nothing should be taken"));
            assert_eq!(out, page);
        }
    }

    #[test]
    fn one_refused_is_left_as_it_was() {
        let page = format!("<img src=\"data:image/gif;base64,{}\">", b64(b"GIF89a"));
        assert_eq!(rewrite(&page, |_| None), page);
    }
}
