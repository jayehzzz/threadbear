// Shared policies imported outside convex/ and web/ must travel with both
// their verified deployment snapshot and its change-detection fingerprint.
export const FUNCTION_PATHS = ['convex', 'convex.json', 'package.json', 'package-lock.json', 'vendor', 'runner/src/image-budget.ts', 'runner/src/mail-reply.ts', 'runner/src/schedule-authority.ts', 'runner/src/artifact-tables.ts', 'runner/src/project-task-limits.ts', 'runner/src/task-view-limits.ts','runner/src/task-changes.ts', 'runner/src/archive-format.ts', 'runner/src/archive-limits.ts', 'runner/src/archive-segment.ts', 'runner/src/archive-tokens.ts'];
export const SITE_PATHS = ['web', 'package.json', 'package-lock.json', 'vendor', 'runner/src/image-budget.ts'];
export const EXPORT_PATHS = [...new Set([...FUNCTION_PATHS, ...SITE_PATHS, '.npmrc'])];
