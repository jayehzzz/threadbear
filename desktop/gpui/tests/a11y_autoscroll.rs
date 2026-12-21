#![cfg(feature = "automation")]
#![expect(
    clippy::unwrap_used,
    reason = "test helpers: a failure there is the test failing"
)]

// Debug builds abort on a repeated accessibility id.

use gpui_kit::{
    canvas, div, list, point, px, Bounds, Context, FocusHandle, InteractiveElement as _,
    IntoElement, ListAlignment, ListState, ParentElement as _, Render, Role,
    StatefulInteractiveElement as _, Styled as _, TestAppContext, Window,
};

struct Transcript(ListState, FocusHandle);

impl Render for Transcript {
    fn render(&mut self, _: &mut Window, _: &mut Context<Self>) -> impl IntoElement {
        let focus = self.1.clone();
        div().id("transcript").role(Role::List).size_full().child(
            list(self.0.clone(), move |ix, _, _| {
                let mut button = div().id(("copy", ix)).role(Role::Button).size(px(20.));
                if ix == 1 {
                    button = button.track_focus(&focus);
                }
                div()
                    .h(px(400.))
                    .w_full()
                    .child(button)
                    .child(
                        canvas(
                            move |bounds, window, _| {
                                if ix == 1 {
                                    window.request_autoscroll(Bounds::from_corners(
                                        point(bounds.left(), bounds.top() + px(360.)),
                                        point(bounds.right(), bounds.top() + px(380.)),
                                    ));
                                }
                            },
                            |_, (), _, _| {},
                        )
                        .size_full(),
                    )
                    .into_any_element()
            })
            .size_full(),
        )
    }
}

#[gpui_kit::test]
fn rows_drawn_again_to_autoscroll_keep_one_accessibility_node_each(cx: &mut TestAppContext) {
    let state = ListState::new(4, ListAlignment::Top, px(10.));
    let shown = state.clone();
    let (_, cx) = cx.add_window_view(move |window, cx| {
        window.activate_a11y_for_test();
        let focus = cx.focus_handle();
        focus.focus(window, cx);
        Transcript(shown, focus)
    });
    cx.simulate_resize(gpui_kit::size(px(300.), px(600.)));
    cx.run_until_parked();
    state.scroll_to(gpui_kit::ListOffset {
        item_ix: 0,
        offset_in_item: px(0.),
    });
    let jumps = state.jumps();
    cx.update(|window, _| window.refresh());
    cx.run_until_parked();
    assert!(
        state.jumps() > jumps,
        "the list drew its rows a second time"
    );

    let tree = cx
        .update(|window, _| window.debug_a11y_tree_json())
        .unwrap();
    // A retry can leave the same button twice in the parent's child list
    // even if the tree contains just one node for that button.
    let tree: serde_json::Value = serde_json::from_str(&tree).unwrap();
    let nodes = tree["nodes"].as_object().unwrap();
    assert_eq!(
        nodes
            .values()
            .filter(|n| n["aria"]["role"] == "Button")
            .count(),
        2,
        "{tree}"
    );
    let list = nodes
        .values()
        .find(|n| n["aria"]["role"] == "List")
        .unwrap();
    let children = list["children"].as_array().unwrap();
    assert_eq!(children.len(), 2, "{tree}");
    assert_ne!(children[0], children[1], "{tree}");
    assert_eq!(tree["gpui_focus"], children[1], "{tree}");
    for child in children {
        let button = &nodes[child.as_str().unwrap()];
        assert_eq!(button["aria"]["role"], "Button", "{tree}");
    }
}
