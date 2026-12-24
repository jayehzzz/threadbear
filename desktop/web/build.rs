// The AppKit shim CEF needs on a Mac (native/appkit_hooks.m). Objective-C is
// the plain way to give GPUI's NSApplication CefAppProtocol and to place
// native views, so it's compiled here rather than written as objc2 calls.
#![allow(
    clippy::print_stdout,
    reason = "a build script: Cargo reads directives from stdout"
)]
fn main() {
    println!("cargo:rerun-if-changed=native/appkit_hooks.m");
    println!("cargo:rerun-if-changed=native/early_zone.c");
    if std::env::var("CARGO_CFG_TARGET_OS").as_deref() == Ok("macos") {
        cc::Build::new()
            .file("native/appkit_hooks.m")
            .flag("-fobjc-arc")
            .compile("threadbear_web_appkit");
        // Callbacks with a zone they don't use, as malloc's own types have them.
        cc::Build::new()
            .file("native/early_zone.c")
            .flag("-Wno-unused-parameter")
            .compile("threadbear_web_early_zone");
        println!("cargo:rustc-link-lib=framework=AppKit");
        println!("cargo:rustc-link-lib=framework=Foundation");
    }
}
