// How a thread's events become transcript rows: a port of the Swift app's
// ThreadbearCore/Transcript (and what it depends on in Protocol/). The Swift
// was the definition of right: desktop/core/tests/golden holds the rows the
// Swift reducer made for every mock-runner fixture, which the Rust tests
// (tests/golden.rs) have to match. The Swift app and its golden test were
// deleted on 2 Dec 2026.
//
// Each file below says which Swift type or function it ports. Events stay as
// serde_json::Value right up to `Event::decode`, whose lenient decoders
// mirror the Swift ones field for field (AGENTS.md: "keep both sides
// tolerant of unknown fields and event types").
pub mod card_text;
pub mod diff;
pub mod event;
pub mod feed;
pub mod format;
pub mod groups;
pub mod model;
pub mod note_view;
pub mod pending;
pub mod review_note;
pub mod row;
pub mod row_debug;
pub mod text;
pub mod tool_presentation;
pub mod turn_gap;
pub mod work_links;

pub use card_text::{ApprovalText, PlanCardText, PlanSummary};
pub use diff::{DiffBuilder, DiffDisplayLine, DiffLineKind};
pub use event::*;
pub use feed::{FeedAction, ThreadFeed};
pub use format::{cost_text, duration, short_tokens, token_line, TurnTokens};
pub use groups::{BackgroundWork, DiffPreview, WorkSummary};
pub use model::{PrependResult, TranscriptChange, TranscriptModel};
pub use note_view::{
    gap_view, is_out_of_note, note_view, schedule_view, NoteFact, NoteKind, NoteTone, NoteView,
};
pub use pending::PendingMessage;
pub use review_note::ReviewNote;
pub use row::{
    AgentHeader, ApprovalItem, AskNote, AsksCard, BackgroundStatus, Pending, PlanCard,
    PlanCardState, QuestionItem, Row, RowContent, RowKind, ScheduledHeader, SecretItem, TextItem,
    ToolItem, UserMessage, WorkGroup, WorkingStatus, QUIET_INBOX_TIP,
};
pub use row_debug::RowDebug;
pub use tool_presentation::{
    Detail, Field, FileTitle, NumberedLine, PathDisplay, ToolPresentation,
};
pub use turn_gap::TurnGap;
pub use work_links::WorkLinks;
