// The Recipes view (docs/protocol/projects.md "Recipes"):
// techniques worth keeping that an agent sets up for anyone. The sidebar
// groups the ones added into Active and Paused; the main panel shows them all
// in a fluid grid with switches on each card, or one recipe's page: top
// actions (Customise, On/Off, More), what it does, what it sets up, a mock
// thread with its docked Needs you card, and once added its last 30 days and
// log.
//
// Every click shows at once: the switch moves and goes back if the runner
// says no; Add, New recipe, Customise and Remove spin and take no second
// click until the runner has answered, then open the thread it started.
use crate::a11y::A11yRole as _;
use crate::app::Threadbear;
use crate::home_page::mode_header;
use crate::icons;
use crate::mac_switch::MacSwitch;
use crate::shell::SidebarMode;
use crate::sidebar::{icon, palette, tipped, Palette, LEADING, OUTER_INSET, TRAILING};
use crate::spinner::Spinner;
use crate::tips::Tip as _;
use crate::{call, style};
use gpui_kit::base::TestSupportExt as _;
use gpui_kit::component::button::{Button, ButtonVariants as _};
use gpui_kit::component::dialog::DialogButtonProps;
use gpui_kit::component::menu::{PopupMenu, PopupMenuItem};
use gpui_kit::component::{
    h_flex, v_flex, ActiveTheme as _, Disableable as _, Sizable as _, StyledExt as _,
    WindowExt as _,
};
use gpui_kit::prelude::*;
use gpui_kit::*;
// The zoom-aware px (style.rs), in place of GPUI's.
use crate::style::px;
use serde_json::{json, Value};
use std::cell::Cell;
use std::collections::{HashMap, HashSet};
use std::rc::Rc;
use threadbear_core::chrono::Local;
use threadbear_core::recipes::{
    self as rules, Day, Recipe, RecipeDetail, RecipeSetupItem, RecipeState,
};
use threadbear_core::tour::DOCS_SITE;

/// The gallery's cards: as many columns of at least this width as fit.
const CARD_MIN: f32 = 248.;
const CARD_GAP: f32 = 16.;
const CARD_HEADER: f32 = 92.;
const TILE: f32 = 52.;
/// Only the example's message body scrolls past this height; its Needs you
/// card stays docked underneath so it is never clipped.
const EXAMPLE_BODY_MAX: f32 = 280.;

thread_local! {
    /// The gallery's width last frame, for this frame's columns.
    static GRID_WIDTH: Rc<Cell<f32>> = Rc::new(Cell::new(900.));
}

/// What the view holds (`Threadbear::recipes`).
pub(crate) struct RecipesState {
    /// Once `recipes.list` has answered.
    pub(crate) list: Option<Vec<Recipe>>,
    /// The recipe whose page is in the main panel; None for the gallery.
    pub(crate) open: Option<String>,
    /// `recipes.get` answers, for the pages.
    pub(crate) details: HashMap<String, RecipeDetail>,
    /// "add:<id>", "on:<id>", "remove:<id>", "change:<id>", "new" while on
    /// their way.
    pub(crate) busy: HashSet<String>,
    list_scroll: ScrollHandle,
    /// The gallery and the page; a scripted click scrolls it to what it's after.
    pub(crate) home_scroll: ScrollHandle,
    /// The example each page shows (its dots), by recipe id.
    example_at: HashMap<String, usize>,
    /// Inside the example's little thread.
    example_scroll: ScrollHandle,
    /// Whether "What it set up" is expanded, by recipe id (defaults to
    /// collapsed once added, expanded before adding).
    setup_expanded: HashMap<String, bool>,
}

impl RecipesState {
    pub(crate) fn new() -> Self {
        RecipesState {
            list: None,
            open: None,
            details: HashMap::new(),
            busy: HashSet::new(),
            list_scroll: ScrollHandle::new(),
            home_scroll: ScrollHandle::new(),
            example_at: HashMap::new(),
            example_scroll: ScrollHandle::new(),
            setup_expanded: HashMap::new(),
        }
    }

    fn recipe(&self, id: &str) -> Option<&Recipe> {
        self.list.as_ref()?.iter().find(|r| r.id == id)
    }

    fn replace(&mut self, recipe: Recipe) {
        if let Some(list) = self.list.as_mut() {
            match list.iter_mut().find(|r| r.id == recipe.id) {
                Some(slot) => *slot = recipe.clone(),
                None => list.push(recipe.clone()),
            }
            rules::sort(list);
        }
        if let Some(d) = self.details.get_mut(&recipe.id) {
            d.recipe = recipe;
        }
    }
}

impl Threadbear {
    /// After hello, on opening the view, and on `recipes.updated`: the list,
    /// then the page of the one open.
    pub(crate) fn load_recipes(&mut self, cx: &mut Context<Self>) {
        let client = self.client.clone();
        cx.spawn(async move |this, cx| {
            let Ok(v) = call(client, "recipes.list", json!({})).await else {
                return;
            };
            this.update(cx, |this, cx| {
                this.recipes.list = Some(Recipe::decode_list(&v["recipes"]));
                if let Some(open) = this.recipes.open.clone() {
                    this.load_recipe(open, cx);
                }
                cx.notify();
            })
            .ok();
        })
        .detach();
    }

    fn load_recipe(&mut self, id: String, cx: &mut Context<Self>) {
        let client = self.client.clone();
        cx.spawn(async move |this, cx| {
            let Ok(v) = call(client, "recipes.get", json!({ "id": id })).await else {
                return;
            };
            this.update(cx, |this, cx| {
                if let Some(detail) = RecipeDetail::decode(&v["recipe"]) {
                    this.recipes
                        .details
                        .insert(detail.recipe.id.clone(), detail);
                    cx.notify();
                }
            })
            .ok();
        })
        .detach();
    }

    /// The view, with the gallery or a recipe's page beside it.
    pub(crate) fn show_recipes(&mut self, page: Option<String>, cx: &mut Context<Self>) {
        // A page or the gallery opens at its top, not where the last was.
        if self.recipes.open != page {
            self.recipes.home_scroll.set_offset(Point::default());
            self.recipes.example_scroll.set_offset(Point::default());
        }
        self.recipes.open = page.clone();
        self.set_mode(SidebarMode::Recipes, cx);
        // set_mode leaves things be when the view's already up with its page.
        self.shows_home = true;
        self.load_recipes(cx);
        if let Some(id) = page {
            self.load_recipe(id, cx);
        }
        cx.notify();
    }

    /// The switch: moves at once, and goes back with the runner's reason if
    /// it says no.
    fn set_recipe_on(&mut self, id: String, on: bool, cx: &mut Context<Self>) {
        let key = format!("on:{id}");
        if self.recipes.busy.contains(&key) {
            return;
        }
        let Some(before) = self.recipes.recipe(&id).cloned() else {
            return;
        };
        let guess = rules::guess_on(&before, on);
        self.recipes.replace(guess.clone());
        self.recipes.busy.insert(key.clone());
        cx.notify();
        // On is agreeing to its habit's words: the ones shown here.
        let mut params = json!({ "id": id, "on": on });
        if let Some(h) = before.habit.as_ref().filter(|_| on) {
            params["habit"] = json!(h.text);
            params["name"] = json!(before.name);
        }
        let going = crate::call_action(self.client.clone(), "recipes.setOn", params);
        cx.spawn(async move |this, cx| {
            let res = going.await;
            this.update(cx, |this, cx| {
                this.recipes.busy.remove(&key);
                match res {
                    Ok(v) => {
                        if let Some(r) = Recipe::decode(&v["recipe"]) {
                            this.recipes.replace(r);
                        }
                    }
                    Err(e) => {
                        if this.recipes.recipe(&before.id) == Some(&guess) {
                            this.recipes.replace(before);
                        }
                        this.show_error(e.message, cx);
                        // Its wording may have changed under the click.
                        this.load_recipes(cx);
                    }
                }
                cx.notify();
            })
            .ok();
        })
        .detach();
    }

    /// Add, New recipe and Change it: the runner starts a thread, which opens.
    fn start_recipe_thread(
        &mut self,
        key: String,
        method: &'static str,
        params: Value,
        cx: &mut Context<Self>,
    ) {
        if !self.recipes.busy.insert(key.clone()) {
            return;
        }
        cx.notify();
        let going = crate::call_action(self.client.clone(), method, params);
        cx.spawn(async move |this, cx| {
            let res = going.await;
            this.update(cx, |t, cx| {
                t.recipes.busy.remove(&key);
                match res {
                    Ok(v) => {
                        let id = v["threadId"].as_str().unwrap_or_default().to_owned();
                        if id.is_empty() {
                            t.show_error(
                                "The runner didn't say what thread it started.".to_owned(),
                                cx,
                            );
                        } else {
                            // Listed now when the runner sent it, so it opens
                            // before threads.created.
                            if let Ok(thread) = serde_json::from_value::<
                                threadbear_core::inbox::ThreadSummary,
                            >(v["thread"].clone())
                            {
                                if thread.id == id {
                                    t.store_reply_summary(thread);
                                }
                            }
                            let (me, window) = (cx.entity().downgrade(), t.main_window);
                            cx.defer(move |cx| {
                                window
                                    .update(cx, |_, window, cx| {
                                        me.update(cx, |this, cx| this.open(id, window, cx)).ok()
                                    })
                                    .ok();
                            });
                        }
                        t.load_recipes(cx);
                    }
                    Err(e) => t.show_error(e.message, cx),
                }
                cx.notify();
            })
            .ok();
        })
        .detach();
    }

    fn add_recipe(&mut self, id: String, cx: &mut Context<Self>) {
        // Only a habit: nothing to set up, so adding it is switching it on.
        if self.recipes.recipe(&id).is_some_and(|r| r.instant) {
            self.set_recipe_on(id, true, cx);
            return;
        }
        let mut params = json!({ "id": id });
        if let Some(r) = self.recipes.recipe(&id) {
            if let Some(h) = &r.habit {
                params["habit"] = json!(h.text);
                params["name"] = json!(r.name);
            }
        }
        self.start_recipe_thread(format!("add:{id}"), "recipes.add", params, cx);
    }

    fn new_recipe(&mut self, cx: &mut Context<Self>) {
        self.start_recipe_thread("new".to_owned(), "recipes.create", json!({}), cx);
    }

    fn change_recipe(&mut self, id: String, cx: &mut Context<Self>) {
        self.start_recipe_thread(
            format!("change:{id}"),
            "recipes.create",
            json!({ "editId": id }),
            cx,
        );
    }

    /// Remove, after asking: its schedules go, its files stay.
    fn remove_recipe(&mut self, id: String, window: &mut Window, cx: &mut Context<Self>) {
        let Some(recipe) = self.recipes.recipe(&id) else {
            return;
        };
        let title = format!("Remove \u{201C}{}\u{201D}?", recipe.name);
        let entity = cx.entity().downgrade();
        window.open_alert_dialog(cx, move |alert, _, _| {
            let (entity, id) = (entity.clone(), id.clone());
            alert
                .title(title.clone())
                .description("Its schedules are deleted, agents stop being told its habit if it has one, and it goes back to the gallery, ready to add again. Its files stay where they are.")
                .button_props(DialogButtonProps::default().ok_text("Remove").show_cancel(true))
                .on_ok(move |_, _, cx| {
                    let id = id.clone();
                    entity.update(cx, move |this, cx| this.confirmed_remove_recipe(id, cx)).ok();
                    true
                })
        });
    }

    fn confirmed_remove_recipe(&mut self, id: String, cx: &mut Context<Self>) {
        let key = format!("remove:{id}");
        if !self.recipes.busy.insert(key.clone()) {
            return;
        }
        cx.notify();
        let going = crate::call_action(self.client.clone(), "recipes.remove", json!({ "id": id }));
        cx.spawn(async move |this, cx| {
            let res = going.await;
            this.update(cx, |this, cx| {
                this.recipes.busy.remove(&key);
                match res {
                    Ok(_) => this.load_recipes(cx),
                    Err(e) => this.show_error(e.message, cx),
                }
                cx.notify();
            })
            .ok();
        })
        .detach();
    }

    // ------------------------------------------------------------ sidebar

    /// The sidebar's view: New recipe, Browse recipes, then added recipes
    /// grouped cleanly into Active and Paused (switches live on the cards and
    /// each recipe's page).
    pub(crate) fn render_recipes_list(&mut self, cx: &mut Context<Self>) -> AnyElement {
        let p = palette(cx);
        let list = self.recipes.list.clone().unwrap_or_default();
        let mut rows = v_flex().px(px(OUTER_INSET)).pt(px(4.)).pb(px(32.));
        if self.recipes.list.is_none() {
            rows = rows.child(
                div()
                    .pl(px(LEADING))
                    .pt(px(10.))
                    .text_size(px(style::size::SIDEBAR_PREVIEW))
                    .text_color(p.secondary)
                    .child("Loading…"),
            );
        }
        let active = rules::active(&list);
        let paused = rules::paused(&list);
        if !active.is_empty() {
            rows = rows.child(sidebar_section_header("Active", active.len(), &p));
            for recipe in &active {
                rows = rows.child(self.render_recipe_row(recipe, false, &p, cx));
            }
        }
        if !paused.is_empty() {
            rows = rows.child(sidebar_section_header("Paused", paused.len(), &p));
            for recipe in &paused {
                rows = rows.child(self.render_recipe_row(recipe, true, &p, cx));
            }
        }
        if self.recipes.list.is_some() && active.is_empty() && paused.is_empty() {
            rows = rows.child(div().pl(px(LEADING)).pr(px(TRAILING)).pt(px(10.)).text_size(px(style::size::SIDEBAR_PREVIEW)).line_height(px(17.)).text_color(p.secondary).child("None added yet. Browse them and add one, and an agent sets it up with you."));
        }
        let gallery_lit =
            self.home_page() == Some(SidebarMode::Recipes) && self.recipes.open.is_none();
        let side = p.side;
        let new_busy = self.recipes.busy.contains("new");
        v_flex()
            .relative()
            .size_full()
            .bg(p.side)
            .child(mode_header("Recipes", Some(rules::on_count(&list)), &p))
            .child(
                div()
                    .px(px(OUTER_INSET))
                    .child(sidebar_button(
                        "recipes-new",
                        "plus",
                        "New recipe",
                        "Write a recipe of your own with an agent",
                        new_busy,
                        false,
                        &p,
                        cx.listener(|this, _: &ClickEvent, _, cx| this.new_recipe(cx)),
                    ))
                    .child(sidebar_button(
                        "recipes-browse",
                        "square.grid.2x2",
                        "Browse recipes",
                        "See every recipe, added or not",
                        false,
                        gallery_lit,
                        &p,
                        cx.listener(|this, _: &ClickEvent, _, cx| this.show_recipes(None, cx)),
                    )),
            )
            .child(
                div()
                    .relative()
                    .flex_1()
                    .min_h_0()
                    .child(
                        div()
                            .id("recipes-list")
                            .size_full()
                            .overflow_y_scroll()
                            .track_scroll(&self.recipes.list_scroll)
                            .child(rows),
                    )
                    .child(
                        div()
                            .absolute()
                            .left_0()
                            .right_0()
                            .bottom_0()
                            .h(px(34.))
                            .bg(linear_gradient(
                                180.,
                                linear_color_stop(side.opacity(0.), 0.),
                                linear_color_stop(side, 0.88),
                            )),
                    ),
            )
            .into_any_element()
    }

    /// One recipe added: compact single-line row (icon + name). One still
    /// setting up keeps its setup-thread link underneath.
    fn render_recipe_row(
        &mut self,
        recipe: &Recipe,
        muted: bool,
        p: &Palette,
        cx: &mut Context<Self>,
    ) -> AnyElement {
        let id = recipe.id.clone();
        let lit = self.home_page() == Some(SidebarMode::Recipes)
            && self.recipes.open.as_deref() == Some(id.as_str());
        let setting_up = recipe.state == RecipeState::SettingUp;
        let attention = recipe.needs_attention();
        let accent = style::control_accent(cx);
        let (hover, selected) = (p.hover, p.selected);
        let open_id = id.clone();
        let head = tipped!(
            h_flex()
                .items_center()
                .gap(px(8.))
                .pl(px(LEADING))
                .pr(px(TRAILING))
                .py(px(6.))
                .rounded(px(6.))
                .when(lit, move |s| s.bg(selected))
                .when(!lit, move |s| s.hover(move |s| s.bg(hover))),
            ElementId::Name(format!("recipe-row-{id}").into()),
            format!("Open {}'s page", recipe.name),
            gpui_kit::Role::ListItem
        )
        .on_click(cx.listener(move |this, _: &ClickEvent, _, cx| {
            this.show_recipes(Some(open_id.clone()), cx)
        }))
        .child(
            div()
                .flex_none()
                .text_size(px(14.))
                .child(recipe.icon.clone()),
        )
        .child(
            div()
                .flex_1()
                .min_w_0()
                .truncate()
                .text_size(px(style::size::SIDEBAR_TITLE))
                .line_height(px(18.))
                .when(!muted, |s| s.font_medium().text_color(p.fg))
                .when(muted, |s| s.text_color(p.secondary))
                .child(recipe.name.clone()),
        )
        .when(attention, |s| {
            s.child(
                div()
                    .id(ElementId::Name(format!("recipe-row-star-{id}").into()))
                    .flex_none()
                    .tip("Updated wording waiting for your approval")
                    .child(icon("star.fill", 11., accent)),
            )
        })
        .when(!attention && setting_up, |s| {
            s.child(div().flex_none().size(px(7.)).rounded_full().bg(accent))
        });
        let mut row = v_flex().pt(px(2.)).child(head);
        // Setting up: its thread, to finish it.
        if let (RecipeState::SettingUp, Some(thread)) =
            (recipe.state, recipe.setup_thread_id.clone())
        {
            row = row.child(self.recipe_setup_line(
                format!("recipe-setup-{id}"),
                thread,
                "Its setup thread".to_owned(),
                "Open the thread setting it up".to_owned(),
                p,
                cx,
            ));
        }
        row.into_any_element()
    }

    /// A line under its recipe in the sidebar, behind a guide line: the
    /// thread setting it up.
    fn recipe_setup_line(
        &mut self,
        key: String,
        thread: String,
        line: String,
        tip: String,
        p: &Palette,
        cx: &mut Context<Self>,
    ) -> AnyElement {
        let (hover, guide) = (p.hover, p.guide);
        tipped!(
            h_flex()
                .ml(px(LEADING + 6.))
                .pl(px(10.))
                .pr(px(TRAILING))
                .py(px(4.))
                .gap(px(6.))
                .border_l_2()
                .border_color(guide)
                .hover(move |s| s.bg(hover)),
            ElementId::Name(key.into()),
            tip,
            gpui_kit::Role::Link
        )
        .on_click(cx.listener(move |this, _: &ClickEvent, window, cx| {
            this.open(thread.clone(), window, cx)
        }))
        .child(
            div()
                .flex_1()
                .min_w_0()
                .truncate()
                .text_size(px(style::size::SIDEBAR_PREVIEW))
                .line_height(px(16.))
                .text_color(p.secondary)
                .child(line),
        )
        .into_any_element()
    }

    /// A recipe's switch, or a spinner while its answer is on its way.
    fn recipe_switch(
        &mut self,
        recipe: &Recipe,
        place: &str,
        cx: &mut Context<Self>,
    ) -> AnyElement {
        let id = recipe.id.clone();
        let busy = self.recipes.busy.contains(&format!("on:{id}"));
        let on = recipe.state.switch_on();
        let tip = match (recipe.state, on) {
            (RecipeState::SettingUp, _) => {
                "Being set up. Turn it off and it stays off once it's ready".to_owned()
            }
            (_, true) if recipe.instant => {
                "On. Turn it off and agents stop being told its habit".to_owned()
            }
            (_, false) if recipe.instant => {
                "Off. Turn it on and every thread's agent is told its habit".to_owned()
            }
            (_, true) => format!(
                "On. Turn it off to pause {}",
                if recipe.is_runner_feature() {
                    "it"
                } else {
                    "its schedules"
                }
            ),
            (_, false) => format!(
                "Off. Turn it on to {}",
                if recipe.is_runner_feature() {
                    "start it again"
                } else {
                    "resume its schedules"
                }
            ),
        };
        let me = cx.entity().downgrade();
        div()
            .id(ElementId::Name(
                format!("recipe-switch-{place}-{id}").into(),
            ))
            .flex_none()
            .test_support()
            .a11y_role(Role::GenericContainer)
            .aria_label(tip.clone())
            .tip(tip)
            // The row behind opens the page; the switch is its own.
            .on_mouse_down(MouseButton::Left, |_, _, cx| cx.stop_propagation())
            .on_click(|_, _, cx| cx.stop_propagation())
            .child(
                MacSwitch::new(SharedString::from(format!("recipe-on-{place}-{id}")), on)
                    .outside_form()
                    .disabled(busy)
                    .on_change(move |on, _, cx| {
                        let id = id.clone();
                        me.update(cx, |this, cx| this.set_recipe_on(id, on, cx))
                            .ok();
                    }),
            )
            .into_any_element()
    }

    // ---------------------------------------------------------- main panel

    /// The main panel: a recipe's page, or the gallery.
    pub(crate) fn render_recipes_home(&mut self, cx: &mut Context<Self>) -> AnyElement {
        let page = self
            .recipes
            .open
            .clone()
            .and_then(|id| self.recipes.recipe(&id).cloned());
        let is_page = page.is_some();
        let body = match page {
            Some(recipe) => self.render_recipe_page(recipe, cx),
            None => self.render_recipe_gallery(cx),
        };
        let mut inner = v_flex()
            .w_full()
            .px(px(32.))
            .pt(px(28.))
            .pb(px(48.))
            .gap(px(18.))
            .child(body);
        if is_page {
            inner = inner.max_w(px(1180.));
        }
        div()
            .id("recipes-home")
            .size_full()
            .overflow_y_scroll()
            .track_scroll(&self.recipes.home_scroll)
            .child(h_flex().w_full().justify_center().child(inner))
            .into_any_element()
    }

    fn render_recipe_gallery(&mut self, cx: &mut Context<Self>) -> AnyElement {
        let secondary = style::secondary_text(cx);
        let busy = self.recipes.busy.contains("new");
        let help_btn = tipped!(
            h_flex()
                .items_center()
                .gap(px(5.))
                .px(px(10.))
                .py(px(6.))
                .rounded(px(7.))
                .text_size(px(style::size::LABEL))
                .text_color(secondary)
                .cursor_pointer()
                .hover(|s| s.bg(style::hover_fill(cx))),
            "recipes-help-home",
            "Read what recipes are and how they work, in the docs",
            gpui_kit::Role::Button
        )
        .on_click(|_: &ClickEvent, _, cx| {
            crate::open_gate::open_web(&format!("{DOCS_SITE}/recipes"), cx);
        })
        .child(icon("questionmark.circle", 13., secondary))
        .child("How recipes work");
        let header = h_flex()
            .w_full()
            .items_start()
            .gap(px(10.))
            .child(
                v_flex()
                    .flex_1()
                    .min_w_0()
                    .gap(px(8.))
                    .child(div().text_size(px(24.)).line_height(px(29.)).font_semibold().child("Recipes"))
                    .child(div().text_size(px(style::size::LABEL)).line_height(px(17.)).text_color(secondary).child("Techniques worth keeping. Add one and an agent sets it up with you; switch it off and on whenever you like.")),
            )
            .child(
                h_flex()
                    .mt(px(4.))
                    .items_center()
                    .gap(px(8.))
                    .child(help_btn)
                    .child(crate::projects_page::icon_push_button(
                        "recipes-new-home",
                        "plus",
                        "New recipe",
                        "Write a recipe of your own with an agent",
                        busy,
                        cx,
                        cx.listener(|this, _: &ClickEvent, _, cx| this.new_recipe(cx)),
                    )),
            );
        let list = self.recipes.list.clone().unwrap_or_default();
        let body: AnyElement = if self.recipes.list.is_none() {
            div()
                .text_size(px(style::size::LABEL))
                .text_color(secondary)
                .child("Loading…")
                .into_any_element()
        } else if list.is_empty() {
            div()
                .text_size(px(style::size::LABEL))
                .text_color(secondary)
                .child("No recipes yet. Write one with New recipe.")
                .into_any_element()
        } else {
            self.render_recipe_cards(list, cx)
        };
        v_flex()
            .gap(px(22.))
            .child(header)
            .child(body)
            .into_any_element()
    }

    fn render_recipe_cards(&mut self, list: Vec<Recipe>, cx: &mut Context<Self>) -> AnyElement {
        let measured = GRID_WIDTH.with(|w| w.clone());
        let width = measured.get().max(CARD_MIN);
        let (_, card_width) = rules::gallery_layout(width, CARD_MIN, CARD_GAP);
        let mut grid = h_flex()
            .w_full()
            .flex_wrap()
            .items_start()
            .gap_x(px(CARD_GAP))
            .gap_y(px(CARD_GAP));
        for recipe in list {
            grid = grid.child(self.render_recipe_card(recipe, card_width, cx));
        }
        let probe = measured;
        let notify = cx.entity().downgrade();
        div()
            .relative()
            .w_full()
            .child(grid)
            .child(
                canvas(
                    move |bounds, _, cx| {
                        let now = f32::from(bounds.size.width) / style::zoomed(1.);
                        if (probe.get() - now).abs() > 0.5 {
                            probe.set(now);
                            notify.update(cx, |_, cx| cx.notify()).ok();
                        }
                    },
                    |_, _, _, _| {},
                )
                .absolute()
                .top_0()
                .left_0()
                .size_full(),
            )
            .into_any_element()
    }

    /// A card: its header with the icon on its edge, its name and switch (or
    /// + Add), what it does and how it's been going. A click opens its page.
    fn render_recipe_card(
        &mut self,
        recipe: Recipe,
        width: f32,
        cx: &mut Context<Self>,
    ) -> AnyElement {
        let id = recipe.id.clone();
        let card_bg = style::card_background(cx);
        let border = style::card_border(cx);
        let secondary = style::secondary_text(cx);
        let faint = style::faint_text(cx);
        let control = self.recipe_card_control(&recipe, cx);
        let attention = recipe.needs_attention();
        let accent = style::control_accent(cx);
        let stat = recipe.stat_line();
        let open_id = id.clone();
        tipped!(
            v_flex()
                .w(px(width))
                .rounded(px(14.))
                .overflow_hidden()
                .bg(card_bg)
                .border_1()
                .border_color(border)
                .cursor_pointer(),
            ElementId::Name(format!("recipe-card-{id}").into()),
            format!("Open {}'s page", recipe.name),
            gpui_kit::Role::Button
        )
        .on_click(cx.listener(move |this, _: &ClickEvent, _, cx| {
            this.show_recipes(Some(open_id.clone()), cx)
        }))
        .child(
            div()
                .relative()
                .w_full()
                .h(px(CARD_HEADER))
                .child(header_fill(&recipe, 14.))
                .child(
                    icon_tile(&recipe, TILE, cx)
                        .absolute()
                        .left(px(16.))
                        .bottom(px(-TILE * 0.4)),
                ),
        )
        .child(
            v_flex()
                .px(px(16.))
                .pt(px(TILE * 0.4 + 12.))
                .pb(px(14.))
                .gap(px(6.))
                .child(
                    h_flex()
                        .items_center()
                        .gap(px(8.))
                        .child(
                            div()
                                .flex_1()
                                .min_w_0()
                                .truncate()
                                .text_size(px(16.))
                                .line_height(px(20.))
                                .font_semibold()
                                .child(recipe.name.clone()),
                        )
                        .when(attention, |s| {
                            s.child(
                                div()
                                    .id(ElementId::Name(format!("recipe-card-star-{id}").into()))
                                    .flex_none()
                                    .tip("Updated wording waiting for your approval")
                                    .child(icon("star.fill", 12., accent)),
                            )
                        })
                        .child(control),
                )
                .child(
                    div()
                        .h(px(60.))
                        .text_size(px(style::size::LABEL))
                        .line_height(px(19.))
                        .text_color(secondary)
                        .line_clamp(3)
                        .child(recipe.description.clone()),
                )
                .child(div().h(px(1.)).w_full().bg(border))
                .child(
                    div()
                        .h(px(16.))
                        .truncate()
                        .text_size(px(style::size::DETAIL))
                        .line_height(px(16.))
                        .text_color(faint)
                        .child(stat),
                ),
        )
        .into_any_element()
    }

    /// The card's right-side control: the switch once added, or + Add before.
    fn recipe_card_control(&mut self, recipe: &Recipe, cx: &mut Context<Self>) -> AnyElement {
        let id = recipe.id.clone();
        match recipe.state {
            RecipeState::Add => {
                let busy = self.recipes.busy.contains(&format!("add:{id}"));
                let link = style::link_text(cx);
                let tip = if recipe.instant {
                    format!(
                        "Add {}: every thread's agent is told its habit from now on",
                        recipe.name
                    )
                } else {
                    format!(
                        "Add {}: an agent sets it up with you in a new thread",
                        recipe.name
                    )
                };
                tipped!(
                    h_flex()
                        .flex_none()
                        .items_center()
                        .gap(px(4.))
                        .px(px(4.))
                        .text_size(px(style::size::LABEL))
                        .font_medium()
                        .text_color(link)
                        .when(!busy, |s| s.cursor_pointer()),
                    ElementId::Name(format!("recipe-add-card-{id}").into()),
                    tip
                )
                .on_mouse_down(MouseButton::Left, |_, _, cx| cx.stop_propagation())
                .on_click(cx.listener(move |this, _: &ClickEvent, _, cx| {
                    cx.stop_propagation();
                    this.add_recipe(id.clone(), cx);
                }))
                .when(busy, |s| {
                    s.child(Spinner::new().color(link).with_size(px(11.)))
                })
                .child(if busy { "Adding" } else { "+ Add" })
                .into_any_element()
            }
            RecipeState::SettingUp => h_flex()
                .flex_none()
                .items_center()
                .gap(px(6.))
                .child(
                    div()
                        .text_size(px(style::size::DETAIL))
                        .text_color(style::control_accent(cx))
                        .child("Setting up"),
                )
                .child(self.recipe_switch(recipe, "card", cx))
                .into_any_element(),
            RecipeState::On | RecipeState::Off => self.recipe_switch(recipe, "card", cx),
        }
    }

    /// A recipe's page (Option A — adaptive single page): clean banner, top
    /// title + actions (Customise, On/Off, More), and a two-column body that
    /// adapts to whether it's been added yet (before adding: About + What
    /// turning this on sets up beside the example thread; once added: About +
    /// What it set up + example beside its 30-day runs and log).
    fn render_recipe_page(&mut self, recipe: Recipe, cx: &mut Context<Self>) -> AnyElement {
        let id = recipe.id.clone();
        let detail = self.recipes.details.get(&id).cloned();
        let secondary = style::secondary_text(cx);
        let faint = style::faint_text(cx);
        let banner = div()
            .relative()
            .w_full()
            .h(px(164.))
            .mb(px(30.))
            .child(header_fill(&recipe, 16.))
            .child(
                icon_tile(&recipe, 80., cx)
                    .absolute()
                    .left(px(24.))
                    .bottom(px(-28.)),
            );
        let mut byline = recipe.byline();
        if byline.is_empty() && recipe.yours {
            byline = "Yours".to_owned();
        }
        let title_bar = h_flex()
            .w_full()
            .items_start()
            .justify_between()
            .gap(px(16.))
            .pb(px(6.))
            .child(
                v_flex()
                    .flex_1()
                    .min_w_0()
                    .gap(px(4.))
                    .child(
                        div()
                            .text_size(px(28.))
                            .line_height(px(34.))
                            .font_semibold()
                            .child(recipe.name.clone()),
                    )
                    .when(!byline.is_empty(), |s| {
                        s.child(
                            div()
                                .text_size(px(style::size::DETAIL))
                                .text_color(faint)
                                .child(byline.clone()),
                        )
                    }),
            )
            .child(self.render_recipe_page_actions(&recipe, detail.as_ref(), cx));

        let about_el = match &detail {
            Some(d) => {
                let about = if d.about.is_empty() {
                    recipe.description.clone()
                } else {
                    d.about.clone()
                };
                self.recipe_markdown(format!("recipe-about-{id}"), about, cx)
            }
            None => div()
                .text_size(px(style::size::LABEL))
                .line_height(px(19.))
                .text_color(secondary)
                .child(recipe.description.clone())
                .into_any_element(),
        };

        let example_title = if recipe.instant {
            "What it looks like"
        } else {
            "What a run looks like"
        };
        let example_block = detail.as_ref().filter(|d| !d.examples.is_empty()).map(|d| {
            v_flex()
                .w_full()
                .gap(px(10.))
                .child(section_title(example_title))
                .child(self.render_recipe_examples(&recipe, d, cx))
                .into_any_element()
        });

        let mut left = v_flex()
            .flex_1()
            .min_w_0()
            .gap(px(10.))
            .child(about_el)
            .child(self.render_recipe_setup_section(&recipe, detail.as_ref(), cx));
        if recipe.habit.is_some() {
            let stale = recipe.habit_stale();
            let accent = style::control_accent(cx);
            let habit_heading: AnyElement = if stale {
                h_flex()
                    .pt(px(10.))
                    .items_center()
                    .gap(px(6.))
                    .child(icon("star.fill", 12., accent))
                    .child(
                        div()
                            .text_size(px(16.))
                            .line_height(px(20.))
                            .font_semibold()
                            .child("What agents are told"),
                    )
                    .into_any_element()
            } else {
                section_title("What agents are told").into_any_element()
            };
            left = left
                .child(habit_heading)
                .child(self.render_recipe_habit(&recipe, cx));
        }

        let right: Option<AnyElement> = if !recipe.state.added() || recipe.instant {
            // Newcomer view (not added yet) and habit-only recipes: put the
            // example thread right beside About & What it sets up — no empty
            // 0-runs dashboard taking up half the page.
            example_block.map(|ex| {
                v_flex()
                    .w(relative(0.48))
                    .flex_none()
                    .child(ex)
                    .into_any_element()
            })
        } else {
            if let Some(ex) = example_block {
                left = left.child(ex);
            }
            Some(self.render_recipe_runs(&recipe, detail.as_ref(), cx))
        };

        // Back to the gallery, from Browse or the sidebar alike.
        let back = h_flex().w_full().pb(px(12.)).child(
            tipped!(
                h_flex()
                    .items_center()
                    .gap(px(4.))
                    .px(px(6.))
                    .py(px(3.))
                    .ml(px(-6.))
                    .rounded(px(6.))
                    .text_size(px(style::size::LABEL))
                    .text_color(secondary)
                    .cursor_pointer()
                    .hover(|s| s.bg(style::hover_fill(cx))),
                "recipe-back",
                "Back to every recipe",
                gpui_kit::Role::Button
            )
            .on_click(cx.listener(|this, _: &ClickEvent, _, cx| this.show_recipes(None, cx)))
            .child(icon("chevron.left", 11., secondary))
            .child("All recipes"),
        );
        v_flex()
            .w_full()
            .child(back)
            .child(banner)
            .child(title_bar)
            .child(
                h_flex()
                    .w_full()
                    .items_start()
                    .gap(px(28.))
                    .child(left)
                    .children(right),
            )
            .into_any_element()
    }

    /// Top action cluster right beside the recipe title: Customise, On/Off (or
    /// Add), and More (Open folder, Remove) when added.
    fn render_recipe_page_actions(
        &mut self,
        recipe: &Recipe,
        detail: Option<&RecipeDetail>,
        cx: &mut Context<Self>,
    ) -> AnyElement {
        let id = recipe.id.clone();
        let changing = self.recipes.busy.contains(&format!("change:{id}"));
        let change_id = id.clone();
        let customise = div().id("recipe-change").test_support().child(
            Button::new("recipe-change-button")
                .icon(icons::symbol("pencil"))
                .label("Customise")
                .small()
                .secondary()
                .loading(changing)
                .disabled(changing)
                .tooltip(if recipe.yours {
                    "Start a thread where an agent customises this recipe with you"
                } else {
                    "Start a thread where an agent makes a customised copy of this recipe for you"
                })
                .on_click(
                    cx.listener(move |this, _, _, cx| this.change_recipe(change_id.clone(), cx)),
                ),
        );

        if recipe.state == RecipeState::Add {
            let busy = self.recipes.busy.contains(&format!("add:{id}"));
            let add_id = id;
            return h_flex()
                .flex_none()
                .items_center()
                .gap(px(8.))
                .pt(px(4.))
                .child(customise)
                .child(
                    div().id("recipe-page-add").test_support().child(
                        Button::new("recipe-page-add-button")
                            .label("Add recipe")
                            .primary()
                            .small()
                            .loading(busy)
                            .disabled(busy)
                            .tooltip(if recipe.instant {
                                "Every thread's agent is told its habit from now on"
                            } else {
                                "An agent sets it up with you in a new thread"
                            })
                            .on_click(cx.listener(move |this, _, _, cx| {
                                this.add_recipe(add_id.clone(), cx)
                            })),
                    ),
                )
                .into_any_element();
        }

        let label = match recipe.state {
            RecipeState::On => "On",
            RecipeState::SettingUp => "Setting up",
            _ => "Paused",
        };
        let switch = self.recipe_switch(recipe, "page", cx);
        let switch_pill = h_flex()
            .flex_none()
            .items_center()
            .gap(px(8.))
            .px(px(10.))
            .py(px(4.))
            .rounded(px(7.))
            .bg(style::card_background(cx))
            .border_1()
            .border_color(style::card_border(cx))
            .text_size(px(style::size::LABEL))
            .text_color(style::label_text(cx))
            .child(label)
            .child(switch);

        let removing = self.recipes.busy.contains(&format!("remove:{id}"));
        let folder = detail
            .and_then(|d| d.folder.clone())
            .filter(|p| std::path::Path::new(p).exists());
        let app = cx.entity().downgrade();
        let remove_id = id;
        let more =
            div()
                .id("recipe-more")
                .test_support()
                .child(crate::popup_host::dropdown_button(
                    "recipe-more-menu",
                    Button::new("recipe-more-button")
                        .icon(icons::symbol("ellipsis"))
                        .small()
                        .secondary()
                        .loading(removing)
                        .disabled(removing)
                        .tooltip("More recipe actions"),
                    px(176.),
                    move |mut menu: PopupMenu, owner_handle, _, _| {
                        if let Some(path) = folder.clone() {
                            menu = menu.item(
                                PopupMenuItem::new("Open folder")
                                    .icon(icons::symbol("folder"))
                                    .on_click(move |_, _, cx| {
                                        crate::open_gate::reveal(
                                            &path,
                                            crate::open_gate::Origin::ThisMac,
                                            cx,
                                        );
                                    }),
                            );
                        }
                        let (app, remove_id) = (app.clone(), remove_id.clone());
                        menu.item(
                            PopupMenuItem::new("Remove recipe")
                                .icon(icons::symbol("trash"))
                                .on_click(move |_, _, cx| {
                                    // The click's window is the floating menu, which
                                    // closes now: the confirm goes on the owner window.
                                    let (app, id) = (app.clone(), remove_id.clone());
                                    cx.defer(move |cx| {
                                        let _ = owner_handle.update(cx, |_, owner_w, cx| {
                                            app.update(cx, |this, cx| {
                                                this.remove_recipe(id, owner_w, cx)
                                            })
                                            .ok();
                                        });
                                    });
                                }),
                        )
                    },
                ));

        h_flex()
            .flex_none()
            .items_center()
            .gap(px(8.))
            .pt(px(4.))
            .child(customise)
            .child(switch_pill)
            .child(more)
            .into_any_element()
    }

    fn recipe_markdown(&mut self, key: String, text: String, cx: &mut Context<Self>) -> AnyElement {
        let base = std::env::var("HOME").unwrap_or_default();
        crate::open_gate::reading_markdown_view(
            SharedString::from(key),
            text,
            crate::open_gate::Origin::ThisMac,
            &base,
        )
        .selectable(true)
        .style(crate::rows::reading_style(cx))
        .into_any_element()
    }

    /// Its made-up runs, one at a time, each as its thread would look: the
    /// thread's title, what the user said and the agent's reply (scrolling
    /// only if long), with its Needs you card docked cleanly at the bottom so
    /// it is never clipped. Dots under it flip between examples.
    fn render_recipe_examples(
        &mut self,
        recipe: &Recipe,
        detail: &RecipeDetail,
        cx: &mut Context<Self>,
    ) -> AnyElement {
        let id = recipe.id.clone();
        let count = detail.examples.len();
        let at = self
            .recipes
            .example_at
            .get(&id)
            .copied()
            .unwrap_or(0)
            .min(count.saturating_sub(1));
        let example = detail.examples[at].clone();
        let faint = style::faint_text(cx);
        let secondary = style::secondary_text(cx);
        let label = style::label_text(cx);
        let border = style::card_border(cx);
        let hairline = style::hairline(cx);
        // The thread's bar: its title, and what started it.
        let mut bar = v_flex()
            .px(px(16.))
            .py(px(10.))
            .gap(px(2.))
            .border_b_1()
            .border_color(hairline)
            .child(
                div()
                    .truncate()
                    .text_size(px(style::size::CARD_TITLE))
                    .font_semibold()
                    .text_color(label)
                    .child(example.title_or(recipe).to_owned()),
            );
        if !recipe.instant {
            bar = bar.child(
                div()
                    .text_size(px(style::size::DETAIL))
                    .text_color(faint)
                    .child("Started by its schedule"),
            );
        }
        let mut body = v_flex().px(px(16.)).py(px(14.)).gap(px(12.));
        if let Some(you) = example.you.clone() {
            body = body.child(
                h_flex().w_full().justify_end().child(
                    div()
                        .max_w(relative(crate::rows::metrics::BUBBLE_SHARE))
                        .px(px(crate::rows::metrics::BUBBLE_PAD_H))
                        .py(px(crate::rows::metrics::BUBBLE_PAD_V))
                        .rounded(px(crate::rows::metrics::BUBBLE_RADIUS))
                        .bg(style::bubble_background(cx))
                        .text_size(px(style::size::BODY))
                        .line_height(px(style::size::BODY_LINE))
                        .text_color(label)
                        .child(you),
                ),
            );
        }
        if !example.reply.is_empty() {
            body = body.child(
                crate::open_gate::reading_markdown_view(
                    SharedString::from(format!("recipe-example-{id}-{at}")),
                    example.reply.clone(),
                    crate::open_gate::Origin::ThisMac,
                    &std::env::var("HOME").unwrap_or_default(),
                )
                .selectable(true)
                .style(crate::rows::reading_style(cx)),
            );
        }
        let mut thread = v_flex()
            .w_full()
            .rounded(px(12.))
            .border_1()
            .border_color(border)
            .bg(style::code_background(cx))
            .overflow_hidden()
            .child(bar)
            .child(
                div()
                    .id(ElementId::Name(
                        format!("recipe-example-scroll-{id}").into(),
                    ))
                    .max_h(px(EXAMPLE_BODY_MAX))
                    .overflow_y_scroll()
                    .track_scroll(&self.recipes.example_scroll)
                    .child(body),
            );
        // Docked cleanly outside the scroll region, like a real Threadbear ask card.
        if let Some(card) = example.card {
            thread = thread.child(example_card(card, cx));
        }
        // Under it: the note, and the dots with a chevron each side.
        let mut nav = h_flex().items_center().gap(px(6.));
        if count > 1 {
            let chevron = |key: &'static str,
                           symbol: &'static str,
                           tip: &'static str,
                           by: isize,
                           enabled: bool,
                           cx: &mut Context<Self>|
             -> AnyElement {
                let id = id.clone();
                let color = if enabled { secondary } else { hairline };
                tipped!(
                    div()
                        .flex_none()
                        .p(px(3.))
                        .rounded(px(4.))
                        .when(enabled, |s| s.cursor_pointer()),
                    ElementId::Name(format!("recipe-example-{key}").into()),
                    tip,
                    gpui_kit::Role::Button
                )
                .on_click(
                    cx.listener(move |this, _: &ClickEvent, _, cx| this.flip_example(&id, by, cx)),
                )
                .child(icon(symbol, 11., color))
                .into_any_element()
            };
            nav = nav.child(chevron(
                "prev",
                "chevron.left",
                "The example before",
                -1,
                at > 0,
                cx,
            ));
            for n in 0..count {
                let id = id.clone();
                let filled = n == at;
                nav =
                    nav.child(
                        tipped!(
                            div().flex_none().p(px(3.)).cursor_pointer(),
                            ElementId::Name(format!("recipe-example-dot-{n}").into()),
                            rules::example_tip(n, count),
                            gpui_kit::Role::Button
                        )
                        .on_click(cx.listener(move |this, _: &ClickEvent, _, cx| {
                            this.show_example(&id, n, cx)
                        }))
                        .child(
                            div()
                                .size(px(7.))
                                .rounded_full()
                                .when(filled, |d| d.bg(label))
                                .when(!filled, |d| d.border_1().border_color(secondary)),
                        ),
                    );
            }
            nav = nav.child(chevron(
                "next",
                "chevron.right",
                "The next example",
                1,
                at + 1 < count,
                cx,
            ));
        }
        v_flex()
            .gap(px(8.))
            .child(thread)
            .child(
                h_flex()
                    .w_full()
                    .items_center()
                    .justify_between()
                    .child(
                        div()
                            .text_size(px(style::size::DETAIL))
                            .text_color(faint)
                            .child("An example, not yours"),
                    )
                    .child(nav),
            )
            .into_any_element()
    }

    fn show_example(&mut self, id: &str, n: usize, cx: &mut Context<Self>) {
        self.recipes.example_at.insert(id.to_owned(), n);
        self.recipes.example_scroll.set_offset(Point::default());
        cx.notify();
    }

    fn flip_example(&mut self, id: &str, by: isize, cx: &mut Context<Self>) {
        let count = self.recipes.details.get(id).map_or(0, |d| d.examples.len());
        let at = self.recipes.example_at.get(id).copied().unwrap_or(0);
        self.show_example(id, rules::step_example(at, by, count), cx);
    }

    /// Its habit, word for word, with whether agents are being told it and
    /// what it adds to every thread. When its file's wording isn't the one
    /// switched on, both show, with a button that takes the new one.
    fn render_recipe_habit(&mut self, recipe: &Recipe, cx: &mut Context<Self>) -> AnyElement {
        let Some(habit) = recipe.habit.clone() else {
            return div().into_any_element();
        };
        let id = recipe.id.clone();
        let faint = style::faint_text(cx);
        let secondary = style::secondary_text(cx);
        let border = style::card_border(cx);
        let code_bg = style::code_background(cx);
        let stale = recipe.habit_stale();
        let quote = |text: String| {
            div()
                .p(px(14.))
                .rounded(px(12.))
                .border_1()
                .border_color(border)
                .bg(code_bg)
                .text_size(px(style::size::LABEL))
                .line_height(px(19.))
                .child(text)
        };
        let mut col = v_flex()
            .id(ElementId::Name(format!("recipe-habit-{id}").into()))
            .test_support()
            .gap(px(8.));
        if let Some(old) = habit.given_text.clone().filter(|_| stale) {
            col = col
                .child(
                    div()
                        .text_size(px(style::size::DETAIL))
                        .text_color(faint)
                        .child("What agents are told now"),
                )
                .child(quote(old).text_color(secondary))
                .child(
                    div()
                        .text_size(px(style::size::DETAIL))
                        .text_color(faint)
                        .child("The new wording"),
                );
        }
        col = col.child(quote(habit.text));
        let line = recipe.habit_line().unwrap_or_default();
        if stale {
            let accent = style::control_accent(cx);
            let label = style::label_text(cx);
            let busy = self.recipes.busy.contains(&format!("on:{id}"));
            let take_id = id;
            let callout = h_flex()
                .w_full()
                .items_center()
                .gap(px(10.))
                .px(px(12.))
                .py(px(9.))
                .rounded(px(10.))
                .bg(accent.opacity(0.11))
                .border_1()
                .border_color(accent.opacity(0.35))
                .child(div().flex_none().child(icon("star.fill", 12., accent)))
                .child(
                    div()
                        .flex_1()
                        .min_w_0()
                        .text_size(px(style::size::DETAIL))
                        .line_height(px(16.))
                        .text_color(label)
                        .child(line),
                )
                .child(
                    div().id("recipe-habit-take").test_support().child(
                        Button::new("recipe-habit-take-button")
                            .label("Use the new wording")
                            .small()
                            .primary()
                            .loading(busy)
                            .disabled(busy)
                            .tooltip("Tell every thread's agent this wording from now on")
                            .on_click(cx.listener(move |this, _, _, cx| {
                                this.set_recipe_on(take_id.clone(), true, cx)
                            })),
                    ),
                );
            return col.child(callout).into_any_element();
        }
        let foot = h_flex().items_center().gap(px(10.)).child(
            div()
                .flex_1()
                .min_w_0()
                .text_size(px(style::size::DETAIL))
                .line_height(px(16.))
                .text_color(faint)
                .child(line),
        );
        col.child(foot).into_any_element()
    }

    /// Collapsible "What it set up" section: collapsed by default once a
    /// recipe is added, expanded by default before adding so newcomers see
    /// what turning it on creates.
    fn render_recipe_setup_section(
        &mut self,
        recipe: &Recipe,
        detail: Option<&RecipeDetail>,
        cx: &mut Context<Self>,
    ) -> AnyElement {
        let id = recipe.id.clone();
        let secondary = style::secondary_text(cx);
        let faint = style::faint_text(cx);
        let heading = if recipe.state.added() {
            "What it set up"
        } else {
            "What turning this on sets up"
        };
        let expanded = self
            .recipes
            .setup_expanded
            .get(&id)
            .copied()
            .unwrap_or(!recipe.state.added());
        let adds_for_summary = detail
            .map(|d| d.adds.clone())
            .filter(|a| !a.is_empty())
            .unwrap_or_else(|| rules::fallback_adds(recipe));
        let summary = rules::setup_summary(recipe, &adds_for_summary);
        let toggle_id = id.clone();
        let header = tipped!(
            h_flex()
                .w_full()
                .items_center()
                .gap(px(6.))
                .pt(px(10.))
                .pb(px(2.))
                .rounded(px(6.))
                .cursor_pointer()
                .hover(|s| s.bg(style::hover_fill(cx))),
            ElementId::Name(format!("recipe-setup-toggle-{id}").into()),
            if expanded {
                "Collapse setup details"
            } else {
                "Expand setup details"
            },
            gpui_kit::Role::Button
        )
        .on_click(cx.listener(move |this, _: &ClickEvent, _, cx| {
            this.recipes
                .setup_expanded
                .insert(toggle_id.clone(), !expanded);
            cx.notify();
        }))
        .child(icon(
            if expanded {
                "chevron.down"
            } else {
                "chevron.right"
            },
            11.,
            secondary,
        ))
        .child(
            div()
                .flex_none()
                .text_size(px(16.))
                .line_height(px(20.))
                .font_semibold()
                .child(heading),
        )
        .when(!expanded && !summary.is_empty(), |s| {
            s.child(
                div()
                    .flex_1()
                    .min_w_0()
                    .truncate()
                    .pl(px(4.))
                    .text_size(px(style::size::DETAIL))
                    .text_color(faint)
                    .child(summary),
            )
        });
        let mut section = v_flex().w_full().gap(px(10.)).child(header);
        if expanded {
            section = section.child(self.render_recipe_setup(recipe, detail, cx));
        }
        section.into_any_element()
    }

    /// What turning this recipe on creates, reads or inserts — upgraded with
    /// live schedules, experiment status and folder path once added.
    fn render_recipe_setup(
        &mut self,
        recipe: &Recipe,
        detail: Option<&RecipeDetail>,
        cx: &mut Context<Self>,
    ) -> AnyElement {
        let secondary = style::secondary_text(cx);
        let label = style::label_text(cx);
        let card_bg = style::card_background(cx);
        let border = style::card_border(cx);
        let hairline = style::hairline(cx);
        let green = crate::activity_panels::system_green(cx);

        let mut items: Vec<RecipeSetupItem> = vec![];
        let adds = detail
            .map(|d| d.adds.clone())
            .filter(|a| !a.is_empty())
            .unwrap_or_else(|| rules::fallback_adds(recipe));

        if recipe.state.added() {
            let mut has_live_schedule = false;
            for s in &recipe.schedules {
                has_live_schedule = true;
                let next = match (s.paused, s.next_run_ms) {
                    (true, _) => "paused".to_owned(),
                    (false, Some(at)) => {
                        format!("next {}", threadbear_core::schedules::full_time(at, &Local))
                    }
                    (false, None) => "no more runs".to_owned(),
                };
                let line = if s.when_text.is_empty() {
                    next
                } else {
                    format!("{} · {next}", s.when_text)
                };
                items.push(RecipeSetupItem {
                    kind: "schedule".to_owned(),
                    title: format!(
                        "Schedule: {}",
                        if s.title.is_empty() {
                            recipe.name.clone()
                        } else {
                            s.title.clone()
                        }
                    ),
                    detail: Some(line),
                });
            }
            if recipe.state == RecipeState::SettingUp
                && !has_live_schedule
                && !recipe.instant
                && !recipe.is_runner_feature()
            {
                items.push(RecipeSetupItem {
                    kind: "schedule".to_owned(),
                    title: "Setting up its schedule".to_owned(),
                    detail: Some(
                        "Finish in its setup thread and the schedule will appear here.".to_owned(),
                    ),
                });
            }
            let has_live_feature = if recipe.feature.is_some() {
                let status = match recipe.state {
                    RecipeState::SettingUp => "setting up in its thread",
                    _ if recipe.state.switch_on() => "on with this switch",
                    _ => "off with this switch",
                };
                items.push(RecipeSetupItem {
                    kind: "feature".to_owned(),
                    title: "Runner feature".to_owned(),
                    detail: Some(format!("Built into Threadbear, {status}")),
                });
                true
            } else if let Some(exp) = &recipe.experiment {
                let on = recipe.state.switch_on();
                items.push(RecipeSetupItem {
                    kind: "feature".to_owned(),
                    title: "Runner feature".to_owned(),
                    detail: Some(format!(
                        "The {exp} feature, {} with this switch",
                        if on { "on" } else { "off" }
                    )),
                });
                true
            } else {
                false
            };
            let has_live_folder = if let Some(folder) = detail.and_then(|d| d.folder.as_ref()) {
                let display = shorten_home(folder);
                items.push(RecipeSetupItem {
                    kind: "folder".to_owned(),
                    title: format!("Local folder: {display}"),
                    detail: adds
                        .iter()
                        .find(|a| a.kind == "folder")
                        .and_then(|a| a.detail.clone()),
                });
                true
            } else {
                false
            };
            for item in adds {
                if (item.kind == "schedule"
                    && (has_live_schedule || recipe.state == RecipeState::SettingUp))
                    || (item.kind == "feature" && has_live_feature)
                    || (item.kind == "folder" && has_live_folder)
                {
                    continue;
                }
                items.push(item);
            }
        } else {
            items = adds;
        }

        let mut card = v_flex()
            .w_full()
            .rounded(px(12.))
            .border_1()
            .border_color(border)
            .bg(card_bg)
            .overflow_hidden();

        for (idx, item) in items.into_iter().enumerate() {
            let is_safety = item.kind == "safety";
            let symbol = setup_item_symbol(&item.kind);
            let mut row = h_flex()
                .w_full()
                .items_start()
                .gap(px(10.))
                .px(px(14.))
                .py(px(10.))
                .when(idx > 0, |s| s.border_t_1().border_color(hairline));
            if is_safety {
                row = row
                    .bg(green.opacity(0.08))
                    .child(
                        div()
                            .flex_none()
                            .pt(px(2.))
                            .child(icon("checkmark", 13., green)),
                    )
                    .child(
                        v_flex()
                            .flex_1()
                            .min_w_0()
                            .gap(px(2.))
                            .child(
                                div()
                                    .text_size(px(style::size::LABEL))
                                    .font_semibold()
                                    .text_color(green)
                                    .child(item.title),
                            )
                            .when_some(item.detail, |s, d| {
                                s.child(
                                    div()
                                        .text_size(px(style::size::DETAIL))
                                        .line_height(px(17.))
                                        .text_color(secondary)
                                        .child(d),
                                )
                            }),
                    );
            } else {
                row = row
                    .child(
                        div()
                            .flex_none()
                            .size(px(24.))
                            .rounded(px(6.))
                            .bg(style::primary_opacity(cx, 0.06))
                            .flex()
                            .items_center()
                            .justify_center()
                            .child(icon(symbol, 12., secondary)),
                    )
                    .child(
                        v_flex()
                            .flex_1()
                            .min_w_0()
                            .gap(px(2.))
                            .child(
                                div()
                                    .text_size(px(style::size::LABEL))
                                    .font_semibold()
                                    .text_color(label)
                                    .child(item.title),
                            )
                            .when_some(item.detail, |s, d| {
                                s.child(
                                    div()
                                        .text_size(px(style::size::DETAIL))
                                        .line_height(px(17.))
                                        .text_color(secondary)
                                        .child(d),
                                )
                            }),
                    );
            }
            card = card.child(row);
        }

        card.into_any_element()
    }

    /// The right of the page: the last 30 days, its numbers and its log.
    fn render_recipe_runs(
        &mut self,
        recipe: &Recipe,
        detail: Option<&RecipeDetail>,
        cx: &mut Context<Self>,
    ) -> AnyElement {
        let secondary = style::secondary_text(cx);
        let faint = style::faint_text(cx);
        let card_bg = style::card_background(cx);
        let green = crate::activity_panels::system_green(cx);
        let orange = crate::activity_panels::system_orange(cx);
        let quiet = style::hairline(cx);
        let runs = detail.map(|d| d.runs.clone()).unwrap_or_default();
        let days = rules::strip(&runs, Local::now());
        // Two rows of fifteen, oldest first, each square sharing the width.
        let mut strip = v_flex().w_full().gap(px(4.));
        for half in days.chunks(rules::DAYS / 2) {
            let mut row = h_flex().w_full().gap(px(4.));
            for day in half {
                let color = match day {
                    Day::NeededYou => orange,
                    Day::Ran => green,
                    Day::Quiet => quiet,
                };
                row = row.child(div().flex_1().h(px(18.)).rounded(px(4.)).bg(color));
            }
            strip = strip.child(row);
        }
        let key = |color: Hsla, label: &'static str| {
            h_flex()
                .gap(px(5.))
                .items_center()
                .child(div().size(px(9.)).rounded(px(2.)).bg(color))
                .child(label)
        };
        let legend = h_flex()
            .gap(px(12.))
            .text_size(px(style::size::DETAIL))
            .text_color(faint)
            .child(key(green, "ran"))
            .child(key(orange, "needed you"))
            .child(key(quiet, "no run"));
        let numbers = match detail {
            Some(d) => d.numbers(),
            None => [
                (recipe.stats.runs, "runs"),
                (recipe.stats.needed_you, "needed you"),
                (recipe.stats.seen, "you opened"),
            ],
        };
        let mut tiles = h_flex().w_full().gap(px(8.));
        for (n, label) in numbers {
            tiles = tiles.child(
                v_flex()
                    .flex_1()
                    .p(px(10.))
                    .rounded(px(10.))
                    .bg(card_bg)
                    .child(
                        div()
                            .text_size(px(20.))
                            .font_semibold()
                            .child(n.to_string()),
                    )
                    .child(
                        div()
                            .text_size(px(style::size::DETAIL))
                            .text_color(faint)
                            .child(label),
                    ),
            );
        }
        let mut log = v_flex();
        if runs.is_empty() {
            log = log.child(
                div()
                    .py(px(6.))
                    .text_size(px(style::size::LABEL))
                    .text_color(secondary)
                    .child(if recipe.state.added() {
                        "No runs in the last 30 days."
                    } else {
                        "It hasn't run here yet."
                    }),
            );
        }
        let hairline = style::hairline(cx);
        let link = style::link_text(cx);
        for run in runs.iter().take(12) {
            let thread = run.thread_id.clone();
            let line = match &run.headline {
                Some(h) => format!("{} · {h}", rules::log_time(run.at_ms)),
                None => format!("{} · {}", rules::log_time(run.at_ms), run.title),
            };
            let dot = if run.needs_you { orange } else { green };
            log = log.child(
                h_flex()
                    .py(px(7.))
                    .gap(px(8.))
                    .items_center()
                    .border_b_1()
                    .border_color(hairline)
                    .child(div().flex_none().size(px(8.)).rounded_full().bg(dot))
                    .child(
                        div()
                            .flex_1()
                            .min_w_0()
                            .truncate()
                            .text_size(px(style::size::LABEL))
                            .child(line),
                    )
                    .child(
                        tipped!(
                            div()
                                .flex_none()
                                .text_size(px(style::size::LABEL))
                                .text_color(link)
                                .cursor_pointer(),
                            ElementId::Name(format!("recipe-log-{}", run.thread_id).into()),
                            "Open this run's thread",
                            gpui_kit::Role::Link
                        )
                        .on_click(cx.listener(move |this, _: &ClickEvent, window, cx| {
                            this.open(thread.clone(), window, cx)
                        }))
                        .child("Open"),
                    ),
            );
        }
        v_flex()
            .w(relative(0.42))
            .flex_none()
            .gap(px(10.))
            .child(section_title("Runs, last 30 days"))
            .child(strip)
            .child(legend)
            .child(tiles)
            .child(section_title("Log"))
            .child(log)
            .into_any_element()
    }

    /// The view in the dump: the sidebar's rows, the gallery's cards or the
    /// page that's open.
    #[cfg(feature = "automation")]
    pub(crate) fn recipes_dump(&self) -> Value {
        let row = |r: &Recipe| json!({ "id": r.id, "name": r.name, "state": r.state.name(), "status": r.status_line(Local::now()), "tag": r.tag(), "stat": r.stat_line(), "habit": r.habit_line(), "needsAttention": r.needs_attention() });
        let list = self.recipes.list.clone().unwrap_or_default();
        json!({
            "loaded": self.recipes.list.is_some(),
            "onCount": rules::on_count(&list),
            "attentionCount": rules::attention_count(&list),
            "sidebar": rules::added(&list).into_iter().map(row).collect::<Vec<_>>(),
            "cards": list.iter().map(row).collect::<Vec<_>>(),
            "open": self.recipes.open,
            "busy": self.recipes.busy.iter().collect::<Vec<_>>(),
            "page": self.recipes.open.as_ref().and_then(|id| self.recipes.details.get(id)).map(|d| json!({
                "id": d.recipe.id,
                "numbers": d.numbers().iter().map(|(n, l)| json!({ "value": n, "label": l })).collect::<Vec<_>>(),
                "runs": d.runs.len(),
                "example": !d.examples.is_empty(),
                "examples": d.examples.len(),
                "exampleAt": self.recipes.example_at.get(&d.recipe.id).copied().unwrap_or(0),
            })),
        })
    }
}

/// The sidebar's buttons over the list (`SidebarButtonRow`): a plus or a
/// grid where a row's title starts.
#[expect(
    clippy::too_many_arguments,
    reason = "baselined when the lint was turned on (20 Nov 2026); take it off when this is next split up"
)]
fn sidebar_button(
    id: &'static str,
    symbol: &'static str,
    label: &'static str,
    tip: &'static str,
    busy: bool,
    lit: bool,
    p: &Palette,
    on_click: impl Fn(&ClickEvent, &mut Window, &mut App) + 'static,
) -> impl IntoElement {
    let (hover, selected, secondary, fg) = (p.hover, p.selected, p.secondary, p.fg);
    let mark: AnyElement = if busy {
        Spinner::new()
            .color(secondary)
            .with_size(px(12.))
            .into_any_element()
    } else {
        icon(symbol, style::size::SIDEBAR_BUTTON, secondary).into_any_element()
    };
    tipped!(
        h_flex()
            .gap(px(8.))
            .pl(px(LEADING - 2.))
            .pr(px(TRAILING))
            .py(px(7.))
            .rounded(px(6.))
            .when(lit, move |s| s.bg(selected))
            .when(!lit, move |s| s.hover(move |s| s.bg(hover))),
        id,
        tip
    )
    .when(!busy, |s| s.on_click(on_click))
    .child(div().w(px(16.)).flex().justify_center().child(mark))
    .child(
        div()
            .text_size(px(style::size::SIDEBAR_BUTTON))
            .line_height(px(17.))
            .text_color(fg)
            .child(label),
    )
}

fn section_title(text: &'static str) -> impl IntoElement {
    div()
        .pt(px(10.))
        .text_size(px(16.))
        .line_height(px(20.))
        .font_semibold()
        .child(text)
}

/// The header: its picture when it has one on this Mac, else its colour
/// fading darker.
fn header_fill(recipe: &Recipe, radius: f32) -> AnyElement {
    let (a, b) = recipe.header_colors();
    let gradient = linear_gradient(
        135.,
        linear_color_stop(Hsla::from(rgb(a)), 0.),
        linear_color_stop(Hsla::from(rgb(b)), 1.),
    );
    let fill = div()
        .absolute()
        .top_0()
        .left_0()
        .size_full()
        .rounded_t(px(radius))
        .bg(gradient);
    match recipe
        .header
        .as_ref()
        .filter(|p| std::path::Path::new(p).is_file())
    {
        Some(path) => fill
            .overflow_hidden()
            .child(
                img(crate::fit_picture::icon_source(path, None))
                    .size_full()
                    .object_fit(ObjectFit::Cover),
            )
            .into_any_element(),
        None => fill.into_any_element(),
    }
}

/// The icon on a rounded tile, on the header's bottom edge.
fn icon_tile(recipe: &Recipe, size: f32, cx: &App) -> Div {
    let fill = if cx.theme().is_dark() {
        hsla(240. / 360., 0.04, 0.12, 1.)
    } else {
        hsla(0., 0., 0.98, 1.)
    };
    div()
        .size(px(size))
        .rounded(px(size * 0.25))
        .bg(fill)
        .shadow_md()
        .flex()
        .items_center()
        .justify_center()
        .text_size(px(size * 0.52))
        .child(recipe.icon.clone())
}

/// A sidebar group heading ("Active" / "Paused") with its count.
fn sidebar_section_header(title: &'static str, count: usize, p: &Palette) -> impl IntoElement {
    h_flex()
        .items_center()
        .justify_between()
        .pl(px(LEADING))
        .pr(px(TRAILING))
        .pt(px(12.))
        .pb(px(4.))
        .text_size(px(style::size::DETAIL))
        .font_semibold()
        .text_color(p.secondary)
        .child(title)
        .child(div().font_normal().child(count.to_string()))
}

fn setup_item_symbol(kind: &str) -> &'static str {
    match kind {
        "schedule" => "clock",
        "folder" => "folder",
        "reads" => "powerplug",
        "habit" => "sparkle",
        "feature" => "gearshape",
        "safety" => "checkmark",
        _ => "doc.text",
    }
}

fn shorten_home(path: &str) -> String {
    if let Ok(home) = std::env::var("HOME") {
        if !home.is_empty() {
            if let Some(rest) = path.strip_prefix(&home) {
                if rest.is_empty() || rest.starts_with('/') {
                    return format!("~{rest}");
                }
            }
        }
    }
    path.to_owned()
}

/// An example's end card, docked cleanly at the bottom of the mock thread like
/// a real Threadbear Needs you card so it is never clipped by a scrollbox.
fn example_card(card: rules::ExampleCard, cx: &App) -> Div {
    let label = style::label_text(cx);
    let secondary = style::secondary_text(cx);
    let faint = style::faint_text(cx);
    let hairline = style::hairline(cx);
    let orange = crate::activity_panels::system_orange(cx);
    let accent = style::control_accent(cx);
    let mut rows = v_flex()
        .mt(px(8.))
        .rounded(px(6.))
        .overflow_hidden()
        .bg(style::answer_rows_fill(cx))
        .border_1()
        .border_color(style::primary_opacity(cx, 0.06));
    for (n, option) in card.options.iter().enumerate() {
        rows = rows.child(
            h_flex()
                .w_full()
                .items_center()
                .gap(px(8.))
                .px(px(10.))
                .py(px(7.))
                .when(n > 0, |s| {
                    s.border_t_1()
                        .border_color(style::primary_opacity(cx, 0.06))
                })
                .child(
                    div()
                        .flex_none()
                        .size(px(13.))
                        .rounded_full()
                        .border_1()
                        .border_color(secondary),
                )
                .child(
                    div()
                        .text_size(px(style::size::BODY))
                        .text_color(label)
                        .child(option.clone()),
                ),
        );
    }
    let mut inner = v_flex()
        .w_full()
        .p(px(12.))
        .rounded(px(10.))
        .bg(style::code_background(cx))
        .border_1()
        .border_color(accent.opacity(0.45))
        .child(
            h_flex()
                .w_full()
                .items_center()
                .justify_between()
                .pb(px(5.))
                .child(
                    h_flex()
                        .items_center()
                        .gap(px(6.))
                        .child(div().size(px(7.)).rounded_full().bg(orange))
                        .child(
                            div()
                                .text_size(px(style::size::DETAIL))
                                .font_semibold()
                                .text_color(orange)
                                .child("Needs you"),
                        ),
                )
                .child(
                    div()
                        .text_size(px(style::size::DETAIL))
                        .text_color(faint)
                        .child("Example card"),
                ),
        )
        .child(
            div()
                .text_size(px(style::size::BODY))
                .line_height(px(style::size::BODY_LINE))
                .font_semibold()
                .text_color(label)
                .child(card.headline),
        );
    if !card.options.is_empty() {
        inner = inner.child(rows);
    }
    div()
        .w_full()
        .p(px(12.))
        .border_t_1()
        .border_color(hairline)
        .bg(style::card_background(cx))
        .child(inner)
}
