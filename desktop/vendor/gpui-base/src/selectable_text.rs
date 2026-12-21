use std::{ops::Range, rc::Rc};

use gpui::{
    App, BorderStyle, Bounds, Corners, CursorStyle, Edges, Element, ElementId, GlobalElementId,
    HighlightStyle, Hitbox, HitboxBehavior, Hsla, InspectorElementId, IntoElement, LayoutId,
    MouseButton, MouseMoveEvent, MouseUpEvent, PaintQuad, Pixels, Point, SharedString, StyledText,
    TextLayout, TextStyleRefinement, Window, transparent_black,
};

use crate::{TextSelection, TextSelectionHandle, TextSelectionRegistration, TextSelectionRun};

/// What a click on one of a [`SelectableText`]'s links does: handed the
/// link's text and the mouse up that ended the click.
pub type SelectableLinkHandler = dyn Fn(SharedString, &MouseUpEvent, &mut Window, &mut App);

/// Plain text that participates in the window-scoped [`TextSelection`](crate::TextSelection).
///
/// Use [`Self::new`] for an independent run, or [`Self::with_handle`] when
/// several elements form one selectable document.
///
/// Applications must render one [`crate::TextSelectionLayer`] above their
/// content and call [`crate::init`] during startup. Selection and copy then
/// work without depending on `gpui-component`.
pub struct SelectableText {
    id: ElementId,
    handle: Option<TextSelectionHandle>,
    text: SharedString,
    styled_text: StyledText,
    document_order: u64,
    text_style: Option<TextStyleRefinement>,
    selection_color: Option<Hsla>,
    // Not in the kit as published (Threadbear, 16 Nov): byte ranges of the
    // text drawn as links, which a click (not a drag) follows. Mike's
    // bubble is plain text, so an address he pasted was plain words.
    links: Rc<Vec<Range<usize>>>,
    on_link: Option<Rc<SelectableLinkHandler>>,
}

impl SelectableText {
    /// Creates a run that owns its own selection.
    pub fn new(id: impl Into<ElementId>, text: impl Into<SharedString>) -> Self {
        Self::build(id.into(), None, text.into())
    }

    /// Creates a run that joins the document `handle` belongs to.
    pub fn with_handle(
        id: impl Into<ElementId>,
        handle: TextSelectionHandle,
        text: impl Into<SharedString>,
    ) -> Self {
        Self::build(id.into(), Some(handle), text.into())
    }

    fn build(id: ElementId, handle: Option<TextSelectionHandle>, text: SharedString) -> Self {
        Self {
            id,
            handle,
            styled_text: StyledText::new(text.clone()),
            text,
            document_order: 0,
            text_style: None,
            selection_color: None,
            links: Rc::default(),
            on_link: None,
        }
    }

    /// Draws these byte ranges of the text with `HighlightStyle` runs (syntax
    /// colours, inline word-diff backgrounds). Ranges outside the text or off
    /// UTF-8 character boundaries are dropped, and overlapping ranges are
    /// trimmed so `StyledText` always receives sorted, non-overlapping runs.
    pub fn highlights(
        mut self,
        highlights: impl IntoIterator<Item = (Range<usize>, HighlightStyle)>,
    ) -> Self {
        let text = self.text.clone();
        let mut raw: Vec<(Range<usize>, HighlightStyle)> = highlights
            .into_iter()
            .filter(|(r, _)| {
                r.start < r.end
                    && r.end <= text.len()
                    && text.is_char_boundary(r.start)
                    && text.is_char_boundary(r.end)
            })
            .collect();
        if raw.is_empty() {
            return self;
        }
        raw.sort_by_key(|(r, _)| (r.start, r.end));
        let mut spans = Vec::with_capacity(raw.len());
        let mut cursor = 0usize;
        for (r, style) in raw {
            let start = r.start.max(cursor);
            if start < r.end {
                spans.push((start..r.end, style));
                cursor = r.end;
            }
        }
        if spans.is_empty() {
            return self;
        }
        self.styled_text = StyledText::new(text).with_highlights(spans);
        self
    }

    /// Draws these byte ranges of the text in `color` as links: the pointer
    /// is a hand over them, and a click on one (not a drag that selects)
    /// calls `on_click` with its text. Ranges that don't fall on character
    /// boundaries of the text are left out.
    pub fn links(
        mut self,
        links: impl IntoIterator<Item = Range<usize>>,
        color: Hsla,
        on_click: impl Fn(SharedString, &MouseUpEvent, &mut Window, &mut App) + 'static,
    ) -> Self {
        let text = self.text.clone();
        let links: Vec<Range<usize>> = links
            .into_iter()
            .filter(|r| {
                r.start < r.end
                    && r.end <= text.len()
                    && text.is_char_boundary(r.start)
                    && text.is_char_boundary(r.end)
            })
            .collect();
        if links.is_empty() {
            return self;
        }
        let style = HighlightStyle {
            color: Some(color),
            ..Default::default()
        };
        self.styled_text =
            StyledText::new(text).with_highlights(links.iter().map(|r| (r.clone(), style)));
        self.links = Rc::new(links);
        self.on_link = Some(Rc::new(on_click));
        self
    }

    fn link_at(
        layout: &TextLayout,
        links: &[Range<usize>],
        position: Point<Pixels>,
    ) -> Option<Range<usize>> {
        let index = layout.index_for_position(position).ok()?;
        links.iter().find(|r| r.contains(&index)).cloned()
    }

    /// The hand over a link, a redraw when the pointer goes onto or off
    /// one so the hand follows it, and a click following it. Only the
    /// pointer over this text is read, as the kit's TextView does, so moving
    /// it elsewhere draws nothing again.
    fn paint_links(&self, layout: &TextLayout, hitbox: &Hitbox, window: &mut Window) {
        let Some(on_link) = self.on_link.clone() else {
            return;
        };
        let hovered = hitbox
            .is_hovered(window)
            .then(|| Self::link_at(layout, &self.links, window.mouse_position()))
            .flatten();
        if hovered.is_some() {
            window.set_cursor_style(CursorStyle::PointingHand, hitbox);
        }
        let view = window.current_view();
        window.on_mouse_event({
            let (hitbox, layout, links) = (hitbox.clone(), layout.clone(), self.links.clone());
            let mut hovered = hovered;
            move |event: &MouseMoveEvent, phase, window, cx| {
                if !phase.bubble() {
                    return;
                }
                let now = hitbox
                    .is_hovered(window)
                    .then(|| Self::link_at(&layout, &links, event.position))
                    .flatten();
                if now != hovered {
                    hovered = now;
                    cx.notify(view);
                }
            }
        });
        window.on_mouse_event({
            let (hitbox, layout, links, text) =
                (hitbox.clone(), layout.clone(), self.links.clone(), self.text.clone());
            move |event: &MouseUpEvent, phase, window, cx| {
                if !phase.bubble()
                    || event.button != MouseButton::Left
                    || !hitbox.is_hovered(window)
                {
                    return;
                }
                let Some(range) = Self::link_at(&layout, &links, event.position) else {
                    return;
                };
                // A drag that selected some of it, or a double click on a
                // word, is selecting, not following.
                if !TextSelection::selected_text(window, cx).is_empty() {
                    return;
                }
                TextSelection::end(window, cx);
                cx.stop_propagation();
                on_link(SharedString::from(text[range].to_owned()), event, window, cx);
            }
        });
    }

    /// Places this run in reading order among the others sharing its handle.
    pub fn document_order(mut self, order: u64) -> Self {
        self.document_order = order;
        self
    }

    /// Sets the text style the run is laid out and painted with.
    pub fn text_style(mut self, style: TextStyleRefinement) -> Self {
        self.text_style = Some(style);
        self
    }

    /// Overrides the selection background, which defaults to the theme's
    /// `colors.selection` token.
    pub fn selection_color(mut self, color: Hsla) -> Self {
        self.selection_color = Some(color);
        self
    }

    fn paint_selection(
        layout: &gpui::TextLayout,
        range: Range<usize>,
        color: Hsla,
        window: &mut Window,
    ) {
        let (Some(start), Some(end)) = (
            crate::selection_start_position(layout, range.start),
            layout.position_for_index(range.end),
        ) else {
            return;
        };
        for bounds in selection_quad_bounds(start, end, layout.bounds(), layout.line_height()) {
            window.paint_quad(PaintQuad {
                bounds,
                background: color.into(),
                corner_radii: Corners::default(),
                border_widths: Edges::default(),
                border_color: transparent_black(),
                border_style: BorderStyle::default(),
            });
        }
    }
}

fn selection_quad_bounds(
    start: Point<Pixels>,
    end: Point<Pixels>,
    bounds: Bounds<Pixels>,
    line_height: Pixels,
) -> Vec<Bounds<Pixels>> {
    if start.y == end.y {
        return vec![Bounds::from_corners(
            start,
            Point::new(end.x, end.y + line_height),
        )];
    }

    let mut quads = vec![Bounds::from_corners(
        start,
        Point::new(bounds.right(), start.y + line_height),
    )];
    if end.y > start.y + line_height {
        quads.push(Bounds::from_corners(
            Point::new(bounds.left(), start.y + line_height),
            Point::new(bounds.right(), end.y),
        ));
    }
    quads.push(Bounds::from_corners(
        Point::new(bounds.left(), end.y),
        Point::new(end.x, end.y + line_height),
    ));
    quads
}

impl IntoElement for SelectableText {
    type Element = Self;

    fn into_element(self) -> Self::Element {
        self
    }
}

impl Element for SelectableText {
    type RequestLayoutState = TextSelectionHandle;
    type PrepaintState = Hitbox;

    fn id(&self) -> Option<ElementId> {
        Some(self.id.clone())
    }

    fn source_location(&self) -> Option<&'static std::panic::Location<'static>> {
        None
    }

    fn request_layout(
        &mut self,
        global_id: Option<&GlobalElementId>,
        inspector_id: Option<&InspectorElementId>,
        window: &mut Window,
        cx: &mut App,
    ) -> (LayoutId, Self::RequestLayoutState) {
        let handle = self.handle.clone().unwrap_or_else(|| {
            window.with_element_state(
                global_id.expect("SelectableText must have a stable element id"),
                |retained: Option<TextSelectionHandle>, _| {
                    let handle =
                        retained.unwrap_or_else(|| TextSelectionHandle::new(self.text.clone(), cx));
                    (handle.clone(), handle)
                },
            )
        });
        let (layout_id, ()) = if let Some(style) = self.text_style.clone() {
            window.with_text_style(Some(style), |window| {
                self.styled_text
                    .request_layout(global_id, inspector_id, window, cx)
            })
        } else {
            self.styled_text
                .request_layout(global_id, inspector_id, window, cx)
        };
        (layout_id, handle)
    }

    fn prepaint(
        &mut self,
        global_id: Option<&GlobalElementId>,
        inspector_id: Option<&InspectorElementId>,
        bounds: Bounds<Pixels>,
        handle: &mut Self::RequestLayoutState,
        window: &mut Window,
        cx: &mut App,
    ) -> Self::PrepaintState {
        self.styled_text
            .prepaint(global_id, inspector_id, bounds, &mut (), window, cx);
        let hitbox = window.insert_hitbox(bounds, HitboxBehavior::Normal);
        let registration = TextSelectionRegistration::new(hitbox.clone(), bounds)
            .with_document_order(self.document_order)
            .with_text_bounds(vec![bounds])
            .with_rendered_element(handle, window, cx);
        // The ends paint registers, carried through until it does: cleared
        // here and set again there, every frame would count as the ends
        // moving, which redraws a touch selection's handles for ever.
        let registration = match handle.registered_selection_edges(window, cx) {
            Some((start, end)) => registration.with_selection_edges(start, end),
            None => registration,
        };
        handle.register(registration, window, cx);
        hitbox
    }

    fn paint(
        &mut self,
        global_id: Option<&GlobalElementId>,
        inspector_id: Option<&InspectorElementId>,
        bounds: Bounds<Pixels>,
        handle: &mut Self::RequestLayoutState,
        hitbox: &mut Self::PrepaintState,
        window: &mut Window,
        cx: &mut App,
    ) {
        let layout = self.styled_text.layout().clone();
        let copy_text_before = handle.projected_copy_text(cx);
        let projection = handle.update_runs(
            &[
                TextSelectionRun::new(self.text.clone(), layout.clone(), bounds)
                    .with_document_order(self.document_order),
            ],
            cx,
        );
        if copy_text_before != handle.projected_copy_text(cx) {
            window.refresh();
        }
        let color = self
            .selection_color
            .unwrap_or_else(|| crate::Theme::global(cx).tokens.colors.selection);
        let mut edges: Option<(usize, usize)> = None;
        for range in projection.ranges().iter().flatten().cloned() {
            edges = Some(edges.map_or((range.start, range.end), |(start, end)| (start.min(range.start), end.max(range.end))));
            Self::paint_selection(&layout, range, color, window);
        }
        // Registered again with where the selection's ends were drawn, as a
        // TextView does after its paint, so `TextSelection::painted_edges`
        // knows this text's part of a selection too.
        let line_height = layout.line_height();
        let painted = edges.and_then(|(start, end)| Some((crate::selection_start_position(&layout, start)?, layout.position_for_index(end)?))).map(|(start, end)| {
            (crate::touch_selection::caret_line_box(start, line_height), crate::touch_selection::caret_line_box(end, line_height))
        });
        // Only when they differ from what prepaint carried over.
        if painted != handle.registered_selection_edges(window, cx) {
            let registration = TextSelectionRegistration::new(hitbox.clone(), bounds)
                .with_document_order(self.document_order)
                .with_text_bounds(vec![bounds])
                .with_rendered_element(handle, window, cx);
            let registration = match painted {
                Some((start, end)) => registration.with_selection_edges(start, end),
                None => registration,
            };
            handle.register(registration, window, cx);
        }
        self.paint_links(&layout, hitbox, window);
        self.styled_text.paint(
            global_id,
            inspector_id,
            bounds,
            &mut (),
            &mut (),
            window,
            cx,
        );
    }
}

#[cfg(test)]
mod tests {
    use std::{cell::Cell, rc::Rc};

    use gpui::{
        Bounds, Context, IntoElement, Modifiers, MouseButton, ParentElement as _, Render,
        Styled as _, TestAppContext, Window, div, point, px, size,
    };

    use super::SelectableText;
    use crate::{TextSelection, TextSelectionHandle, TextSelectionLayer};

    struct SelectableTextTestView;

    impl Render for SelectableTextTestView {
        fn render(&mut self, _: &mut Window, _: &mut Context<Self>) -> impl IntoElement {
            div().size_full().child(TextSelectionLayer).child(
                div()
                    .w(px(240.))
                    .h(px(32.))
                    .child(SelectableText::new("local", "alpha beta")),
            )
        }
    }

    #[gpui::test]
    fn explicit_handle_constructor_preserves_document_contract(cx: &mut TestAppContext) {
        cx.update(|cx| {
            let handle = TextSelectionHandle::new("alpha beta", cx);
            let _ = SelectableText::with_handle("plain", handle, "alpha beta").document_order(42);
        });
    }

    #[gpui::test]
    fn local_handle_participates_in_window_selection(cx: &mut TestAppContext) {
        let (_, cx) = cx.add_window_view(|_, _| SelectableTextTestView);
        cx.update(|window, cx| {
            let _ = window.draw(cx);
        });

        cx.simulate_mouse_down(
            gpui::point(px(1.), px(12.)),
            MouseButton::Left,
            Modifiers::default(),
        );
        cx.simulate_mouse_move(
            gpui::point(px(220.), px(12.)),
            Some(MouseButton::Left),
            Modifiers::default(),
        );
        cx.simulate_mouse_up(
            gpui::point(px(220.), px(12.)),
            MouseButton::Left,
            Modifiers::default(),
        );
        cx.update(|window, cx| {
            let _ = window.draw(cx);
            assert_eq!(TextSelection::selected_text(window, cx), "alpha beta");
        });
    }

    struct CopyCallbackTestView {
        handle: TextSelectionHandle,
    }

    impl Render for CopyCallbackTestView {
        fn render(&mut self, _: &mut Window, _: &mut Context<Self>) -> impl IntoElement {
            div()
                .size_full()
                .child(TextSelectionLayer)
                .child(SelectableText::new("local", "alpha beta"))
                .child(SelectableText::with_handle(
                    "custom",
                    self.handle.clone(),
                    "gamma",
                ))
        }
    }

    #[gpui::test]
    fn paint_does_not_resolve_window_selected_text(cx: &mut TestAppContext) {
        let copies = Rc::new(Cell::new(0));
        let handle = cx.update(|cx| {
            let handle = TextSelectionHandle::new("gamma", cx);
            let copies = copies.clone();
            handle.copy_with(
                move |_| {
                    copies.set(copies.get() + 1);
                    "gamma".into()
                },
                cx,
            );
            handle.set_local_selection(true, cx);
            handle
        });
        let (_, cx) = cx.add_window_view(|_, _| CopyCallbackTestView { handle });
        cx.update(|window, cx| {
            let _ = window.draw(cx);
        });
        copies.set(0);

        cx.update(|window, cx| {
            let _ = window.draw(cx);
        });

        assert_eq!(copies.get(), 0);
    }

    struct LinkTestView {
        followed: Rc<std::cell::RefCell<Vec<String>>>,
    }

    impl Render for LinkTestView {
        fn render(&mut self, _: &mut Window, _: &mut Context<Self>) -> impl IntoElement {
            let followed = self.followed.clone();
            div().size_full().child(TextSelectionLayer).child(
                div().w(px(400.)).h(px(32.)).child(
                    SelectableText::new("linked", "https://example.com and words").links(
                        [0..19],
                        gpui::blue(),
                        move |url, _, _, _| followed.borrow_mut().push(url.to_string()),
                    ),
                ),
            )
        }
    }

    #[gpui::test]
    fn a_click_on_a_link_follows_it_and_a_drag_selects(cx: &mut TestAppContext) {
        let followed = Rc::new(std::cell::RefCell::new(Vec::new()));
        let view_followed = followed.clone();
        let (_, cx) = cx.add_window_view(move |_, _| LinkTestView { followed: view_followed });
        cx.update(|window, cx| {
            let _ = window.draw(cx);
        });

        // A click on the address.
        cx.simulate_mouse_down(point(px(10.), px(8.)), MouseButton::Left, Modifiers::default());
        cx.simulate_mouse_up(point(px(10.), px(8.)), MouseButton::Left, Modifiers::default());
        assert_eq!(*followed.borrow(), ["https://example.com"]);

        // A drag across it selects instead.
        cx.simulate_mouse_down(point(px(1.), px(8.)), MouseButton::Left, Modifiers::default());
        cx.simulate_mouse_move(point(px(60.), px(8.)), Some(MouseButton::Left), Modifiers::default());
        cx.simulate_mouse_up(point(px(60.), px(8.)), MouseButton::Left, Modifiers::default());
        assert_eq!(followed.borrow().len(), 1);

        // A click on the words after it isn't a link.
        cx.update(|window, cx| TextSelection::clear(window, cx));
        cx.simulate_mouse_down(point(px(390.), px(8.)), MouseButton::Left, Modifiers::default());
        cx.simulate_mouse_up(point(px(390.), px(8.)), MouseButton::Left, Modifiers::default());
        assert_eq!(followed.borrow().len(), 1);
    }

    #[test]
    fn wrapped_selection_paints_full_width_middle_lines() {
        let bounds = Bounds::new(point(px(10.), px(20.)), size(px(100.), px(100.)));
        let quads = super::selection_quad_bounds(
            point(px(40.), px(20.)),
            point(px(30.), px(80.)),
            bounds,
            px(20.),
        );

        assert_eq!(
            quads,
            vec![
                Bounds::from_corners(point(px(40.), px(20.)), point(px(110.), px(40.))),
                Bounds::from_corners(point(px(10.), px(40.)), point(px(110.), px(80.))),
                Bounds::from_corners(point(px(10.), px(80.)), point(px(30.), px(100.))),
            ]
        );
    }

    #[gpui::test]
    fn highlights_accepts_unsorted_overlapping_and_out_of_bounds_ranges(cx: &mut TestAppContext) {
        struct HighlightedView;
        impl Render for HighlightedView {
            fn render(&mut self, _: &mut Window, _: &mut Context<Self>) -> impl IntoElement {
                let s = gpui::HighlightStyle {
                    color: Some(gpui::blue()),
                    ..Default::default()
                };
                div().size_full().child(TextSelectionLayer).child(
                    div().w(px(240.)).h(px(32.)).child(
                        SelectableText::new("hi", "const x = \"hé\";").highlights([
                            (6..10, s),
                            (0..5, s),
                            (3..8, s),
                            // Mid-codepoint and past-end ranges are ignored cleanly.
                            (12..13, s),
                            (0..999, s),
                        ]),
                    ),
                )
            }
        }
        let (_, cx) = cx.add_window_view(|_, _| HighlightedView);
        cx.update(|window, cx| {
            let _ = window.draw(cx);
        });
    }
}
