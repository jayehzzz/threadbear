// Loading Chromium swaps malloc's default zone while the app's other threads
// run. Memory from before the load must belong to a zone at every step of the
// swap, or a free on another thread stops the app (THREADBEAR-4E).
//
// The steps are Chromium 158's InitializeDefaultMallocZoneWithPartitionAlloc
// (allocator_shim_override_apple_default_zone.h), with an empty zone standing
// in for its own.
//
// It has its own `main`: the zone has to be kept before the process has a
// second thread, and the test harness starts one per test.
#![cfg_attr(target_os = "macos", no_main)]

/// 0 when every check passed. A failed one stops the process.
#[cfg(target_os = "macos")]
#[no_mangle]
pub extern "C" fn main() -> std::ffi::c_int {
    match check() {
        Ok(()) => 0,
        Err(error) => {
            use std::io::Write as _;
            let _ = writeln!(std::io::stderr(), "early_zone: {error}");
            1
        }
    }
}

#[cfg(target_os = "macos")]
fn check() -> Result<(), std::io::Error> {
    use std::ffi::{c_char, c_uint, c_void, CStr};

    extern "C" {
        fn malloc_create_zone(start: usize, flags: c_uint) -> *mut c_void;
        fn malloc_zone_unregister(zone: *mut c_void);
        fn malloc_zone_register(zone: *mut c_void);
        fn malloc_zone_from_ptr(ptr: *const c_void) -> *mut c_void;
        fn malloc_get_zone_name(zone: *mut c_void) -> *const c_char;
        fn malloc_get_all_zones(
            task: c_uint,
            reader: *const c_void,
            zones: *mut *mut *mut c_void,
            count: *mut c_uint,
        ) -> i32;
        fn malloc_zone_statistics(zone: *mut c_void, stats: *mut Stats);
    }
    /// malloc_statistics_t.
    #[repr(C)]
    #[derive(Debug, PartialEq)]
    struct Stats {
        blocks: c_uint,
        in_use: usize,
        most_in_use: usize,
        allocated: usize,
    }
    fn default_zone() -> *mut c_void {
        let (mut zones, mut count) = (std::ptr::null_mut(), 0);
        // SAFETY: task 0 with no reader means this process, both out pointers
        // are live, and the list is read only when it has a first entry.
        unsafe {
            assert_eq!(
                malloc_get_all_zones(0, std::ptr::null(), &mut zones, &mut count),
                0
            );
            assert!(count > 0, "no malloc zones");
            *zones
        }
    }
    fn name(zone: *mut c_void) -> String {
        // SAFETY: `zone` is a registered zone, whose name is null or a C
        // string that lives as long as it does.
        unsafe {
            let name = malloc_get_zone_name(zone);
            if name.is_null() {
                return String::new();
            }
            CStr::from_ptr(name).to_string_lossy().into_owned()
        }
    }

    // SAFETY: the process has only this thread.
    unsafe {
        threadbear_web::reserve_malloc_zone();
        // Nothing more the second time.
        threadbear_web::reserve_malloc_zone();
    }

    // First as this Mac has malloc: a forked child has to live, as the
    // terminal's shells are (with malloc's nano zone on, each one crashed).
    // Then the swap in a process with nano off, where the zone is put in on
    // every Mac.
    if std::env::var_os("MallocNanoZone").is_none_or(|v| v != "0") {
        use std::os::unix::process::CommandExt as _;
        let mut child = std::process::Command::new("/usr/bin/true");
        // SAFETY: the closure does nothing. It's there because Rust only
        // forks, rather than calling posix_spawn, when there is one.
        unsafe { child.pre_exec(|| Ok(())) };
        let forked = child.status()?;
        assert!(forked.success(), "a forked child: {forked}");
        let own = std::env::current_exe()?;
        let swap = std::process::Command::new(own)
            .env("MallocNanoZone", "0")
            .status()?;
        assert!(swap.success(), "with nano off: {swap}");
        return Ok(());
    }

    // Every size malloc treats differently, from before the load.
    let before: Vec<Vec<u8>> = [16, 700, 40_000, 9_000_000]
        .iter()
        .map(|size| vec![7u8; *size])
        .collect();
    let owned = |step: &str| {
        for block in &before {
            // SAFETY: it only asks the zones whose the address is.
            let zone = unsafe { malloc_zone_from_ptr(block.as_ptr().cast()) };
            assert!(
                !zone.is_null(),
                "{step}: nobody owns a block of {}",
                block.len()
            );
        }
    };
    owned("before Chromium loads");

    let first = default_zone();
    let kept = name(first) == "DelegatingDefaultZoneForPartitionAlloc";
    // SAFETY: a new zone, registered last as Chromium's is, then the first
    // one taken out, so the new one takes its place. Nothing else runs, and
    // `first` came from the zone list.
    let chromium = unsafe {
        let chromium = malloc_create_zone(0, 0);
        malloc_zone_unregister(first);
        chromium
    };
    owned("while Chromium swaps the zones");
    if !kept {
        // SAFETY: `first` was registered until just now.
        unsafe { malloc_zone_register(first) };
    }
    owned("once Chromium has loaded");
    assert!(
        kept,
        "Chromium didn't find the zone it looks for, so it takes the system's out for a moment"
    );
    // It has to say it holds nothing: malloc adds up every zone's answer from
    // a struct it hasn't cleared.
    let mut stats = Stats {
        blocks: 7,
        in_use: 7,
        most_in_use: 7,
        allocated: 7,
    };
    // SAFETY: `first` is the kept zone, which is never freed.
    unsafe { malloc_zone_statistics(first, &mut stats) };
    let nothing = Stats {
        blocks: 0,
        in_use: 0,
        most_in_use: 0,
        allocated: 0,
    };
    assert_eq!(stats, nothing, "the kept zone's statistics");
    assert_eq!(default_zone(), chromium, "Chromium's zone is the default");

    // Freed, grown and made by the zones it leaves.
    let mut grown = before;
    for block in &mut grown {
        block.extend_from_slice(&[9; 5_000]);
        assert_eq!((block[0], block[block.len() - 1]), (7, 9));
    }
    drop(grown);
    Ok(())
}
