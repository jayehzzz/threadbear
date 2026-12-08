// Another lab's review as a quiet row over its turn's reply, as the Mac draws
// it (desktop/gpui/src/rows/lab_review.rs): who reviewed and how it came out,
// folded to that one line until clicked, then each finding with what was done
// about it and a line to the review's thread. A review with no findings
// doesn't open: its line goes straight to the review's thread. Folded since
// 28 Nov 2026, open findings too: nine unanswered ones ran a screen tall over
// the reply ("remove this noisy block from chat"). The wording is lab-review.ts.
import { useState, type ReactNode } from 'react';
import * as Icon from './icons';
import { go } from './route';
import { findingDetail, outcomeOf, reviewHeading, type LabReviewLedger } from './lab-review';

const MARKS = { fixed: Icon.CircleCheck, disputed: Icon.BubbleWarning, left: Icon.CircleUser, parked: Icon.Circle, none: Icon.Circle };

function ThreadLink({ path, className, children }: { path: string; className: string; children: ReactNode }) {
  return (
    <a
      className={className}
      href={path}
      title="Open the review's thread"
      onClick={(e) => {
        if (e.metaKey || e.ctrlKey) return;
        e.preventDefault();
        go(path);
      }}
    >
      {children}
    </a>
  );
}

export function ReviewRow({ review, threadPath }: { review: LabReviewLedger; threadPath: (id: string) => string }) {
  const [open, setOpen] = useState(false);
  const heading = reviewHeading(review);
  const path = review.threadId ? threadPath(review.threadId) : undefined;
  if (review.findings.length === 0) {
    return (
      <div className="lab-review">
        {path ? (
          <ThreadLink className="lab-review-head" path={path}>
            {heading}
          </ThreadLink>
        ) : (
          <div className="lab-review-head">{heading}</div>
        )}
      </div>
    );
  }
  return (
    <div className="lab-review">
      <button
        type="button"
        className="lab-review-head lab-review-toggle"
        aria-expanded={open}
        title={open ? 'Hide the findings' : 'Show every finding'}
        onClick={() => setOpen((o) => !o)}
      >
        {heading}
        <Icon.Chevron className={open ? 'lab-review-chevron open' : 'lab-review-chevron'} />
      </button>
      {open
        ? review.findings.map((f) => {
            const { kind } = outcomeOf(f);
            const Mark = MARKS[kind];
            return (
              <div key={f.id} className="lab-finding">
                <span className={`lab-mark ${kind}`}>
                  <Mark />
                </span>
                <div>
                  <div className="lab-claim">{f.claim}</div>
                  <div className="lab-detail">{findingDetail(f)}</div>
                </div>
              </div>
            );
          })
        : null}
      {open && path ? (
        <ThreadLink className="lab-review-thread" path={path}>
          Open the review's thread
        </ThreadLink>
      ) : null}
    </div>
  );
}
