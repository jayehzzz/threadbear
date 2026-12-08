// Colour maths and presets behind Settings > Appearance's custom accent,
// custom window backgrounds, and WCAG text-on-accent contrast. Plain data,
// so every rule tests without a window.

/// Contrast below which an accent is hard to see as a tick or an outline.
pub const VISIBLE_CONTRAST: f64 = 3.0;
/// White text on an accent needs at least this contrast (or 4.5 with Increase
/// Contrast on); otherwise near-black text is used.
pub const WHITE_TEXT_CONTRAST: f64 = 3.0;
pub const WHITE_TEXT_CONTRAST_INCREASED: f64 = 4.5;
/// Minimum contrast between body text (white in Dark, black in Light) and a
/// custom window background so users cannot lock themselves into unreadable UI.
pub const BACKGROUND_TEXT_CONTRAST: f64 = 4.5;
/// Near-black text drawn on light accents such as Honey and Fur.
pub const DARK_TEXT: u32 = 0x1a1a1a;

/// One curated preset dot in the Background row (after System, before Custom).
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct BackgroundPreset {
    pub name: &'static str,
    pub title: &'static str,
    pub rgb: u32,
}

pub const DARK_BACKGROUNDS: [BackgroundPreset; 4] = [
    BackgroundPreset {
        name: "pure-black",
        title: "Pure black",
        rgb: 0x000000,
    },
    BackgroundPreset {
        name: "midnight",
        title: "Midnight",
        rgb: 0x0b1020,
    },
    BackgroundPreset {
        name: "warm-dark",
        title: "Warm dark",
        rgb: 0x181412,
    },
    BackgroundPreset {
        name: "forest",
        title: "Forest",
        rgb: 0x0a1410,
    },
];

pub const LIGHT_BACKGROUNDS: [BackgroundPreset; 4] = [
    BackgroundPreset {
        name: "pure-white",
        title: "Pure white",
        rgb: 0xffffff,
    },
    BackgroundPreset {
        name: "paper",
        title: "Paper",
        rgb: 0xfaf6ee,
    },
    BackgroundPreset {
        name: "mist",
        title: "Mist",
        rgb: 0xf0f5fa,
    },
    BackgroundPreset {
        name: "blush",
        title: "Blush",
        rgb: 0xfdf3f7,
    },
];

pub fn background_presets(dark: bool) -> &'static [BackgroundPreset] {
    if dark {
        &DARK_BACKGROUNDS
    } else {
        &LIGHT_BACKGROUNDS
    }
}

/// Which ink reads best on an accent fill.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum OnAccent {
    White,
    Dark,
}

impl OnAccent {
    pub fn rgb(self) -> u32 {
        match self {
            OnAccent::White => 0xffffff,
            OnAccent::Dark => DARK_TEXT,
        }
    }
}

/// Parses `#rrggbb` or `rrggbb` (any case, trimmed) into `0xrrggbb`.
pub fn parse_hex(text: &str) -> Option<u32> {
    let text = text.trim();
    let digits = text.strip_prefix('#').unwrap_or(text);
    if digits.len() != 6 || !digits.bytes().all(|b| b.is_ascii_hexdigit()) {
        return None;
    }
    u32::from_str_radix(digits, 16).ok()
}

/// Formats `0xrrggbb` as `"#rrggbb"` in lowercase.
pub fn format_hex(rgb: u32) -> String {
    format!("#{:06x}", rgb & 0x00ff_ffff)
}

/// WCAG 2 relative luminance of an sRGB colour (`0.0` black to `1.0` white).
pub fn relative_luminance(rgb: u32) -> f64 {
    let channel = |shift: u32| {
        let c = f64::from((rgb >> shift) & 0xff) / 255.;
        if c <= 0.039_28 {
            c / 12.92
        } else {
            ((c + 0.055) / 1.055).powf(2.4)
        }
    };
    0.2126 * channel(16) + 0.7152 * channel(8) + 0.0722 * channel(0)
}

/// WCAG 2 contrast ratio between two colours (`1.0` to `21.0`).
pub fn contrast_ratio(a: u32, b: u32) -> f64 {
    let (la, lb) = (relative_luminance(a), relative_luminance(b));
    let (hi, lo) = if la >= lb { (la, lb) } else { (lb, la) };
    (hi + 0.05) / (lo + 0.05)
}

/// Picks white when its contrast against `accent` reaches 3:1 (4.5:1 with
/// Increase Contrast enabled), otherwise near-black.
pub fn text_on_accent(accent: u32, increase_contrast: bool) -> OnAccent {
    let needed = if increase_contrast {
        WHITE_TEXT_CONTRAST_INCREASED
    } else {
        WHITE_TEXT_CONTRAST
    };
    if contrast_ratio(0xffffff, accent) >= needed {
        OnAccent::White
    } else {
        OnAccent::Dark
    }
}

/// True when `accent` is under 3:1 against the active window `background`.
pub fn hard_to_see(accent: u32, background: u32) -> bool {
    contrast_ratio(accent, background) < VISIBLE_CONTRAST
}

/// True when body text (white in dark mode, black in light mode) meets at
/// least 4.5:1 contrast against `background`.
pub fn background_readable(background: u32, dark: bool) -> bool {
    let text = if dark { 0xffffff } else { 0x000000 };
    contrast_ratio(text, background) >= BACKGROUND_TEXT_CONTRAST
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn hex_parses_six_digits_with_or_without_hash() {
        assert_eq!(parse_hex("#E8006A"), Some(0xe8006a));
        assert_eq!(parse_hex("e8006a"), Some(0xe8006a));
        assert_eq!(parse_hex("  #000000 "), Some(0));
        for bad in [
            "",
            "#",
            "#fff",
            "#e8006",
            "#e8006aa",
            "#e8006a80",
            "e8006g",
            "##e8006a",
            "+e8006a",
            "#e8 006a",
            "0xe8006a",
            "#é8006a",
        ] {
            assert_eq!(parse_hex(bad), None, "{bad:?}");
        }
    }

    #[test]
    fn hex_formats_lowercase_with_hash() {
        assert_eq!(format_hex(0xe8006a), "#e8006a");
        assert_eq!(format_hex(0x0000ff), "#0000ff");
        assert_eq!(parse_hex(&format_hex(0x123456)), Some(0x123456));
    }

    #[test]
    fn contrast_matches_wcag_reference_values() {
        assert!((contrast_ratio(0x000000, 0xffffff) - 21.).abs() < 1e-9);
        assert!((contrast_ratio(0x777777, 0x777777) - 1.).abs() < 1e-9);
        assert!((contrast_ratio(0xffffff, 0xe8006a) - 4.53).abs() < 0.02);
        assert!((contrast_ratio(0x000000, 0xe8006a) - 4.64).abs() < 0.02);
    }

    #[test]
    fn text_on_accent_fixes_honey_and_fur_and_honours_increase_contrast() {
        for dark_ink in [0xe0a33a, 0xd69454] {
            assert_eq!(text_on_accent(dark_ink, false), OnAccent::Dark);
        }
        for white_ink in [0x3e8ed0, 0x8a5cc2, 0xe8006a] {
            assert_eq!(text_on_accent(white_ink, false), OnAccent::White);
        }
        assert_eq!(text_on_accent(0x3e8ed0, true), OnAccent::Dark);
        assert_eq!(text_on_accent(0xe8006a, true), OnAccent::White);
        for accent in [0x000000, 0xffffff, 0x777777, 0xe0a33a, 0x1a1aff, 0x00ff00] {
            assert!(contrast_ratio(text_on_accent(accent, false).rgb(), accent) >= 3.0);
        }
    }

    #[test]
    fn background_presets_are_all_readable_and_bad_ones_are_rejected() {
        for p in DARK_BACKGROUNDS {
            assert!(background_readable(p.rgb, true), "{}", p.name);
        }
        for p in LIGHT_BACKGROUNDS {
            assert!(background_readable(p.rgb, false), "{}", p.name);
        }
        assert!(!background_readable(0xffffff, true));
        assert!(!background_readable(0xaaaaaa, true));
        assert!(!background_readable(0x000000, false));
        assert!(!background_readable(0x202020, false));
    }

    #[test]
    fn hard_to_see_flags_low_contrast_accents() {
        assert!(hard_to_see(0x222222, 0x000000));
        assert!(!hard_to_see(0xe8006a, 0x000000));
        assert!(hard_to_see(0xffeeaa, 0xffffff));
    }
}
