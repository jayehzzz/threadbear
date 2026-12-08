// -*- mode: Bluespec; -*-
/**
 * Threadbear: shared memory / Memory Vault sync across runners, as
 * implemented on 4 Dec 2026 (commit 78cbf0b3e). Notes, citations and
 * findings: spec/notes/memory-sync.md.
 *
 * Three protocols, one module each, so each stays small enough for TLC.
 * Every action names the code it models; every guard is one the code checks.
 *
 * 1. ownerPut: the main Mac (owner key) putting its files up.
 *    putUp() scans, diffs against memory-sync.json `files`, sends batches,
 *    records each batch after its answer (runner/src/memory-sync.ts:447-481);
 *    Convex putMemory / putMemoryFiles writes each change with the next seq
 *    (convex/sync.ts:3342-3350, convex/memorySync.ts:87-105).
 *    Bounds: 2 paths, texts {0 = no file / gone, 1, 2}, one file a batch (as
 *    with more than MEMORY_BATCH files), server seq <= MAXSEQ, at most one
 *    abandoned request still in the network.
 *      OwnerEdit          a file changes on the main Mac (Mike, an agent)
 *      OwnerScan          putUp scan + `changes`        memory-sync.ts:448-470
 *      OwnerSend          batches() -> backend.put       memory-sync.ts:471-472, 298-314; sync.ts:5846
 *      ServerCommits      putMemory txn                  convex/sync.ts:3346-3348; convex/memorySync.ts:87-105
 *      OwnerAnswered      live(), manifest, save         memory-sync.ts:473-478
 *      OwnerGivesUp       timeout/lost answer/stop/crash: tick's catch   memory-sync.ts:433-437; sync.ts:1013-1026 (15 s)
 *      LateCommit/Dropped an abandoned request commits later, or never arrives
 *    FIX = true is the write-ahead "unknown" mark the code now has ('sent',
 *    memory-sync.ts putUp). GEN = true adds a put generation the server
 *    checks (for late commits); that one is NOT in the code.
 *
 * 2. followerPull: another runner's cursor (memorySince paging into
 *    memory-cache/ and memory-sync.json).
 *    Bounds: 2 paths, texts {0,1,2}, PAGE = 1 (MEMORY_PAGE = 60) so paging
 *    happens, seq <= MAXSEQ.
 *      OwnerPuts/OwnerPutsBoth  putMemoryFiles, one or two files a txn  convex/memorySync.ts:87-105
 *      PullStarts         tick -> pullDown               memory-sync.ts:408-421, 516-517
 *      PageArrives        memorySince (one snapshot) + rows into cache/manifest
 *                         convex/memorySync.ts:111-121; memory-sync.ts:518-534
 *      PageSaved          save(); ask again while `more` memory-sync.ts:535-536
 *      CacheChecked       reconcile's cache check, cursor reset, save; tick's one re-pull
 *                         memory-sync.ts:604-624, 769-772, 426-431
 *      FollowerCrashes    process killed / stopped (live() throws at next await)  memory-sync.ts:403-405
 *      CacheSpoiled       a cache file removed or damaged (the case :620-623 exists for)
 *
 * 3. reconcile: another runner making one login's file match the main Mac's
 *    copy (the local-edit protection), plus the trust boundary.
 *    Bounds: 1 path, 1 destination file; texts 0 = missing/gone, 1,2 = the
 *    main Mac's versions, 3,4 = edits made on this runner; MAXV main changes;
 *    offer cap CAP = 1 (MAX_OFFERS_PER_RUNNER = 200).
 *      MainPuts           owner-key putMemory (runner keys refused)  convex/sync.ts:3346; runnerAccess.ts:240; lib.ts:45
 *      OwnerTakesOffers   takeOffers + takeMemoryOffers  memory-sync.ts:485-506; convex/sync.ts:3396-3422
 *      AgentEdits         anything on this runner writes or deletes the file
 *      Pull               pullDown for this path (cursor) + save   memory-sync.ts:516-537
 *      Plan               reconcile loops 1-3, one look() each     memory-sync.ts:595-722
 *      ServerTakesOffer / ServerRefusesFull   offerMemory   convex/sync.ts:3371-3393
 *      OfferAnswered      offered[file] + save           memory-sync.ts:733-740
 *      OfferLost          catch: file stays unsent       memory-sync.ts:741-746
 *      LateOfferCommits   an abandoned offer request lands later
 *      WriteCheck         unsent?, look(), still?        memory-sync.ts:750-754
 *      WriteCommit        apply / atomicWriteFileSync, wrote[]  memory-sync.ts:755-758
 *      DeleteStep         deletes loop                   memory-sync.ts:760-768
 *      Save               final save                     memory-sync.ts:771
 *      Crash              process killed: memory-sync.json as last saved
 *      Tamper (TAMPER)    a local agent rewrites memory-sync.json + memory-cache/
 *                         with an old (path, hash, fileSig) it saw and a huge `after`
 *
 * Instances to pass as --main are at the end of the file.
 */

// ---------------------------------------------------------------------------
module ownerPut {
  // The code's fix: mark a path "unknown" ('sent') in the saved manifest
  // before its put goes.
  const FIX: bool
  // Proposed, not the code: each put carries a generation the server keeps per
  // path, refusing an older one. Only matters with LATE.
  const GEN: bool
  // A request the runner gave up on may still reach Convex and commit later.
  const LATE: bool

  pure val PATHS: Set[int] = Set(1, 2)
  pure val TEXTS: Set[int] = Set(0, 1, 2)
  pure val NONE: int = -1
  pure val UNKNOWN: int = 3
  pure val MAXSEQ: int = 4
  pure val MAXGEN: int = 6

  type Req = { on: bool, p: int, t: int, gen: int, committed: bool }
  pure val NOREQ: Req = { on: false, p: 0, t: 0, gen: 0, committed: false }
  pure val NOQ: int -> int = PATHS.mapBy(p => NONE)

  // ---- the main Mac
  var oLocal: int -> int   // its files now (scanLocal, globalText, vault scan: memory-sync.ts:448-457)
  var oMan: int -> int     // memory-sync.json `files` (0 = not there); saved right after each change (:474-478)
  var oQ: int -> int       // this pass's `changes` still to send, in memory only (NONE, 0 = gone, or text)
  var oPhase: str          // "idle" | "sending"
  var oWait: Req           // the put this pass awaits
  var oGen: int            // GEN only: generation of the last put sent, saved before sending
  // ---- the network
  var late: Req            // a put the runner gave up on that may still commit
  // ---- Convex memoryFiles
  var srvText: int -> int  // 0 = no row, or a gone row
  var srvSeq: int -> int   // 0 = no row
  var srvGen: int -> int   // GEN only
  // ---- ghost
  var gBatches: int        // puts committed in this pass, capped at 2

  pure def topSeq(seq: int -> int): int = PATHS.fold(0, (a, p) => if (seq.get(p) > a) seq.get(p) else a)
  pure def minOf(s: Set[int]): int = s.fold(100, (a, x) => if (x < a) x else a)

  // putMemoryFiles for one file: does the row change? (convex/memorySync.ts:92-102)
  pure def putChanges(text: int -> int, seq: int -> int, p: int, t: int): bool =
    if (t == 0) seq.get(p) > 0 and text.get(p) != 0   // :94 no row, or already gone: skipped
    else not(seq.get(p) > 0 and text.get(p) == t)     // :97 same hash and not gone: skipped

  // putUp's `changes` (memory-sync.ts:458-470): a file whose hash differs from
  // the manifest's, and a manifest path no longer there (gone).
  pure def changesOf(local: int -> int, man: int -> int): int -> int =
    PATHS.mapBy(p =>
      if (local.get(p) != 0 and man.get(p) != local.get(p)) local.get(p)
      else if (local.get(p) == 0 and man.get(p) != 0) 0
      else NONE)

  // The next batch: present files first (scan order), then gone ones (:459-470, batches() :298-314).
  pure def nextOf(q: int -> int): int = {
    val present = PATHS.filter(p => q.get(p) > 0)
    val gone = PATHS.filter(p => q.get(p) == 0)
    if (present.size() > 0) minOf(present) else if (gone.size() > 0) minOf(gone) else 0
  }

  // putMemory: runnerAuth 'owner' (the caller here is always the owner key),
  // then putMemoryFiles in one serializable transaction: the next seq after
  // the highest row's (convex/memorySync.ts:88-89, 95, 98-100). With GEN, a
  // put older than the path's last generation is skipped.
  action commit(r: Req): bool = {
    val stale = GEN and r.gen < srvGen.get(r.p)
    val changes = not(stale) and putChanges(srvText, srvSeq, r.p, r.t)
    all {
      not(changes) or topSeq(srvSeq) < MAXSEQ,
      srvText' = if (changes) srvText.set(r.p, r.t) else srvText,
      srvSeq' = if (changes) srvSeq.set(r.p, topSeq(srvSeq) + 1) else srvSeq,
      srvGen' = if (GEN and not(stale)) srvGen.set(r.p, r.gen) else srvGen,
    }
  }

  action init = {
    nondet l1 = TEXTS.oneOf()
    nondet l2 = TEXTS.oneOf()
    all {
      oLocal' = Map(1 -> l1, 2 -> l2),
      oMan' = PATHS.mapBy(p => 0),
      oQ' = NOQ,
      oPhase' = "idle",
      oWait' = NOREQ,
      oGen' = 0,
      late' = NOREQ,
      srvText' = PATHS.mapBy(p => 0),
      srvSeq' = PATHS.mapBy(p => 0),
      srvGen' = PATHS.mapBy(p => 0),
      gBatches' = 0,
    }
  }

  // Mike or an agent edits, creates or deletes a file on the main Mac, at any time.
  action OwnerEdit = {
    nondet p = PATHS.oneOf()
    nondet t = TEXTS.oneOf()
    all {
      oLocal.get(p) != t,
      oLocal' = oLocal.set(p, t),
      oMan' = oMan, oQ' = oQ, oPhase' = oPhase, oWait' = oWait, oGen' = oGen, late' = late,
      srvText' = srvText, srvSeq' = srvSeq, srvGen' = srvGen, gBatches' = gBatches,
    }
  }

  // tick -> putUp: one scan, then `changes` (memory-sync.ts:409-414, 448-470).
  action OwnerScan = {
    val q = changesOf(oLocal, oMan)
    all {
      oPhase == "idle",
      nextOf(q) != 0,
      oQ' = q, oPhase' = "sending", gBatches' = 0,
      oLocal' = oLocal, oMan' = oMan, oWait' = oWait, oGen' = oGen, late' = late,
      srvText' = srvText, srvSeq' = srvSeq, srvGen' = srvGen,
    }
  }

  // `await this.backend!.put(batch)`. FIX: the path is first saved as UNKNOWN
  // ('sent', saved before the await, as putUp does now). GEN: the put also
  // carries the next generation.
  action OwnerSend = {
    val p = nextOf(oQ)
    all {
      oPhase == "sending", not(oWait.on), p != 0,
      not(GEN) or oGen < MAXGEN,
      oWait' = { on: true, p: p, t: oQ.get(p), gen: if (GEN) oGen + 1 else 0, committed: false },
      oQ' = oQ.set(p, NONE),
      oMan' = if (FIX) oMan.set(p, UNKNOWN) else oMan,
      oGen' = if (GEN) oGen + 1 else oGen,
      oLocal' = oLocal, oPhase' = oPhase, late' = late,
      srvText' = srvText, srvSeq' = srvSeq, srvGen' = srvGen, gBatches' = gBatches,
    }
  }

  // Convex runs the awaited putMemory.
  action ServerCommits = all {
    oWait.on, not(oWait.committed),
    commit(oWait),
    oWait' = oWait.with("committed", true),
    gBatches' = if (gBatches < 2) gBatches + 1 else 2,
    oLocal' = oLocal, oMan' = oMan, oQ' = oQ, oPhase' = oPhase, oGen' = oGen, late' = late,
  }

  // The answer arrives: live(), manifest.files updated (gone: deleted), save (:473-478).
  action OwnerAnswered = all {
    oWait.on, oWait.committed,
    oMan' = oMan.set(oWait.p, oWait.t),
    oWait' = NOREQ,
    oPhase' = if (nextOf(oQ) == 0) "idle" else "sending",
    oLocal' = oLocal, oQ' = oQ, oGen' = oGen, late' = late,
    srvText' = srvText, srvSeq' = srvSeq, srvGen' = srvGen, gBatches' = gBatches,
  }

  // The pass ends without the answer: the POST timed out (15 s, sync.ts:1020)
  // or its reply was lost after commit ("A write may already have committed",
  // sync.ts:1023), the runner was stopped for a handover (live() throws,
  // memory-sync.ts:403-405, main.ts:2714) or killed. tick's catch
  // (:433-437); the manifest keeps what was saved. A request not yet run may
  // still reach Convex later (LATE).
  action OwnerGivesUp = {
    nondet stillComing = Set(true, false).oneOf()
    all {
      oPhase == "sending",
      late' = if (LATE and oWait.on and not(oWait.committed) and stillComing and not(late.on)) oWait.with("committed", false) else late,
      oWait' = NOREQ, oQ' = NOQ, oPhase' = "idle",
      oLocal' = oLocal, oMan' = oMan, oGen' = oGen,
      srvText' = srvText, srvSeq' = srvSeq, srvGen' = srvGen, gBatches' = gBatches,
    }
  }

  action LateCommit = all {
    late.on,
    commit(late),
    late' = NOREQ,
    oLocal' = oLocal, oMan' = oMan, oQ' = oQ, oPhase' = oPhase, oWait' = oWait, oGen' = oGen, gBatches' = gBatches,
  }

  action LateDropped = all {
    late.on,
    late' = NOREQ,
    oLocal' = oLocal, oMan' = oMan, oQ' = oQ, oPhase' = oPhase, oWait' = oWait, oGen' = oGen,
    srvText' = srvText, srvSeq' = srvSeq, srvGen' = srvGen, gBatches' = gBatches,
  }

  action step = any {
    OwnerEdit, OwnerScan, OwnerSend, ServerCommits, OwnerAnswered, OwnerGivesUp, LateCommit, LateDropped,
  }

  // ---- invariants
  // The owner's pass finds nothing to send only when Convex holds its files:
  // otherwise other runners keep a version the main Mac no longer has, until
  // that file changes again.
  val ownerSeesNothingToSend = oPhase == "idle" and not(oWait.on) and PATHS.forall(p => oMan.get(p) == oLocal.get(p))
  val inv_OwnerInSync = ownerSeesNothingToSend implies PATHS.forall(p => srvText.get(p) == oLocal.get(p))
  // Each change has its own seq (what memoryAfter's cursor relies on).
  val inv_SeqUnique = srvSeq.get(1) == 0 or srvSeq.get(1) != srvSeq.get(2)

  // ---- witnesses (each should be violated by a short run)
  val witness_TwoBatchesOnePass = gBatches < 2
  val witness_ServerAheadOfManifest = not(oPhase == "idle" and not(oWait.on) and not(late.on) and PATHS.exists(p => oMan.get(p) != UNKNOWN and srvText.get(p) != oMan.get(p)))
  val witness_LateRequest = not(late.on)
}

// ---------------------------------------------------------------------------
module followerPull {
  // A cache file can be removed or damaged (by hand, a disk fault, an old
  // manifest without fileSigs): reconcile's check re-pulls from 0.
  const CACHE_FAULTS: bool

  pure val PATHS: Set[int] = Set(1, 2)
  pure val TEXTS: Set[int] = Set(0, 1, 2)
  pure val MAXSEQ: int = 4
  pure val PAGE: int = 1

  // ---- Convex memoryFiles (written by the owner only)
  var srvText: int -> int  // 0 = no row, or gone
  var srvSeq: int -> int   // 0 = no row
  // ---- the follower: memory-sync.json in memory (M) and on disk (D), memory-cache/
  var fAfterM: int
  var fAfterD: int
  var fFilesM: int -> int
  var fFilesD: int -> int
  var fCache: int -> int   // memory-cache/<path> (0 = missing)
  var fPhase: str          // "idle" | "query" | "applied" | "check"
  var fMore: bool          // the page said `more` and had rows
  var fSecond: bool        // this tick already re-pulled once
  // ---- ghosts
  var gPages: int          // pages in this pass, capped at 2
  var gApplied: int -> int // highest seq this follower has applied, per path
  var gRegressed: bool     // a row older than one already applied was applied
  var gCrashMid: bool      // crashed with the cache ahead of the saved manifest

  pure def topSeq(seq: int -> int): int = PATHS.fold(0, (a, p) => if (seq.get(p) > a) seq.get(p) else a)
  pure def putChanges(text: int -> int, seq: int -> int, p: int, t: int): bool =
    if (t == 0) seq.get(p) > 0 and text.get(p) != 0
    else not(seq.get(p) > 0 and text.get(p) == t)

  action keepFollower = all {
    fAfterM' = fAfterM, fAfterD' = fAfterD, fFilesM' = fFilesM, fFilesD' = fFilesD, fCache' = fCache,
    fPhase' = fPhase, fMore' = fMore, fSecond' = fSecond,
    gPages' = gPages, gApplied' = gApplied, gRegressed' = gRegressed, gCrashMid' = gCrashMid,
  }

  action init = all {
    srvText' = PATHS.mapBy(p => 0),
    srvSeq' = PATHS.mapBy(p => 0),
    fAfterM' = 0, fAfterD' = 0,
    fFilesM' = PATHS.mapBy(p => 0), fFilesD' = PATHS.mapBy(p => 0),
    fCache' = PATHS.mapBy(p => 0),
    fPhase' = "idle", fMore' = false, fSecond' = false,
    gPages' = 0, gApplied' = PATHS.mapBy(p => 0), gRegressed' = false, gCrashMid' = false,
  }

  // The owner's putMemory with one file (convex/memorySync.ts:87-105).
  action OwnerPuts = {
    nondet p = PATHS.oneOf()
    nondet t = TEXTS.oneOf()
    all {
      putChanges(srvText, srvSeq, p, t), topSeq(srvSeq) < MAXSEQ,
      srvText' = srvText.set(p, t),
      srvSeq' = srvSeq.set(p, topSeq(srvSeq) + 1),
      keepFollower,
    }
  }

  // One putMemory with both files: consecutive seqs in one transaction (:91-103).
  action OwnerPutsBoth = {
    nondet t1 = TEXTS.oneOf()
    nondet t2 = TEXTS.oneOf()
    val top = topSeq(srvSeq)
    all {
      putChanges(srvText, srvSeq, 1, t1), putChanges(srvText, srvSeq, 2, t2), top + 2 <= MAXSEQ,
      srvText' = Map(1 -> t1, 2 -> t2),
      srvSeq' = Map(1 -> top + 1, 2 -> top + 2),
      keepFollower,
    }
  }

  // tick (not the owner) -> pullDown (memory-sync.ts:408-421, 516-517).
  action PullStarts = all {
    fPhase == "idle",
    fPhase' = "query", fSecond' = false, gPages' = 0,
    fAfterM' = fAfterM, fAfterD' = fAfterD, fFilesM' = fFilesM, fFilesD' = fFilesD, fCache' = fCache,
    fMore' = fMore, gApplied' = gApplied, gRegressed' = gRegressed, gCrashMid' = gCrashMid,
    srvText' = srvText, srvSeq' = srvSeq,
  }

  // memorySince(after): one consistent snapshot, rows with seq > after,
  // ascending, PAGE of them, `more` if there were more (convex/memorySync.ts:
  // 111-121). Then each row: skip if seq <= after, gone -> rm cache file and
  // drop from files, else write cache file and files[p]; after = row.seq
  // (memory-sync.ts:518-534). The cache is on disk at once; the manifest only
  // in memory until PageSaved.
  action PageArrives = {
    val cands = PATHS.filter(p => srvSeq.get(p) > fAfterM)
    val p = if (cands.size() == 0) 0
            else if (cands.size() == 1) cands.fold(0, (a, x) => x)
            else if (srvSeq.get(1) < srvSeq.get(2)) 1 else 2
    val more = cands.size() > PAGE
    all {
      fPhase == "query",
      fCache' = if (p != 0) fCache.set(p, srvText.get(p)) else fCache,
      fFilesM' = if (p != 0) fFilesM.set(p, srvText.get(p)) else fFilesM,
      fAfterM' = if (p != 0) srvSeq.get(p) else fAfterM,
      gRegressed' = (gRegressed or (p != 0 and srvSeq.get(p) < gApplied.get(p))),
      gApplied' = if (p != 0) gApplied.set(p, srvSeq.get(p)) else gApplied,
      fMore' = (more and p != 0),
      fPhase' = "applied",
      gPages' = if (gPages < 2) gPages + 1 else 2,
      fAfterD' = fAfterD, fFilesD' = fFilesD, fSecond' = fSecond, gCrashMid' = gCrashMid,
      srvText' = srvText, srvSeq' = srvSeq,
    }
  }

  // save() after the page; another page only while `more` and rows (:535-536).
  action PageSaved = all {
    fPhase == "applied",
    fAfterD' = fAfterM, fFilesD' = fFilesM,
    fPhase' = if (fMore) "query" else "check",
    fAfterM' = fAfterM, fFilesM' = fFilesM, fCache' = fCache, fMore' = fMore, fSecond' = fSecond,
    gPages' = gPages, gApplied' = gApplied, gRegressed' = gRegressed, gCrashMid' = gCrashMid,
    srvText' = srvText, srvSeq' = srvSeq,
  }

  // reconcile(): a files[] entry whose cache file doesn't hash to it is
  // dropped (cache file removed, entry deleted, repullPaths), after = 0, save
  // (memory-sync.ts:604-624, 769-772). tick then pulls and reconciles once
  // more (:426-431), not a third time.
  action CacheChecked = {
    val bad = PATHS.filter(p => fFilesM.get(p) != 0 and fCache.get(p) != fFilesM.get(p))
    val files2 = PATHS.mapBy(p => if (bad.contains(p)) 0 else fFilesM.get(p))
    val cache2 = PATHS.mapBy(p => if (bad.contains(p)) 0 else fCache.get(p))
    val after2 = if (bad.size() > 0) 0 else fAfterM
    all {
      fPhase == "check",
      fFilesM' = files2, fFilesD' = files2, fCache' = cache2, fAfterM' = after2, fAfterD' = after2,
      fPhase' = if (bad.size() > 0 and not(fSecond)) "query" else "idle",
      fSecond' = (fSecond or bad.size() > 0),
      fMore' = false,
      gPages' = gPages, gApplied' = gApplied, gRegressed' = gRegressed, gCrashMid' = gCrashMid,
      srvText' = srvText, srvSeq' = srvSeq,
    }
  }

  // Killed or stopped mid-pass (a query failing does the same: tick's catch).
  // The next process starts from memory-sync.json as saved (constructor
  // :351-367); memory-cache/ stays as written.
  action FollowerCrashes = all {
    fPhase != "idle",
    fAfterM' = fAfterD, fFilesM' = fFilesD, fPhase' = "idle", fMore' = false, fSecond' = false,
    gCrashMid' = (gCrashMid or (fPhase == "applied" and PATHS.exists(p => fCache.get(p) != fFilesD.get(p)))),
    fAfterD' = fAfterD, fFilesD' = fFilesD, fCache' = fCache,
    gPages' = gPages, gApplied' = gApplied, gRegressed' = gRegressed,
    srvText' = srvText, srvSeq' = srvSeq,
  }

  action CacheSpoiled = {
    nondet p = PATHS.oneOf()
    nondet t = TEXTS.oneOf()
    all {
      CACHE_FAULTS,
      fCache.get(p) != t,
      fCache' = fCache.set(p, t),
      fAfterM' = fAfterM, fAfterD' = fAfterD, fFilesM' = fFilesM, fFilesD' = fFilesD,
      fPhase' = fPhase, fMore' = fMore, fSecond' = fSecond,
      gPages' = gPages, gApplied' = gApplied, gRegressed' = gRegressed, gCrashMid' = gCrashMid,
      srvText' = srvText, srvSeq' = srvSeq,
    }
  }

  action step = any {
    OwnerPuts, OwnerPutsBoth, PullStarts, PageArrives, PageSaved, CacheChecked, FollowerCrashes, CacheSpoiled,
  }

  // ---- invariants
  // Every row at or below the saved cursor is what the saved manifest holds:
  // the cursor never passes a change it didn't take.
  val inv_CursorSound = PATHS.forall(p => (srvSeq.get(p) > 0 and srvSeq.get(p) <= fAfterD) implies fFilesD.get(p) == srvText.get(p))
  // Caught up (cursor at the newest seq, pass over) means the same files.
  val inv_CaughtUpMeansSame = (fPhase == "idle" and fAfterD >= topSeq(srvSeq)) implies PATHS.forall(p => fFilesD.get(p) == srvText.get(p))
  // Never an older version over a newer one.
  val inv_NoRegression = not(gRegressed)

  // ---- witnesses
  val witness_Paged = gPages < 2
  val witness_RePull = not(fSecond and fPhase == "query")
  val witness_CrashBetweenCacheAndSave = not(gCrashMid)
  val witness_GoneTaken = not(PATHS.exists(p => srvSeq.get(p) > 0 and srvText.get(p) == 0 and fAfterD >= srvSeq.get(p)))
}

// ---------------------------------------------------------------------------
module reconcile {
  // A local agent rewrites memory-sync.json + memory-cache/ (what fileSigs is
  // there to stop: memory-sync.ts:85-88, 109-111).
  const TAMPER: bool
  // The runner can be killed mid-pass (false: only clean passes, to tell
  // which findings need a crash).
  const CRASHES: bool
  // Suggested fix for finding B (not the code): loop 2 keeps `wrote`/`adopted`
  // for a place it leaves alone, instead of forgetting it (:696-699).
  const KEEP_RELEASED: bool

  pure val MAIN: Set[int] = Set(1, 2)       // the main Mac's versions
  pure val OWN: Set[int] = Set(3, 4)        // edits made on this runner
  pure val ALLT: Set[int] = Set(0, 1, 2, 3, 4)
  pure val MAXV: int = 3                    // main Mac changes to the path (seq bound)
  pure val CAP: int = 1                     // MAX_OFFERS_PER_RUNNER (200), scaled down

  // memory-sync.json for this path and its one destination file `at`.
  type Man = { files: int, after: int, wrote: int, adopted: bool, kept: bool, offered: int }
  type PlanT = { offer: int, write: bool, wText: int, wExpect: int, del: bool, dExpect: int }
  type Out = { man: Man, plan: PlanT }
  type Req = { on: bool, t: int, committed: bool }
  pure val EMPTY: Man = { files: 0, after: 0, wrote: 0, adopted: false, kept: false, offered: 0 }
  pure val NOPLAN: PlanT = { offer: 0, write: false, wText: 0, wExpect: 0, del: false, dExpect: 0 }
  pure val NOREQ: Req = { on: false, t: 0, committed: false }

  // ---- Convex
  var srvVer: int           // memoryFiles row for the path (0 = none or gone)
  var srvSeq: int           // its seq
  var srvOffers: Set[int]   // memoryOffers waiting from this runner for the path
  // ---- this runner
  var disk: int             // the login's file (0 = missing)
  var m: Man                // manifest in memory
  var d: Man                // memory-sync.json on disk
  var phase: str            // "idle" | "pulled" | "offering" | "writing" | "checked" | "deleting" | "saving"
  var plan: PlanT
  var unsent: bool
  var req: Req              // the offer call awaited
  var late: Req             // an offer call given up on that may still land
  // ---- ghosts
  var gOffered: Set[int]    // texts ever committed as offers (the main Mac gets them)
  var gPulled: Set[int]     // versions ever pulled: their fileSigs were on disk
  var gLastPulled: int      // the version the last real pull gave
  var gLost: int            // 0; 1 = an edit lost in the check-to-rename window; 2 = lost otherwise
  var gSyncWrote: bool      // sync has written this file, and not since forgotten it while it was gone here (see inv_SyncWrittenNeverKept)
  var gBySync: int          // what is on disk now: 0 not sync's write; 1 sync's, written while the place was adopted; 2 sync's, written at a place it owned (not adopted)
  var gPre: int             // the file as it was before sync ever looked, while untouched (else 0)
  var gPreTouched: bool     // sync wrote or deleted that pre-existing file
  var gBadKept: bool        // a file sync wrote became `kept` (never synced again)
  var gBadAdopt: bool       // a file sync wrote at a place it owned (not adopted) became `adopted` (never deleted)
  var gForeign: bool        // sync wrote something that isn't a main Mac version
  var gRollback: bool       // sync wrote a version other than the latest it pulled

  pure def dedup(mm: Man, t: int): int = if (t != 0 and mm.offered != t) t else 0   // offer(): :595-599
  pure def mk(a: Man, b: PlanT): Out = { man: a, plan: b }
  pure def offerOnly(t: int): PlanT = NOPLAN.with("offer", t)
  pure def writeOnly(t: int, exp: int): PlanT = NOPLAN.with("write", true).with("wText", t).with("wExpect", exp)

  // reconcile()'s planning for this destination, from one look() (memory-sync.ts:613-722).
  pure def planOf(mm: Man, seen: int, keepReleased: bool): Out =
    if (mm.files != 0)
      // loop 1: the main Mac has the path (:613-679)
      if (mm.kept) mk(mm, offerOnly(dedup(mm, seen)))                                    // :638-643
      else if (seen == 0) mk(mm, writeOnly(mm.files, 0))                                 // :649-652
      else if (seen == mm.files)                                                         // :653-661
        mk(mm.with("adopted", mm.adopted or mm.wrote == 0).with("wrote", mm.files), NOPLAN)
      else if (mm.wrote == 0) mk(mm.with("kept", true), offerOnly(dedup(mm, seen)))      // :662-668
      else if (seen != mm.wrote)                                                         // :669-676
        if (mm.wrote == mm.files) mk(mm, offerOnly(dedup(mm, seen)))
        else mk(mm, writeOnly(mm.files, seen).with("offer", dedup(mm, seen)))
      else mk(mm, writeOnly(mm.files, seen))                                             // :677
    else if (mm.wrote != 0)
      // loop 2: sync wrote it, the main Mac no longer has it (:683-700)
      if (seen != 0 and seen == mm.wrote and not(mm.adopted))
        mk(mm, NOPLAN.with("del", true).with("dExpect", seen))
      else
        // keepReleased (built): a file gone from here too is forgotten; one changed or adopted keeps its record
        mk(if (keepReleased and seen != 0) mm else mm.with("wrote", 0).with("adopted", false), offerOnly(if (seen != 0 and seen != mm.wrote) dedup(mm, seen) else 0))
    else
      // loop 3: a file here the main Mac doesn't have (:703-722)
      mk(mm, offerOnly(dedup(mm, seen)))

  action init = {
    // Before sync ever looks: nothing there, the main Mac's version already
    // there, or a file of this runner's own.
    nondet d0 = Set(0, 1, 3).oneOf()
    nondet s0 = Set(0, 1).oneOf()
    all {
      srvVer' = s0, srvSeq' = if (s0 == 0) 0 else 1, srvOffers' = Set(),
      disk' = d0, m' = EMPTY, d' = EMPTY, phase' = "idle", plan' = NOPLAN, unsent' = false,
      req' = NOREQ, late' = NOREQ,
      gOffered' = Set(), gPulled' = Set(), gLastPulled' = 0, gLost' = 0,
      gSyncWrote' = false, gBySync' = 0, gPre' = d0, gPreTouched' = false,
      gBadKept' = false, gBadAdopt' = false, gForeign' = false, gRollback' = false,
    }
  }

  action keepGhosts = all {
    gOffered' = gOffered, gPulled' = gPulled, gLastPulled' = gLastPulled, gLost' = gLost,
    gSyncWrote' = gSyncWrote, gBySync' = gBySync, gPre' = gPre, gPreTouched' = gPreTouched,
    gBadKept' = gBadKept, gBadAdopt' = gBadAdopt, gForeign' = gForeign, gRollback' = gRollback,
  }
  action keepRunner = all {
    disk' = disk, m' = m, d' = d, phase' = phase, plan' = plan, unsent' = unsent, req' = req, late' = late,
  }

  // putMemory: runnerAuth refuses a runner key ('owner', convex/runnerAccess.ts:240,
  // lib.ts:44-45), so only the owner's own files (the main Mac's versions or
  // gone) get here; an unchanged file takes no seq (convex/memorySync.ts:94, 97).
  action MainPuts = {
    nondet t = ALLT.oneOf()
    nondet ownerKey = Set(true, false).oneOf()
    all {
      ownerKey,
      t == 0 or MAIN.contains(t),
      t != srvVer, srvSeq < MAXV,
      srvVer' = t, srvSeq' = srvSeq + 1,
      srvOffers' = srvOffers, keepRunner, keepGhosts,
    }
  }

  // The main Mac saves waiting offers into memory-offers/ and takes them
  // (memory-sync.ts:485-506, convex/sync.ts:3396-3422).
  action OwnerTakesOffers = all {
    srvOffers.size() > 0,
    srvOffers' = Set(),
    srvVer' = srvVer, srvSeq' = srvSeq, keepRunner, keepGhosts,
  }

  // An agent or Mike writes or deletes the file here, at any moment, including
  // between WriteCheck and WriteCommit.
  action AgentEdits = {
    nondet t = Set(0, 3, 4).oneOf()
    all {
      disk != t,
      disk' = t,
      gBySync' = 0, gPre' = 0,
      gOffered' = gOffered, gPulled' = gPulled, gLastPulled' = gLastPulled, gLost' = gLost,
      gSyncWrote' = gSyncWrote, gPreTouched' = gPreTouched,
      gBadKept' = gBadKept, gBadAdopt' = gBadAdopt, gForeign' = gForeign, gRollback' = gRollback,
      m' = m, d' = d, phase' = phase, plan' = plan, unsent' = unsent, req' = req, late' = late,
      srvVer' = srvVer, srvSeq' = srvSeq, srvOffers' = srvOffers,
    }
  }

  // pullDown for the path: the row if its seq is past the cursor, then save
  // (memory-sync.ts:516-537). A failed pull ends the tick before reconcile
  // (:421, :433), which is the same as not starting.
  action Pull = {
    val got = srvSeq > m.after
    val m2 = if (got) m.with("files", srvVer).with("after", srvSeq) else m
    all {
      phase == "idle",
      m' = m2, d' = m2, phase' = "pulled",
      gPulled' = if (got and srvVer != 0) gPulled.union(Set(srvVer)) else gPulled,
      gLastPulled' = if (got) srvVer else gLastPulled,
      disk' = disk, plan' = plan, unsent' = unsent, req' = req, late' = late,
      gOffered' = gOffered, gLost' = gLost, gSyncWrote' = gSyncWrote, gBySync' = gBySync, gPre' = gPre,
      gPreTouched' = gPreTouched, gBadKept' = gBadKept, gBadAdopt' = gBadAdopt, gForeign' = gForeign, gRollback' = gRollback,
      srvVer' = srvVer, srvSeq' = srvSeq, srvOffers' = srvOffers,
    }
  }

  // reconcile's three loops (one look() of the file), then the offer call if
  // there is one (memory-sync.ts:595-734).
  action Plan = {
    val r = planOf(m, disk, KEEP_RELEASED)
    all {
      phase == "pulled",
      m' = r.man,
      plan' = r.plan,
      req' = if (r.plan.offer != 0) NOREQ.with("on", true).with("t", r.plan.offer) else req,
      phase' = if (r.plan.offer != 0) "offering" else "writing",
      unsent' = false,
      gBadKept' = (gBadKept or (r.man.kept and not(m.kept) and gSyncWrote)),
      gBadAdopt' = (gBadAdopt or (r.man.adopted and not(m.adopted) and gBySync == 2)),
      disk' = disk, d' = d, late' = late,
      gOffered' = gOffered, gPulled' = gPulled, gLastPulled' = gLastPulled, gLost' = gLost,
      gSyncWrote' = (gSyncWrote and not(m.files == 0 and m.wrote != 0 and disk == 0)),
      gBySync' = gBySync, gPre' = gPre, gPreTouched' = gPreTouched,
      gForeign' = gForeign, gRollback' = gRollback,
      srvVer' = srvVer, srvSeq' = srvSeq, srvOffers' = srvOffers,
    }
  }

  // offerMemory: one waiting already (same runner, path, hash) is nothing new;
  // else past the cap the whole call throws `full` (convex/sync.ts:3380-3390).
  pure def fits(offers: Set[int], t: int): bool = offers.contains(t) or offers.size() < CAP

  action ServerTakesOffer = all {
    req.on, not(req.committed), fits(srvOffers, req.t),
    srvOffers' = srvOffers.union(Set(req.t)),
    gOffered' = gOffered.union(Set(req.t)),
    req' = req.with("committed", true),
    srvVer' = srvVer, srvSeq' = srvSeq,
    disk' = disk, m' = m, d' = d, phase' = phase, plan' = plan, unsent' = unsent, late' = late,
    gPulled' = gPulled, gLastPulled' = gLastPulled, gLost' = gLost, gSyncWrote' = gSyncWrote, gBySync' = gBySync,
    gPre' = gPre, gPreTouched' = gPreTouched, gBadKept' = gBadKept, gBadAdopt' = gBadAdopt, gForeign' = gForeign, gRollback' = gRollback,
  }

  // Refused `full`: nothing committed; the runner's catch (:741-746) leaves the file unsent.
  action ServerRefusesFull = all {
    phase == "offering", req.on, not(req.committed), not(fits(srvOffers, req.t)),
    req' = NOREQ, unsent' = true, phase' = "writing",
    disk' = disk, m' = m, d' = d, plan' = plan, late' = late,
    srvVer' = srvVer, srvSeq' = srvSeq, srvOffers' = srvOffers, keepGhosts,
  }

  // The answer: offered[file] = hash, save (:735-739); on to the writes (:748).
  action OfferAnswered = {
    val m2 = m.with("offered", req.t)
    all {
      phase == "offering", req.on, req.committed,
      m' = m2, d' = m2, req' = NOREQ, phase' = "writing",
      disk' = disk, plan' = plan, unsent' = unsent, late' = late,
      srvVer' = srvVer, srvSeq' = srvSeq, srvOffers' = srvOffers, keepGhosts,
    }
  }

  // Timeout or lost answer (sync.ts:1020-1026), whether or not it committed:
  // the file is unsent this pass (:741-746). One not yet run may land later.
  action OfferLost = {
    nondet stillComing = Set(true, false).oneOf()
    all {
      phase == "offering", req.on,
      late' = if (not(req.committed) and stillComing and not(late.on)) req else late,
      req' = NOREQ, unsent' = true, phase' = "writing",
      disk' = disk, m' = m, d' = d, plan' = plan,
      srvVer' = srvVer, srvSeq' = srvSeq, srvOffers' = srvOffers, keepGhosts,
    }
  }

  action LateOfferCommits = {
    val ok = fits(srvOffers, late.t)
    all {
      late.on,
      srvOffers' = if (ok) srvOffers.union(Set(late.t)) else srvOffers,
      gOffered' = if (ok) gOffered.union(Set(late.t)) else gOffered,
      late' = NOREQ,
      srvVer' = srvVer, srvSeq' = srvSeq,
      disk' = disk, m' = m, d' = d, phase' = phase, plan' = plan, unsent' = unsent, req' = req,
      gPulled' = gPulled, gLastPulled' = gLastPulled, gLost' = gLost, gSyncWrote' = gSyncWrote, gBySync' = gBySync,
      gPre' = gPre, gPreTouched' = gPreTouched, gBadKept' = gBadKept, gBadAdopt' = gBadAdopt, gForeign' = gForeign, gRollback' = gRollback,
    }
  }

  // writes loop: skipped if its offer didn't go, else look() again and go on
  // only if the file is still as read (:750-754).
  action WriteCheck = {
    val still = if (plan.wExpect == 0) disk == 0 else disk == plan.wExpect
    all {
      phase == "writing",
      phase' = if (plan.write and not(unsent) and still) "checked" else "deleting",
      disk' = disk, m' = m, d' = d, plan' = plan, unsent' = unsent, req' = req, late' = late,
      srvVer' = srvVer, srvSeq' = srvSeq, srvOffers' = srvOffers, keepGhosts,
    }
  }

  // apply / atomicWriteFileSync (temp file, rename), wrote[file] (:755-758).
  // Whatever is on disk at the rename is replaced: an edit landing after the
  // check is gone without being offered.
  action WriteCommit = {
    val over = disk
    val loss = OWN.contains(over) and not(gOffered.contains(over))
    all {
      phase == "checked",
      disk' = plan.wText,
      m' = m.with("wrote", plan.wText),
      phase' = "deleting",
      gLost' = if (gLost != 0) gLost else if (not(loss)) 0 else if (over != plan.wExpect) 1 else 2,
      gSyncWrote' = true, gBySync' = if (m.adopted) 1 else 2, gPre' = 0,
      gPreTouched' = (gPreTouched or OWN.contains(gPre)),
      gForeign' = (gForeign or not(MAIN.contains(plan.wText))),
      gRollback' = (gRollback or plan.wText != gLastPulled),
      d' = d, plan' = plan, unsent' = unsent, req' = req, late' = late,
      gOffered' = gOffered, gPulled' = gPulled, gLastPulled' = gLastPulled, gBadKept' = gBadKept, gBadAdopt' = gBadAdopt,
      srvVer' = srvVer, srvSeq' = srvSeq, srvOffers' = srvOffers,
    }
  }

  // deletes loop: rm only if still sync's version. The record goes, except
  // (KEEP_RELEASED, built) for a file changed since the plan: still sync's.
  action DeleteStep = {
    val doIt = plan.del and disk != 0 and disk == plan.dExpect
    val loss = doIt and OWN.contains(disk) and not(gOffered.contains(disk))
    val keepRecord = KEEP_RELEASED and disk != 0 and disk != plan.dExpect
    all {
      phase == "deleting",
      disk' = if (doIt) 0 else disk,
      m' = if (plan.del and not(keepRecord)) m.with("wrote", 0).with("adopted", false) else m,
      phase' = "saving",
      gLost' = if (gLost == 0 and loss) 2 else gLost,
      gPreTouched' = (gPreTouched or (doIt and OWN.contains(gPre))),
      gPre' = if (doIt) 0 else gPre,
      gBySync' = if (doIt) 0 else gBySync,
      d' = d, plan' = plan, unsent' = unsent, req' = req, late' = late,
      gOffered' = gOffered, gPulled' = gPulled, gLastPulled' = gLastPulled,
      gSyncWrote' = (gSyncWrote and not(plan.del and not(keepRecord) and (doIt or disk == 0))),
      gBadKept' = gBadKept, gBadAdopt' = gBadAdopt, gForeign' = gForeign, gRollback' = gRollback,
      srvVer' = srvVer, srvSeq' = srvSeq, srvOffers' = srvOffers,
    }
  }

  action Save = all {
    phase == "saving",
    d' = m, phase' = "idle", plan' = NOPLAN, unsent' = false,
    disk' = disk, m' = m, req' = req, late' = late,
    srvVer' = srvVer, srvSeq' = srvSeq, srvOffers' = srvOffers, keepGhosts,
  }

  // Killed anywhere in a pass (SIGKILL, power, OOM; a handover's stop() only
  // takes effect at an await, which this includes). memory-sync.json as last
  // saved; an offer call not yet run may still land.
  action Crash = {
    nondet stillComing = Set(true, false).oneOf()
    all {
      CRASHES, phase != "idle",
      m' = d, phase' = "idle", plan' = NOPLAN, unsent' = false, req' = NOREQ,
      late' = if (req.on and not(req.committed) and stillComing and not(late.on)) req else late,
      disk' = disk, d' = d,
      srvVer' = srvVer, srvSeq' = srvSeq, srvOffers' = srvOffers, keepGhosts,
    }
  }

  // An agent on this runner rewrites memory-sync.json and memory-cache/: an
  // old (path, hash) whose fileSig it copied when it was current (the HMAC
  // covers path and hash only, memory-sync.ts:530, 540-547) and an `after`
  // past every seq. The running process overwrites it at its next save, so
  // it counts from the next start (constructor :355-367).
  action Tamper = {
    nondet h = MAIN.oneOf()
    all {
      TAMPER, phase == "idle", gPulled.contains(h),
      d' = d.with("files", h).with("after", MAXV),
      disk' = disk, m' = m, phase' = phase, plan' = plan, unsent' = unsent, req' = req, late' = late,
      srvVer' = srvVer, srvSeq' = srvSeq, srvOffers' = srvOffers, keepGhosts,
    }
  }

  // The runner restarts while idle (an update, a reboot): loads memory-sync.json.
  action Restart = all {
    phase == "idle", m != d,
    m' = d,
    disk' = disk, d' = d, phase' = phase, plan' = plan, unsent' = unsent, req' = req, late' = late,
    srvVer' = srvVer, srvSeq' = srvSeq, srvOffers' = srvOffers, keepGhosts,
  }

  action step = any {
    MainPuts, OwnerTakesOffers, AgentEdits, Pull, Plan, ServerTakesOffer, ServerRefusesFull,
    OfferAnswered, OfferLost, LateOfferCommits, WriteCheck, WriteCommit, DeleteStep, Save, Crash,
    Tamper, Restart,
  }

  // ---- invariants
  // An edit made here is never written over or deleted before the main Mac has it.
  val inv_NoSilentLoss = gLost == 0
  // ... apart from an edit landing between the re-check and the rename.
  val inv_NoLossOutsideWriteWindow = gLost != 2
  // A file that was there before sync, not the main Mac's version, is never written or deleted.
  val inv_PreexistingLeftAlone = not(gPreTouched)
  // "kept" is for files that were there before sync ever wrote (memory-sync.ts:12-14, 118-120).
  // A file sync saw gone on both sides (record forgotten while the file was
  // missing here, or deleted by sync) starts over: one an agent makes there
  // afterwards counts as there first.
  val inv_SyncWrittenNeverKept = not(gBadKept)
  // "adopted" is for the main Mac's version found already there (:115-117). A
  // place adopted once stays so across sync's rewrites and a gone (never
  // deleted, then forgotten, :695-698), so re-adopting that leftover is by
  // design; only a file sync wrote at a place it owned may not become adopted.
  val inv_SyncWrittenNeverAdopted = not(gBadAdopt)
  // Trust: only the main Mac's versions are ever written here...
  val inv_OnlyMainTextsWritten = not(gForeign)
  // ...and memoryFiles never holds a runner key's text (offers stay offers).
  val inv_ServerMemoryOnlyFromOwner = not(OWN.contains(srvVer))
  // Never an older version than the latest pulled (a replayed cache entry).
  val inv_NoRollback = not(gRollback)

  // ---- witnesses
  val witness_OfferedThenReplaced = not(phase == "checked" and OWN.contains(disk) and gOffered.contains(disk))
  val witness_OfferRefusedFull = not(phase == "writing" and unsent and srvOffers.size() >= CAP)
  val witness_WriteHeldForUnsentOffer = not(phase == "writing" and unsent and plan.write)
  val witness_EditDuringOffer = not(phase == "writing" and not(unsent) and plan.write and disk != plan.wExpect)
  val witness_Kept = not(m.kept)
  val witness_Adopted = not(m.adopted)
  val witness_CrashAfterWrite = not(phase == "idle" and gBySync != 0 and d.wrote != disk)
  val witness_GoneThenBack = not(m.files != 0 and m.wrote == 0 and gSyncWrote and OWN.contains(disk))
}

// ---------------------------------------------------------------------------
// Instances for --main.
module put_main { import ownerPut(FIX = false, GEN = false, LATE = true).* }
module put_noLate { import ownerPut(FIX = false, GEN = false, LATE = false).* }
// What the code now does (write-ahead 'sent'), with no late commits.
module put_fixed { import ownerPut(FIX = true, GEN = false, LATE = false).* }
// The same with late commits: still open (needs GEN, an API change).
module put_fixedLate { import ownerPut(FIX = true, GEN = false, LATE = true).* }
// The full proposal; TLC checked this one as put_fixed (16.9 M states).
module put_fixedGen { import ownerPut(FIX = true, GEN = true, LATE = true).* }
module pull_main { import followerPull(CACHE_FAULTS = true).* }
module pull_noFaults { import followerPull(CACHE_FAULTS = false).* }
module reconcile_main { import reconcile(TAMPER = false, CRASHES = true, KEEP_RELEASED = false).* }
module reconcile_noCrash { import reconcile(TAMPER = false, CRASHES = false, KEEP_RELEASED = false).* }
module reconcile_keepReleased { import reconcile(TAMPER = false, CRASHES = false, KEEP_RELEASED = true).* }
module reconcile_tamper { import reconcile(TAMPER = true, CRASHES = true, KEEP_RELEASED = false).* }
