// Which picture in a text view a right press landed on, so the menu the
// press opens can offer to copy it (Threadbear: Mike, 6 Dec 2026, "when I
// right click an image in a thread I should be able to copy it").

use gpui::{Pixels, Point, SharedUri};
use std::cell::RefCell;
use std::time::{Duration, Instant};

thread_local! {
    static PRESSED: RefCell<Option<(SharedUri, Point<Pixels>, Instant)>> =
        const { RefCell::new(None) };
}

/// A right press on the picture at `url`. Run before the menu's own press
/// handler, as the picture is drawn inside the element that has the menu.
pub fn note_pressed_image(url: SharedUri, position: Point<Pixels>) {
    PRESSED.with(|p| *p.borrow_mut() = Some((url, position, Instant::now())));
}

/// The picture under a right press at `position`, if one was pressed there
/// just now. Taken, so a later menu opened off a picture doesn't offer it.
pub fn take_pressed_image(position: Point<Pixels>) -> Option<SharedUri> {
    let (url, at, when) = PRESSED.with(|p| p.borrow_mut().take())?;
    ((at - position).magnitude() < 4. && when.elapsed() < Duration::from_secs(2)).then_some(url)
}

#[cfg(test)]
mod tests {
    use super::*;
    use gpui::{point, px};

    #[test]
    fn only_the_press_under_the_menu_offers_its_picture_once() {
        let at = point(px(10.), px(20.));
        note_pressed_image("/tmp/a.png".into(), at);
        assert_eq!(take_pressed_image(point(px(200.), px(20.))), None);
        note_pressed_image("/tmp/a.png".into(), at);
        assert_eq!(
            take_pressed_image(at).as_ref().map(|u| u.as_ref()),
            Some("/tmp/a.png")
        );
        assert_eq!(take_pressed_image(at), None, "taken");
    }
}
