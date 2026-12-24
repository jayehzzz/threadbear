// Holds the first malloc zone for Chromium, before the app has other threads.
//
// Loading Chromium makes its allocator the process's default malloc zone. In a
// process that did nothing first, it takes the system's zone out of the list,
// puts its own in its place and adds the system's back. A free on another
// thread between those steps finds no zone that owns its memory, and Chromium
// stops the process ("no zone found"). The app loads Chromium once a page
// needs it, with AppKit's event thread running, and died there
// (THREADBEAR-4E). Chrome's main avoids it by first putting in a zone that
// only passes calls on to the system's, which Chromium knows by its name and
// swaps for its own, with the system's in the list throughout.
//
// This is that, adapted from Chromium 158's
// base/allocator/early_zone_registration_apple.cc:
//
//   Copyright 2021 The Chromium Authors
//
//   Redistribution and use in source and binary forms, with or without
//   modification, are permitted provided that the following conditions are
//   met:
//
//      * Redistributions of source code must retain the above copyright
//   notice, this list of conditions and the following disclaimer.
//      * Redistributions in binary form must reproduce the above
//   copyright notice, this list of conditions and the following disclaimer
//   in the documentation and/or other materials provided with the
//   distribution.
//      * Neither the name of Google LLC nor the names of its
//   contributors may be used to endorse or promote products derived from
//   this software without specific prior written permission.
//
//   THIS SOFTWARE IS PROVIDED BY THE COPYRIGHT HOLDERS AND CONTRIBUTORS
//   "AS IS" AND ANY EXPRESS OR IMPLIED WARRANTIES, INCLUDING, BUT NOT
//   LIMITED TO, THE IMPLIED WARRANTIES OF MERCHANTABILITY AND FITNESS FOR
//   A PARTICULAR PURPOSE ARE DISCLAIMED. IN NO EVENT SHALL THE COPYRIGHT
//   OWNER OR CONTRIBUTORS BE LIABLE FOR ANY DIRECT, INDIRECT, INCIDENTAL,
//   SPECIAL, EXEMPLARY, OR CONSEQUENTIAL DAMAGES (INCLUDING, BUT NOT
//   LIMITED TO, PROCUREMENT OF SUBSTITUTE GOODS OR SERVICES; LOSS OF USE,
//   DATA, OR PROFITS; OR BUSINESS INTERRUPTION) HOWEVER CAUSED AND ON ANY
//   THEORY OF LIABILITY, WHETHER IN CONTRACT, STRICT LIABILITY, OR TORT
//   (INCLUDING NEGLIGENCE OR OTHERWISE) ARISING IN ANY WAY OUT OF THE USE
//   OF THIS SOFTWARE, EVEN IF ADVISED OF THE POSSIBILITY OF SUCH DAMAGE.
#include <mach/mach.h>
#include <malloc/malloc.h>
#include <stddef.h>
#include <string.h>

// Chromium looks for this name (kDelegatingZoneName in
// early_zone_registration_utils_apple.h). Without a match it goes back to the
// swap above, so check it after a CEF bump.
static const char kName[] = "DelegatingDefaultZoneForPartitionAlloc";
// Chromium's kZoneVersion: which of the calls below libmalloc may look for.
enum { kVersion = 13 };

// The system's zone, which everything is passed on to. Its functions need its
// own pointer: there's more behind it than a malloc_zone_t.
static malloc_zone_t *g_system;
static malloc_zone_t g_zone;
static malloc_introspection_t g_introspect;

static void *zone_malloc(malloc_zone_t *z, size_t size) {
  return g_system->malloc(g_system, size);
}
static void *zone_calloc(malloc_zone_t *z, size_t n, size_t size) {
  return g_system->calloc(g_system, n, size);
}
static void *zone_valloc(malloc_zone_t *z, size_t size) {
  return g_system->valloc(g_system, size);
}
static void *zone_realloc(malloc_zone_t *z, void *p, size_t size) {
  return g_system->realloc(g_system, p, size);
}
static void *zone_memalign(malloc_zone_t *z, size_t align, size_t size) {
  return g_system->memalign(g_system, align, size);
}
static unsigned zone_batch_malloc(malloc_zone_t *z, size_t size, void **out,
                                  unsigned n) {
  return g_system->batch_malloc(g_system, size, out, n);
}

// It owns nothing: the system's zone, further down the list, says what's its.
static size_t zone_size(malloc_zone_t *z, const void *p) { return 0; }

// So these should never be called, but CoreFoundation frees straight to the
// default zone in places.
static void zone_free(malloc_zone_t *z, void *p) {
  g_system->free(g_system, p);
}
static void zone_free_definite_size(malloc_zone_t *z, void *p, size_t size) {
  g_system->free_definite_size(g_system, p, size);
}
static void zone_batch_free(malloc_zone_t *z, void **p, unsigned n) {
  g_system->batch_free(g_system, p, n);
}
static void zone_try_free_default(malloc_zone_t *z, void *p) {
  g_system->try_free_default(g_system, p);
}

// Asked of every zone in turn. The system's is still in the list and answers
// for itself, so counting or locking here would do it twice.
static size_t zone_pressure_relief(malloc_zone_t *z, size_t goal) { return 0; }
static kern_return_t zone_enumerator(task_t task, void *context, unsigned mask,
                                     vm_address_t zone, memory_reader_t reader,
                                     vm_range_recorder_t recorder) {
  return KERN_SUCCESS;
}
static size_t zone_good_size(malloc_zone_t *z, size_t size) {
  return g_system->introspect->good_size(g_system, size);
}
static boolean_t zone_check(malloc_zone_t *z) { return 1; }
static void zone_print(malloc_zone_t *z, boolean_t verbose) {}
static void zone_log(malloc_zone_t *z, void *p) {}
static void zone_lock(malloc_zone_t *z) {}
// Malloc adds up every zone's answer from a struct it hasn't cleared.
static void zone_statistics(malloc_zone_t *z, malloc_statistics_t *stats) {
  memset(stats, 0, sizeof(*stats));
}
static boolean_t zone_no(malloc_zone_t *z) { return 0; }
static void zone_discharge(malloc_zone_t *z, void *p) {}

// The zone list, or NULL. The first is the default (malloc_default_zone()
// gives the one the process began with).
static malloc_zone_t **zones(unsigned *count) {
  vm_address_t *all = NULL;
  *count = 0;
  if (malloc_get_all_zones(mach_task_self(), NULL, &all, count) !=
          KERN_SUCCESS ||
      *count == 0) {
    return NULL;
  }
  return (malloc_zone_t **)all;
}

// Call it once, before the process has a second thread: it makes the same swap
// itself.
void tb_reserve_malloc_zone(void) {
  // Makes the system's zones, if nothing has yet.
  malloc_zone_t *purgeable = malloc_default_purgeable_zone();
  unsigned count;
  malloc_zone_t **all = zones(&count);
  if (all == NULL) {
    return;
  }
  for (unsigned i = 0; i < count; i++) {
    const char *name = all[i]->zone_name;
    if (name == NULL) {
      continue;
    }
    if (strcmp(name, kName) == 0 || strcmp(name, "PartitionAlloc") == 0) {
      return;
    }
    // Malloc's nano zone is on (Intel, and perhaps older systems), and this
    // is the zone behind it. After a fork, malloc takes the first zone for the
    // nano one without looking, so with ours there every child crashed, the
    // terminal's shells included. Chrome turns nano off in its Info.plist.
    // Left alone here, as if this weren't called.
    if (strcmp(name, "MallocHelperZone") == 0) {
      return;
    }
  }
  g_system = all[0];

  g_introspect.enumerator = zone_enumerator;
  g_introspect.good_size = zone_good_size;
  g_introspect.check = zone_check;
  g_introspect.print = zone_print;
  g_introspect.log = zone_log;
  g_introspect.force_lock = zone_lock;
  g_introspect.force_unlock = zone_lock;
  g_introspect.reinit_lock = zone_lock;
  g_introspect.statistics = zone_statistics;
  g_introspect.zone_locked = zone_no;
  g_introspect.enable_discharge_checking = zone_no;
  g_introspect.disable_discharge_checking = zone_lock;
  g_introspect.discharge = zone_discharge;

  g_zone.malloc = zone_malloc;
  g_zone.calloc = zone_calloc;
  g_zone.valloc = zone_valloc;
  g_zone.realloc = zone_realloc;
  g_zone.memalign = zone_memalign;
  g_zone.batch_malloc = zone_batch_malloc;
  g_zone.size = zone_size;
  g_zone.free = zone_free;
  g_zone.free_definite_size = zone_free_definite_size;
  g_zone.batch_free = zone_batch_free;
  if (g_system->version >= 13 && g_system->try_free_default != NULL) {
    g_zone.try_free_default = zone_try_free_default;
  }
  g_zone.pressure_relief = zone_pressure_relief;
  g_zone.version = kVersion;
  g_zone.introspect = &g_introspect;
  g_zone.zone_name = kName;

  // Registering adds at the end; unregistering moves the last into the gap.
  // So ours takes the system's place at the front, and the system's goes back
  // on the end.
  malloc_zone_register(&g_zone);
  malloc_zone_unregister(g_system);
  malloc_zone_register(g_system);
  // The purgeable zone stays after the system's, as it was.
  if (purgeable != NULL && purgeable != g_system) {
    malloc_zone_unregister(purgeable);
    malloc_zone_register(purgeable);
  }
}
