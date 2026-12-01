// What CEF's C++ wrapper would otherwise supply on a Mac
// (libcef_dll/wrapper/libcef_dll_dylib.cc and cef_library_loader_mac.mm):
// loading the framework at run time, and the lookup each forwarder in
// loader.rs does the first time it's called. See gen-loader.mjs for why the
// wrapper isn't built.
use std::ffi::{c_char, c_int, c_void, CStr, CString};
use std::sync::atomic::{AtomicPtr, Ordering};

/// The framework, once `cef_load_library` has opened it. Never closed:
/// Chromium can't be started twice in one process, and the forwarders keep
/// the addresses they found.
static LIBRARY: AtomicPtr<c_void> = AtomicPtr::new(std::ptr::null_mut());
/// Why the last load failed (dlerror's words), for web-runtime.log.
static LOAD_ERROR: std::sync::Mutex<Option<String>> = std::sync::Mutex::new(None);

pub(crate) fn last_load_error() -> Option<String> {
    LOAD_ERROR.lock().ok().and_then(|e| e.clone())
}

/// A function's address in the framework, looked up once.
pub(crate) struct Slot {
    name: &'static CStr,
    found: AtomicPtr<c_void>,
}

impl Slot {
    pub(crate) const fn new(name: &'static CStr) -> Self {
        Slot {
            name,
            found: AtomicPtr::new(std::ptr::null_mut()),
        }
    }

    pub(crate) fn get(&self) -> *mut c_void {
        let found = self.found.load(Ordering::Acquire);
        if !found.is_null() {
            return found;
        }
        let library = LIBRARY.load(Ordering::Acquire);
        if library.is_null() {
            missing(self.name, "before the web runtime was loaded");
        }
        // SAFETY: `library` is the non-null handle dlopen gave
        // cef_load_library, never closed, and `name` is a 'static CStr.
        let found = unsafe { libc::dlsym(library, self.name.as_ptr()) };
        if found.is_null() {
            missing(
                self.name,
                "and isn't in the web runtime, so it isn't the build this app was made for",
            );
        }
        self.found.store(found, Ordering::Release);
        found
    }
}

/// A call that can't be made. Carrying on would mean calling nothing, so the
/// process stops with the reason in its log, as the wrapper's own loader does.
fn missing(name: &CStr, why: &str) -> ! {
    use std::io::Write as _;
    let _ = writeln!(
        std::io::stderr(),
        "threadbear-web: {} was called {why}",
        name.to_string_lossy()
    );
    std::process::abort()
}

pub(crate) fn is_loaded() -> bool {
    !LIBRARY.load(Ordering::Acquire).is_null()
}

/// Opens the framework's library at `path`, as the wrapper's does:
/// RTLD_FIRST, so lookups search the framework alone and not everything it
/// links. Loading it twice is fine; the first stays.
#[no_mangle]
pub unsafe extern "C" fn cef_load_library(path: *const c_char) -> c_int {
    if is_loaded() {
        return 1;
    }
    if path.is_null() {
        return 0;
    }
    // SAFETY: `path` isn't null, and the caller passes a NUL-terminated
    // C string that lives through this call.
    let handle =
        unsafe { libc::dlopen(path, libc::RTLD_LAZY | libc::RTLD_LOCAL | libc::RTLD_FIRST) };
    if handle.is_null() {
        // SAFETY: dlerror takes no arguments and returns null or this
        // thread's last dl error message.
        let why = unsafe { libc::dlerror() };
        let why = if why.is_null() {
            "unknown".into()
        } else {
            // SAFETY: a non-null dlerror result is a NUL-terminated string
            // that stays valid until the next dl call on this thread, and
            // it's used before any.
            unsafe { CStr::from_ptr(why) }.to_string_lossy()
        };
        use std::io::Write as _;
        let _ = writeln!(
            std::io::stderr(),
            "threadbear-web: couldn't load {}: {why}",
            // SAFETY: `path` isn't null, and the caller passes a
            // NUL-terminated C string that lives through this call.
            unsafe { CStr::from_ptr(path) }.to_string_lossy()
        );
        if let Ok(mut e) = LOAD_ERROR.lock() {
            *e = Some(why.into_owned());
        }
        return 0;
    }
    LIBRARY.store(handle, Ordering::Release);
    1
}

/// Kept loaded (see LIBRARY); said to have worked, as the `cef` crate's
/// loader complains otherwise.
#[no_mangle]
pub unsafe extern "C" fn cef_unload_library() -> c_int {
    1
}

/// The C side of CefScopedLibraryLoader: the framework from where a bundled
/// app or helper keeps it. Threadbear's don't (theirs is in the data folder,
/// loaded by path), but the C API has it, so it works the way it says.
#[no_mangle]
pub unsafe extern "C" fn cef_scoped_library_loader_create(helper: c_int) -> *mut c_void {
    let Ok(exe) = std::env::current_exe() else {
        return std::ptr::null_mut();
    };
    let Some(dir) = exe.parent() else {
        return std::ptr::null_mut();
    };
    let relative = if helper != 0 {
        "../../../Chromium Embedded Framework.framework/Chromium Embedded Framework"
    } else {
        "../Frameworks/Chromium Embedded Framework.framework/Chromium Embedded Framework"
    };
    let Ok(path) = CString::new(dir.join(relative).to_string_lossy().into_owned()) else {
        return std::ptr::null_mut();
    };
    // SAFETY: `path` is a NUL-terminated CString that outlives the call.
    if unsafe { cef_load_library(path.as_ptr()) } == 1 {
        LIBRARY.load(Ordering::Acquire)
    } else {
        std::ptr::null_mut()
    }
}

#[no_mangle]
pub unsafe extern "C" fn cef_scoped_library_loader_free(_loader: *mut c_void) {}
