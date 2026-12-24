// Line icons in the SF Symbols style the apps use, drawn here so the page
// needs no icon font. Each takes the text colour.
const base = { fill: 'none', stroke: 'currentColor', strokeWidth: 1.6, strokeLinecap: 'round', strokeLinejoin: 'round', viewBox: '0 0 16 16', 'aria-hidden': true } as const;

export const Share = () => (
  <svg {...base}>
    <path d="M8 10V2M5 4.5 8 1.6l3 2.9M5.5 7H4v7.5h8V7h-1.5" />
  </svg>
);
export const More = () => (
  <svg {...base} fill="currentColor" stroke="none">
    <circle cx="3.5" cy="8" r="1.3" />
    <circle cx="8" cy="8" r="1.3" />
    <circle cx="12.5" cy="8" r="1.3" />
  </svg>
);
export const Back = () => (
  <svg {...base}>
    <path d="M10 2.5 4.5 8l5.5 5.5" />
  </svg>
);
export const Up = () => (
  <svg {...base} strokeWidth={2}>
    <path d="M8 13.5v-11M3.5 7 8 2.5 12.5 7" />
  </svg>
);
export const Stop = () => (
  <svg {...base} fill="currentColor" stroke="none">
    <rect x="4" y="4" width="8" height="8" rx="1.5" />
  </svg>
);
export const Chevron = ({ className }: { className?: string }) => (
  <svg {...base} className={className}>
    <path d="m6 3.5 4.5 4.5L6 12.5" />
  </svg>
);
export const ChevronDown = () => (
  <svg {...base} width={12} height={12}>
    <path d="m3.5 6 4.5 4.5L12.5 6" />
  </svg>
);
export const Link = () => (
  <svg {...base}>
    <path d="M6.8 9.2a2.8 2.8 0 0 0 4 0l2.3-2.3a2.8 2.8 0 0 0-4-4L8.3 3.7M9.2 6.8a2.8 2.8 0 0 0-4 0L2.9 9.1a2.8 2.8 0 0 0 4 4l.8-.8" />
  </svg>
);
export const Inbox = () => (
  <svg {...base}>
    <path d="M1.8 9 3.6 3h8.8l1.8 6v4H1.8zM1.8 9h3.7l.8 1.6h3.4l.8-1.6h3.7" />
  </svg>
);
export const Bolt = () => (
  <svg {...base}>
    <path d="M9 1.5 3.5 9H8l-1 5.5L12.5 7H8z" />
  </svg>
);
export const Moon = () => (
  <svg {...base}>
    <path d="M13.5 9.6A6 6 0 0 1 6.4 2.5a6 6 0 1 0 7.1 7.1z" />
  </svg>
);
export const Archive = () => (
  <svg {...base}>
    <path d="M1.8 2.5h12.4v3H1.8zM2.8 5.5v8h10.4v-8M6.3 8.5h3.4" />
  </svg>
);
export const Sun = () => (
  <svg {...base}>
    <circle cx="8" cy="8" r="2.8" />
    <path d="M8 1.5v1.6M8 12.9v1.6M1.5 8h1.6M12.9 8h1.6M3.4 3.4l1.1 1.1M11.5 11.5l1.1 1.1M3.4 12.6l1.1-1.1M11.5 4.5l1.1-1.1" />
  </svg>
);
export const StarOff = () => (
  <svg {...base}>
    <path d="M6.6 5 8 1.8l1.9 3.9 4.3.6-2.5 2.4M11.4 11.4l.5 2.5L8 11.6l-3.8 2 .7-4.3-3.1-3 2.6-.4M2 2l12 12" />
  </svg>
);
export const Star = () => (
  <svg {...base}>
    <path d="m8 1.8 1.9 3.9 4.3.6-3.1 3 .7 4.3L8 11.6l-3.8 2 .7-4.3-3.1-3 4.3-.6z" />
  </svg>
);
export const Search = () => (
  <svg {...base}>
    <circle cx="7" cy="7" r="4.5" />
    <path d="m10.4 10.4 3.8 3.8" />
  </svg>
);
export const Plus = () => (
  <svg {...base}>
    <path d="M8 3v10M3 8h10" />
  </svg>
);
export const Close = () => (
  <svg {...base}>
    <path d="m4 4 8 8M12 4l-8 8" />
  </svg>
);
export const Filter = () => (
  <svg {...base}>
    <path d="M2 3.5h12M4.5 8h7M7 12.5h2" />
  </svg>
);
export const Sort = () => (
  <svg {...base}>
    <path d="M5 13V3M2.5 5.5 5 3l2.5 2.5M11 3v10M8.5 10.5 11 13l2.5-2.5" />
  </svg>
);
export const Down = () => (
  <svg {...base}>
    <path d="M8 2.5v11M3.5 9 8 13.5 12.5 9" />
  </svg>
);
export const Books = () => (
  <svg {...base}>
    <path d="M2.7 2.7v10.6M5.3 4v9.3M8 4v9.3M10.7 4l2.6 9.3" />
  </svg>
);
export const ArrowUp = () => (
  <svg {...base}>
    <path d="M8 13.5v-11M3.5 7 8 2.5 12.5 7" />
  </svg>
);
export const ArrowUpRight = () => (
  <svg {...base}>
    <path d="M4 12 12 4M5.5 4H12v6.5" />
  </svg>
);
export const Hand = () => (
  <svg {...base}>
    <path d="M5.5 8V3.2a1 1 0 0 1 2 0V7.5V2.3a1 1 0 0 1 2 0v5.2V3.3a1 1 0 0 1 2 0v6.2c0 3-1.8 5-4.3 5-1.8 0-2.800-.8-3.700-2.3L2.600 9.400c-.6-1 .8-1.900 1.500-1L5.5 10" />
  </svg>
);
export const Unread = () => (
  <svg {...base} fill="currentColor" stroke="none">
    <circle cx="8" cy="8" r="3.5" />
  </svg>
);
export const Threads = () => (
  <svg {...base}>
    <path d="M2.5 4h11M2.5 8h11M2.5 12h11" />
  </svg>
);
export const Folder = () => (
  <svg {...base}>
    <path d="M1.8 13V3h4.3l1.500 2h6.600v8z" />
  </svg>
);
export const Check = () => (
  <svg {...base} strokeWidth={2}>
    <path d="m3 8.5 3.3 3.3L13 4.7" />
  </svg>
);
export const Photo = () => (
  <svg {...base}>
    <path d="M2 3h12v10H2zM2 11l3.5-3.5L8 10l2.5-2.5L14 11" />
    <circle cx="5.5" cy="5.8" r=".8" />
  </svg>
);
export const PullRequest = () => (
  <svg {...base}>
    <circle cx="12" cy="12" r="2" />
    <circle cx="4" cy="4" r="2" />
    <path d="M8.7 4h2A1.3 1.3 0 0 1 12 5.3V10M4 6v8" />
  </svg>
);
export const Card = () => (
  <svg {...base}>
    <path d="M2.5 3.5h11v9h-11zM4.5 6h7M4.5 8.5h4.5" />
  </svg>
);
export const Bubbles = () => (
  <svg {...base}>
    <path d="M2 3.5h9v6H5.5L3 11.5v-2H2zM12.5 6.5H14V12h-1v1.8L10.8 12H7" />
  </svg>
);
export const Clock = () => (
  <svg {...base}>
    <circle cx="8" cy="8" r="6" />
    <path d="M8 4.5V8l2.5 1.5" />
  </svg>
);
// Another thread's message: an arrow turning down and right, as the Mac's
// arrow.turn.down.right.
export const TurnDownRight = () => (
  <svg {...base}>
    <path d="M3.5 2.5v5a2.5 2.5 0 0 0 2.5 2.5h7M10 7l3 3-3 3" />
  </svg>
);
export const Stack = () => (
  <svg {...base}>
    <path d="m8 2 6 3-6 3-6-3zM2 8l6 3 6-3M2 11l6 3 6-3" />
  </svg>
);
export const Bars = () => (
  <svg {...base}>
    <path d="M2.5 13.5V9M6.2 13.5v-8M9.9 13.5V8M13.5 13.5v-11" />
  </svg>
);
export const Gear = () => (
  <svg {...base}>
    <circle cx="8" cy="8" r="2.2" />
    <path d="M8 1.8v2M8 12.2v2M1.8 8h2M12.2 8h2M3.6 3.6 5 5M11 11l1.4 1.4M3.6 12.4 5 11M11 5l1.4-1.4" />
  </svg>
);
export const Pencil = () => (
  <svg {...base}>
    <path d="M9 3H2.5v10.5H13V7M6.5 9.5l.5-2.5 6-5 1.5 1.5-5 6z" />
  </svg>
);
export const SignOut = () => (
  <svg {...base}>
    <path d="M6.5 2.5h-4v11h4M10 5l3 3-3 3M13 8H6" />
  </svg>
);
export const Globe = () => (
  <svg {...base}>
    <circle cx="8" cy="8" r="6" />
    <path d="M2 8h12M8 2c2 2 2.8 4 2.8 6S10 12 8 14c-2-2-2.8-4-2.8-6S6 4 8 2z" />
  </svg>
);
export const Server = () => (
  <svg {...base}>
    <path d="M2.5 2.5h11V7h-11zM2.5 9h11v4.5h-11zM5 4.75h.01M5 11.25h.01" />
  </svg>
);
export const Pause = () => (
  <svg {...base}>
    <path d="M5.5 3v10M10.5 3v10" />
  </svg>
);
export const Play = () => (
  <svg {...base}>
    <path d="M4.5 2.5 13 8l-8.5 5.5z" />
  </svg>
);
// What was done about another lab's finding (review-row.tsx), as the Mac's
// marks: a ticked circle, a speech bubble with a mark, a person, an empty circle.
export const CircleCheck = () => (
  <svg {...base}>
    <circle cx="8" cy="8" r="6.2" />
    <path d="m5.4 8.2 1.8 1.8 3.5-3.6" />
  </svg>
);
export const BubbleWarning = () => (
  <svg {...base}>
    <path d="M2.5 3.5h11v7.5H8l-3 2.5V11H2.5z" />
    <path d="M8 5.3v2.6M8 9.4v.1" />
  </svg>
);
export const CircleUser = () => (
  <svg {...base}>
    <circle cx="8" cy="8" r="6.2" />
    <circle cx="8" cy="6.6" r="1.9" />
    <path d="M4.4 12.4c.8-1.4 2.1-2.1 3.6-2.1s2.8.7 3.6 2.1" />
  </svg>
);
export const Circle = () => (
  <svg {...base}>
    <circle cx="8" cy="8" r="6.2" />
  </svg>
);
// A Plan first plan's card (SF Symbols' list.bullet.clipboard).
export const Clipboard = () => (
  <svg {...base}>
    <path d="M5.5 2.5H3.5v12h9v-12h-2M6 1.5h4v2H6zM6 7h4.5M6 9.5h4.5M6 12h4.5" />
  </svg>
);
// The review board's tools and its button in a thread's header
// (SF Symbols' highlighter, mappin, rectangle.on.rectangle).
export const Highlighter = () => (
  <svg {...base}>
    <path d="m9.5 2.5 4 4-5.5 5.5H5.5V9.5zM5.5 12 3.5 14H2l.5-2.5M8 4l4 4" />
  </svg>
);
export const Pin = () => (
  <svg {...base}>
    <circle cx="8" cy="5.5" r="3" />
    <path d="M8 8.5v6" />
  </svg>
);
export const Boards = () => (
  <svg {...base}>
    <rect x="4.5" y="2" width="9.5" height="8" rx="1.5" />
    <path d="M2 5.5v7.5c0 .6.4 1 1 1h8" />
  </svg>
);
export const StopFill = () => (
  <svg {...base} fill="currentColor" stroke="none">
    <rect x="3.5" y="3.5" width="9" height="9" rx="1.5" />
  </svg>
);
export const Note = () => (
  <svg {...base}>
    <path d="M6 12V3l7-1.5v9" />
    <circle cx="4.5" cy="12" r="1.6" />
    <circle cx="11.5" cy="10.5" r="1.6" />
  </svg>
);
// Desktop transcript work-line and code-block icons (desktop/gpui/src/rows/parts.rs).
export const Hammer = () => (
  <svg {...base} viewBox="0 0 24 24" strokeWidth={1.9}>
    <path d="m15 12-8.373 8.373a1 1 0 1 1-3-3L12 9" />
    <path d="m18 15 4-4" />
    <path d="m21.5 11.5-1.914-1.914A2 2 0 0 1 19 8.172V7l-2.26-2.26a6 6 0 0 0-4.202-1.756L9 2.96l.92.82A6.18 6.18 0 0 1 12 8.4V10l2 2h1.172a2 2 0 0 1 1.414.586L18.5 14.5" />
  </svg>
);
export const Terminal = () => (
  <svg {...base} viewBox="0 0 24 24" strokeWidth={1.9}>
    <polyline points="4 17 10 11 4 5" />
    <line x1="12" x2="20" y1="19" y2="19" />
  </svg>
);
export const FileText = () => (
  <svg {...base} viewBox="0 0 24 24" strokeWidth={1.9}>
    <path d="M15 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V7Z" />
    <path d="M14 2v4a2 2 0 0 0 2 2h4" />
    <path d="M10 9H8" />
    <path d="M16 13H8" />
    <path d="M16 17H8" />
  </svg>
);
export const PencilLine = () => (
  <svg {...base} viewBox="0 0 24 24" strokeWidth={1.9}>
    <path d="M12 20h9" />
    <path d="M16.376 3.622a1 1 0 0 1 3.002 3.002L7.368 18.635a2 2 0 0 1-.855.506l-2.872.838a.5.5 0 0 1-.62-.62l.838-2.872a2 2 0 0 1 .506-.854z" />
  </svg>
);
export const Wrench = () => (
  <svg {...base} viewBox="0 0 24 24" strokeWidth={1.9}>
    <path d="M14.7 6.3a1 1 0 0 0 0 1.4l1.6 1.6a1 1 0 0 0 1.4 0l3.106-3.105c.32-.322.863-.22.983.218a6 6 0 0 1-8.259 7.057l-7.91 7.91a1 1 0 0 1-2.999-3l7.91-7.91a6 6 0 0 1 7.057-8.259c.438.12.54.662.219.984z" />
  </svg>
);
export const PawPrint = () => (
  <svg {...base} viewBox="0 0 24 24" strokeWidth={1.9}>
    <circle cx="11" cy="4" r="2" />
    <circle cx="18" cy="8" r="2" />
    <circle cx="20" cy="16" r="2" />
    <path d="M9 10a5 5 0 0 1 5 5v3.5a3.5 3.5 0 0 1-6.84 1.045Q6.52 17.48 4.46 16.84A3.5 3.5 0 0 1 5.5 10Z" />
  </svg>
);
export const Copy = () => (
  <svg {...base} viewBox="0 0 24 24" strokeWidth={1.9}>
    <rect width="14" height="14" x="8" y="8" rx="2" ry="2" />
    <path d="M4 16c-1.1 0-2-.9-2-2V4c0-1.1.9-2 2-2h10c1.1 0 2 .9 2 2" />
  </svg>
);
// Save as task on a done card's follow-up: the Mac's SF Symbol "checklist".
export const Checklist = () => (
  <svg {...base} viewBox="0 0 20 20">
    <path d="M2.5 4.5l1.5 1.5 2.5-3M2.5 11l1.5 1.5 2.5-3" />
    <path d="M9.5 5h8M9.5 11.5h8M3 16.5h14.5" />
  </svg>
);
// A Done card follow-up's Start it in a new thread: "plus.rectangle".
export const PlusRect = () => (
  <svg {...base}>
    <rect x="2" y="3" width="12" height="10" rx="2" />
    <path d="M8 5.6v4.8M5.6 8h4.8" />
  </svg>
);
// Its Ask what this means: "questionmark.circle".
export const Question = () => (
  <svg {...base}>
    <circle cx="8" cy="8" r="6.2" />
    <path d="M6.2 6.3a1.9 1.9 0 1 1 2.6 1.7c-.5.3-.8.6-.8 1.2" />
    <path d="M8 11.4v.1" />
  </svg>
);
// The icons of Threadbear's own notes (note-pill.tsx), as the Mac's SF Symbols.
// A schedule: "calendar.badge.clock".
export const CalendarClock = () => (
  <svg {...base}>
    <path d="M13.5 7.2V3.5h-11v10h4.8M2.5 6.5h11M5.2 2v2.6M10.8 2v2.6" />
    <circle cx="11.6" cy="11.6" r="2.9" />
    <path d="M11.6 10.3v1.4l.9.6" />
  </svg>
);
// A login: "key".
export const Key = () => (
  <svg {...base}>
    <circle cx="5" cy="11" r="2.9" />
    <path d="M7.1 8.9 13.6 2.4M11.4 4.6l1.8 1.8M9.7 6.3l1.3 1.3" />
  </svg>
);
// A model change: "cpu".
export const Cpu = () => (
  <svg {...base}>
    <rect x="3.6" y="3.6" width="8.8" height="8.8" rx="1.2" />
    <rect x="6.2" y="6.2" width="3.6" height="3.6" />
    <path d="M6.2 1.5v2.1M9.8 1.5v2.1M6.2 12.4v2.1M9.8 12.4v2.1M1.5 6.2h2.1M1.5 9.8h2.1M12.4 6.2h2.1M12.4 9.8h2.1" />
  </svg>
);
// Anything else: "info.circle".
export const Info = () => (
  <svg {...base}>
    <circle cx="8" cy="8" r="6.2" />
    <path d="M8 7.2V11M8 4.9v.1" />
  </svg>
);
// A warning: "exclamationmark.triangle".
export const Warning = () => (
  <svg {...base}>
    <path d="M6.9 2.6 1.6 12.1A1.2 1.2 0 0 0 2.7 14h10.6a1.2 1.2 0 0 0 1.1-1.9L9.1 2.6a1.3 1.3 0 0 0-2.2 0z" />
    <path d="M8 6.2v3.2M8 11.6v.1" />
  </svg>
);
// Task activity marks (task-workspace.tsx): "flag", "calendar" and "tag".
export const Flag = () => (
  <svg {...base}>
    <path d="M3.5 14.5V2M3.5 2.5h8.5l-2 3 2 3H3.5" />
  </svg>
);
export const Calendar = () => (
  <svg {...base}>
    <path d="M2.5 3.5h11v10h-11zM2.5 6.5h11M5.2 2v2.6M10.8 2v2.6" />
  </svg>
);
export const Tag = () => (
  <svg {...base}>
    <path d="M2 2.5h5.5l6.5 6.5-5 5-6.5-6.5z" />
    <circle cx="5" cy="5.5" r=".8" />
  </svg>
);
// An agent's logo, as the Mac's provider marks (desktop/gpui/src/icons.rs
// provider_mark): filled, 24 units square. undefined for one it has none of.
const LOGOS: Record<string, string> = {
  claude: 'M13.827 3.52h3.603L24 20h-3.603l-6.57-16.48zm-7.258 0h3.767L16.906 20h-3.674l-1.343-3.461H5.017l-1.344 3.46H0L6.57 3.522zm4.132 9.959L8.453 7.687 6.205 13.48H10.7z',
  codex: 'M8.086.457a6.105 6.105 0 013.046-.415c1.333.153 2.521.72 3.564 1.7a.117.117 0 00.107.029c1.408-.346 2.762-.224 4.061.366l.063.03.154.076c1.357.703 2.33 1.77 2.918 3.198.278.679.418 1.388.421 2.126a5.655 5.655 0 01-.18 1.631.167.167 0 00.04.155 5.982 5.982 0 011.578 2.891c.385 1.901-.01 3.615-1.183 5.14l-.182.22a6.063 6.063 0 01-2.934 1.851.162.162 0 00-.108.102c-.255.736-.511 1.364-.987 1.992-1.199 1.582-2.962 2.462-4.948 2.451-1.583-.008-2.986-.587-4.21-1.736a.145.145 0 00-.14-.032c-.518.167-1.04.191-1.604.185a5.924 5.924 0 01-2.595-.622 6.058 6.058 0 01-2.146-1.781c-.203-.269-.404-.522-.551-.821a7.74 7.74 0 01-.495-1.283 6.11 6.11 0 01-.017-3.064.166.166 0 00.008-.074.115.115 0 00-.037-.064 5.958 5.958 0 01-1.38-2.202 5.196 5.196 0 01-.333-1.589 6.915 6.915 0 01.188-2.132c.45-1.484 1.309-2.648 2.577-3.493.282-.188.55-.334.802-.438.286-.12.573-.22.861-.304a.129.129 0 00.087-.087A6.016 6.016 0 015.635 2.31C6.315 1.464 7.132.846 8.086.457zm-.804 7.85a.848.848 0 00-1.473.842l1.694 2.965-1.688 2.848a.849.849 0 001.46.864l1.94-3.272a.849.849 0 00.007-.854l-1.94-3.393zm5.446 6.24a.849.849 0 000 1.695h4.848a.849.849 0 000-1.696h-4.848z',
  antigravity: 'M20.616 10.835a14.147 14.147 0 01-4.45-3.001 14.111 14.111 0 01-3.678-6.452.503.503 0 00-.975 0 14.134 14.134 0 01-3.679 6.452 14.155 14.155 0 01-4.45 3.001c-.65.28-1.318.505-2.002.678a.502.502 0 000 .975c.684.172 1.35.397 2.002.677a14.147 14.147 0 014.45 3.001 14.112 14.112 0 013.679 6.453.502.502 0 00.975 0c.172-.685.397-1.351.677-2.003a14.145 14.145 0 013.001-4.45 14.113 14.113 0 016.453-3.678.503.503 0 000-.975 13.245 13.245 0 01-2.003-.678z',
  grok: 'M9.27 15.29l7.978-5.897c.391-.29.95-.177 1.137.272.98 2.369.542 5.215-1.41 7.169-1.951 1.954-4.667 2.382-7.149 1.406l-2.711 1.257c3.889 2.661 8.611 2.003 11.562-.953 2.341-2.344 3.066-5.539 2.388-8.42l.006.007c-.983-4.232.242-5.924 2.75-9.383.06-.082.12-.164.179-.248l-3.301 3.305v-.01L9.267 15.292M7.623 16.723c-2.792-2.67-2.31-6.801.071-9.184 1.761-1.763 4.647-2.483 7.166-1.425l2.705-1.25a7.808 7.808 0 00-1.829-1A8.975 8.975 0 005.984 5.83c-2.533 2.536-3.33 6.436-1.962 9.764 1.022 2.487-.653 4.246-2.34 6.022-.599.63-1.199 1.259-1.682 1.925l7.62-6.815',
};
export const ProviderMark = ({ provider }: { provider: string }) =>
  LOGOS[provider] ? (
    <svg viewBox="0 0 24 24" fill="currentColor" fillRule="evenodd" aria-hidden>
      <path d={LOGOS[provider]} />
    </svg>
  ) : null;

// Lucide's bookmark: a saved message.
export const Bookmark = () => (
  <svg {...base} viewBox="0 0 24 24" strokeWidth={1.9}>
    <path d="M17 3a2 2 0 0 1 2 2v15a1 1 0 0 1-1.496.868l-4.512-2.578a2 2 0 0 0-1.984 0l-4.512 2.578A1 1 0 0 1 5 20V5a2 2 0 0 1 2-2z" />
  </svg>
);
// Lucide's shield-alert: held read-only after an email or outside content.
export const ShieldAlert = () => (
  <svg {...base} viewBox="0 0 24 24" strokeWidth={1.9}>
    <path d="M20 13c0 5-3.5 7.5-7.66 8.95a1 1 0 0 1-.67-.01C7.5 20.5 4 18 4 13V6a1 1 0 0 1 1-1c2 0 4.5-1.2 6.24-2.72a1.17 1.17 0 0 1 1.52 0C14.51 3.81 17 5 19 5a1 1 0 0 1 1 1z" />
    <path d="M12 8v4M12 16h.01" />
  </svg>
);
// Lucide's mail: a schedule's message to the thread (note-card.ts
// `scheduleView`), the Mac's envelope.
export const Envelope = () => (
  <svg {...base} viewBox="0 0 24 24" strokeWidth={1.9}>
    <rect width="20" height="16" x="2" y="4" rx="2" />
    <path d="m22 7-8.97 5.7a1.94 1.94 0 0 1-2.06 0L2 7" />
  </svg>
);
// Lucide's lock-open: that hold was lifted.
export const LockOpen = () => (
  <svg {...base} viewBox="0 0 24 24" strokeWidth={1.9}>
    <rect width="18" height="11" x="3" y="11" rx="2" ry="2" />
    <path d="M7 11V7a5 5 0 0 1 9.9-1" />
  </svg>
);
// Saved views (view-top.tsx): Edit's speech bubble (bubble.left), and the
// fields that had no icon here yet: a list (tray), who added it (sparkle),
// its type (ladybug), and Delete (trash).
export const Bubble = () => (
  <svg {...base}>
    <path d="M2.5 3h11v7.5H7l-3 2.5v-2.5H2.5z" />
  </svg>
);
export const Tray = () => (
  <svg {...base}>
    <path d="M2 9.5 4 3h8l2 6.5v4H2zM2 9.5h3.5l1 1.5h3l1-1.5H14" />
  </svg>
);
export const Sparkle = () => (
  <svg {...base}>
    <path d="M8 2c.4 3.2 2.8 5.6 6 6-3.2.4-5.6 2.8-6 6-.4-3.2-2.8-5.6-6-6 3.2-.4 5.6-2.8 6-6z" />
  </svg>
);
export const Bug = () => (
  <svg {...base}>
    <ellipse cx="8" cy="9.5" rx="3.6" ry="4.3" />
    <path d="M8 5.2v8.6M5.6 4.2 4.5 2.8M10.4 4.2l1.1-1.4M4.4 8.5H2.5M11.6 8.5h1.9M4.6 11.6l-1.6 1M11.4 11.6l1.6 1" />
  </svg>
);
export const Trash = () => (
  <svg {...base}>
    <path d="M2.5 4h11M6 4V2.5h4V4M4 4l.7 9.5h6.6L12 4M6.6 6.5v4.5M9.4 6.5v4.5" />
  </svg>
);

// Slack's four pairs of strokes in its own colours, as the Mac draws them.
export const Slack = () => (
  <svg viewBox="0 0 20 20" aria-hidden="true" stroke="none">
    <g fill="#36c5f0"><rect x="0.5" y="5.5" width="9" height="4" rx="2" /><rect x="5.5" y="0.5" width="4" height="4" rx="2" /></g>
    <g fill="#2eb67d"><rect x="10.5" y="0.5" width="4" height="9" rx="2" /><rect x="15.5" y="5.5" width="4" height="4" rx="2" /></g>
    <g fill="#ecb22e"><rect x="10.5" y="10.5" width="9" height="4" rx="2" /><rect x="10.5" y="15.5" width="4" height="4" rx="2" /></g>
    <g fill="#e01e5a"><rect x="5.5" y="10.5" width="4" height="9" rx="2" /><rect x="0.5" y="10.5" width="4" height="4" rx="2" /></g>
  </svg>
);
