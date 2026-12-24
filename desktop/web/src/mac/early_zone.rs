// Chromium's place in the malloc zones, kept from launch
// (native/early_zone.c says why).
extern "C" {
    fn tb_reserve_malloc_zone();
}

/// Costs a few calls to malloc's zone list; until Chromium loads, the
/// system's allocator still does all the work. A second call does nothing.
///
/// # Safety
///
/// Call it first in `main`, while the process has only that thread: it takes
/// the system's zone out of malloc's list for a moment.
pub unsafe fn reserve_malloc_zone() {
    // SAFETY: the caller has the only thread. It takes no arguments, and only
    // hands malloc a zone with static storage whose calls go on to the
    // system's zone.
    unsafe { tb_reserve_malloc_zone() }
}
