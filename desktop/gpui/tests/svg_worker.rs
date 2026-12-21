//! The SVG drawing process (src/svg_worker.rs), run as the app runs it: this
//! binary started again with its argument, the SVG on stdin.
#![expect(
    clippy::unwrap_used,
    reason = "test helpers: a failure there is the test failing"
)]

use std::io::Write as _;
use std::process::{Command, Stdio};

fn draw(svg: &[u8], cap: Option<u64>) -> (Option<i32>, Vec<u8>) {
    draw_as(svg, cap, "1")
}

fn draw_as(svg: &[u8], cap: Option<u64>, mode: &str) -> (Option<i32>, Vec<u8>) {
    let mut command = Command::new(env!("CARGO_BIN_EXE_threadbear-gpui"));
    command
        .args(["--threadbear-draw-svg", mode])
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    if let Some(cap) = cap {
        command.env("THREADBEAR_SVG_TEST_CAP", cap.to_string());
    }
    let mut child = command.spawn().unwrap();
    child.stdin.take().unwrap().write_all(svg).unwrap();
    let out = child.wait_with_output().unwrap();
    (out.status.code(), out.stdout)
}

#[test]
fn a_picture_is_drawn_and_sent_back() {
    let (code, answer) = draw(
        br#"<svg xmlns="http://www.w3.org/2000/svg" width="20" height="10"><rect width="20" height="10" fill="red"/></svg>"#,
        None,
    );
    assert_eq!(code, Some(0));
    assert_eq!(&answer[..4], b"SVG1");
    // 20 x 10 drawn at twice the size, four bytes a pixel.
    assert_eq!(answer.len(), 16 + 40 * 20 * 4);
}

#[test]
fn what_isnt_an_svg_is_said_so() {
    let (code, answer) = draw(b"not an svg", None);
    assert_eq!(code, Some(0));
    assert_eq!(answer, b"BAD1");
    let (_, answer) = draw(
        br#"<svg xmlns="http://www.w3.org/2000/svg" width="8" height="8"><text>@</text></svg>"#,
        None,
    );
    assert_eq!(answer, b"BIG1");
}

// One that takes more than its share ends there, quietly (exit 3, no
// abort for the system to report), and sends nothing back.
#[test]
fn a_picture_taking_more_than_its_share_ends_the_process() {
    let svg = br#"<svg xmlns="http://www.w3.org/2000/svg" width="2048" height="2048"><rect width="2048" height="2048"/></svg>"#;
    let (code, answer) = draw(svg, Some(1 << 20));
    assert_eq!(code, Some(3));
    assert!(answer.is_empty());
}

#[test]
fn composer_preview_preserves_colour_and_transparency() {
    let (_, png) = draw_as(br#"<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 20 10"><rect width="10" height="10" fill="red"/></svg>"#, None, "preview");
    let image = image::load_from_memory_with_format(&png, image::ImageFormat::Png)
        .unwrap()
        .to_rgba8();
    assert_eq!(image.dimensions(), (1200, 600));
    assert_eq!(image.get_pixel(100, 100).0, [255, 0, 0, 255]);
    assert_eq!(image.get_pixel(900, 100).0[3], 0);
}

#[test]
fn preview_fits_both_wide_and_tall_artwork() {
    for (width, height, size) in [(2400, 1, (1200, 1)), (10, 20, (600, 1200))] {
        let svg = format!(
            r#"<svg xmlns="http://www.w3.org/2000/svg" width="{width}" height="{height}"><rect width="100%" height="100%" fill="red"/></svg>"#
        );
        let (_, png) = draw_as(svg.as_bytes(), None, "preview");
        let image = image::load_from_memory(&png).unwrap().to_rgba8();
        assert_eq!(image.dimensions(), size);
    }
}

#[test]
fn no_composer_preview_for_an_unreadable_or_unsupported_svg() {
    for source in [
        b"not a drawing".as_slice(),
        br#"<svg xmlns="http://www.w3.org/2000/svg"><image href="other.png"/></svg>"#,
    ] {
        assert!(draw_as(source, None, "preview").1.is_empty());
    }
}
