# The chair's summary of the four-lab run on this design

18 Dec 2026. A = Gemini 4 Neon (asked to argue the other side in round 1 only), B = Opus 5.5, C = gpt-6.3-astra, D = Grok 4.7. The chair was a fresh Fable seat that saw the answers with names hidden.

### Overall answer
All four panellists, after round 2, want an evidence panel rather than a persuasion debate: three labs propose alone with full tools on isolated snapshots, one shared measurement separates designs, an anonymised attack round follows, a single design is picked with dissent kept, and the whole thing is blind-tested against one model at matched budget. The remaining splits are 2–2 on who picks the measurement and writes the verdict (fresh chair vs asking thread), and on whether the cold foundation check always runs.

### Consensus
- **Evidence trial, not debate; no vote, no blend; one base design plus preserved dissent** (A, B, C, D).
- **Three seats, three labs, same neutral brief, no assigned personas**, citing Ku et al. (A, B, C, D).
- **Each seat returns a design, a real rival, and the measurement that would separate them** (A, B, C, D).
- **Full tools on a snapshot of the asking thread's dirty tree, not a worktree off `main`**, with runner-enforced time/token caps (A, B, C, D). A and D moved here from read-only.
- **Asking agent's favourite stripped from the brief**, sealed for Mike (A, B, C, D).
- **Identities hidden between seats, shown to Mike** (A, B, C, D).
- **Any flip must cite an evidence id**; measurement must be re-run or checked by someone other than its proposer (A, B, C, D).
- **Headline agreement alone does not skip the attack round** (A, B, C, D, with varying strictness).
- **Agent may auto-start under a default cap only Mike can raise** (A, B, C, D). D moved from offer-only.
- **Mike's mid-run messages reach every seat** (A, B, C, D).
- **Blind, matched-budget comparison against one strong model** before trusting the panel (A, B, C, D).

### Disagreements
- **Who picks the measurement and writes the verdict.** A and C: fresh off-panel chair. B and D: asking thread, guarded by a sealed favourite and dissenter review. The fresh chair is stronger: the asking thread's conflict of interest is largest exactly when a panel is most needed, and B's guards only detect bias after the pick. The one data point for the asking thread (the archive plan) had an orchestrator that withheld its own design, which is closer to a chair than to a committed advocate.
- **Cold reframer always (A, B) or only on a shared unmeasured assumption (C, D).** Always is stronger: it is zero-tool and cheap, and E2 shows correlated convergence is the norm, so the trigger condition is almost always met and judging it needs the very outside view the reframer gives.
- **Bubble content.** A, B, C: headline and claims, full reply on tap. D: full reply. Expandable wins; it keeps Mike's chosen bubble while making flips and claims scannable.

### Strongest minority point
C's audit of the stopping rule: freeze the chair's provisional answer, then on a random sample of would-be skips run the attack round anyway and compare blind for corrections, new errors and cost. It directly measures the one thing the panel most disagrees about.

### Recommended protocol
1. Asking agent writes brief (goal, constraints, open question); its favourite is sealed for Mike; a cheap model flags leading wording.
2. Snapshot the dirty tree per seat (B's 2.8 s copy with its own git dir); caps set in runner.
3. Round 1, three labs alone: design, real rival, killable claim, separating measurement.
4. Zero-tool cold reframer gets goal plus one paragraph: KEEP or one foundation shift.
5. Fresh chair picks the cheapest decision-changing measurement, publishes threshold first; runner executes; the seat it hurts checks script and output.
6. Round 2, anonymised shuffled briefs plus numbered evidence: attack the leader and own weakest assumption; flips cite evidence ids.
7. Third round only if round 2 names a new check that could change the pick; cap at three like `LAB_REVIEW_ROUNDS`.
8. Chair picks one base design, lists dissent and open questions; asking agent writes the plan; strongest dissenter reviews it.

### Recommended UX
- Launch strip: seats, logins with room, caps, snapshot size, subscription vs metered warning.
- Bubbles: headline and claims, one activity line, expand for full reply; evidence as its own bubble with the command.
- Mid-run: Add fact (broadcast), Drop seat, Extend budget, Finish now, Stop.
- Built work as `panel/<id>/<seat>` branches with diff-stat chips; Keep hands to asking thread, rest deleted on archive; evidence scripts always kept.
- Card: decision, deciding numbers, dissent, open questions with Run it, cost; phone gets card plus Stop/Finish, notify only at end or budget.

### Chair's note
Shared blind spot: all four moved to full tools mainly on E3, which is Mike's preference, not evidence; E1 shows only two cheap experiments. All four also require a rival design, yet B noted it did not diversify this panel (3 of 4 gave the same counter-argument), and nobody else addressed that. Every cited paper is on scored QA; none shows debate helps open-ended design, and all four lean on one hand run. B's S6 change (private messages to one seat) cited no evidence.
