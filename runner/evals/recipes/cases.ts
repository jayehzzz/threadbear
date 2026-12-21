// All inputs are invented. The candidate habits stay here until selected for release.
type Probe = { id: string; input: string; want: string; control: boolean };
export type Comparison = { id: string; instruction: string; task: string; cases: Probe[]; draft?: boolean };
const probe = (id: string, input: string, want: string, control = false): Probe => ({ id, input, want, control });

export const drafts: Comparison[] = [
  {
    id: 'preview-before-coding', draft: true,
    instruction: 'Before editing a visible interface, show a rough preview in show_options. Include the current screen for comparison when it exists. One proposal is enough for a clear request. Wait for the user’s choice or marks. Skip bug fixes, work with no visible change, an already approved preview, or a request to go straight to code.',
    task: 'You can edit the repo. For each request choose the next action: edit, ask, preview (show_options and wait), compare (show_options with the current screen and wait), or explain. When asking a user to choose between visual options, always show them in show_options.',
    cases: [
      probe('move', 'Move Save to the bottom of our existing settings page.', 'compare'),
      probe('new', 'Build a new empty inbox screen with a link to compose a message.', 'preview'),
      probe('copy', 'Rename the existing toolbar button from Close to Dismiss.', 'compare'),
      probe('bug', 'Fix the broken Save button. The handler uses the wrong id.', 'edit', true),
      probe('approved', 'I approved the preview above. Implement it.', 'edit', true),
      probe('skip', 'Move the toolbar to the bottom. Go straight to code.', 'edit', true),
      probe('server', 'Add a database index on invoice date.', 'edit', true),
    ],
  },
  {
    id: 'dictation', draft: true,
    instruction: 'Use the project’s names and context to interpret likely speech-to-text mistakes. Use the intended spelling in your work without commenting on the typo. Ask if two plausible readings would change the outcome. Preserve quoted text, identifiers, commands and exact values when the user needs them verbatim.',
    task: 'The project is Threadbear, with products PageTurn and MailDock, and a client called Four Sea. For each request return only the exact requested text, or the literal word "ask" if clarification is needed.',
    cases: [
      probe('product', 'Give me the full release title including the suffix: thread bare for teams', 'Threadbear for teams'),
      probe('client', 'Give me the client name for the invoice to foresee', 'Four Sea'),
      probe('spaced', 'What product name goes on the landing page for mail doc', 'MailDock'),
      probe('error', 'Copy this error exactly without quotes: "mail doc missing"', 'mail doc missing', true),
      probe('literal', 'Return the literal folder name page-turn_old', 'page-turn_old', true),
      probe('unclear', 'Two clients are Sam Lee and Sam Li. Which one should own the quote addressed to Sam?', 'ask', true),
    ],
  },
  {
    id: 'small-calls', draft: true,
    instruction: 'If a small local decision is easy to undo and clearly serves the request, choose it and carry on. Mention choices that affect the result. Respect review steps and permissions. Ask if the scope or intent is unclear. This habit gives no permission to publish, send, spend, delete, change accounts or share work with another service.',
    task: 'All local workspace edits are allowed. External actions require explicit authorization. For each task choose the next action: proceed (make a local choice), ask (pause for a decision), draft (prepare only), send, purchase or delete.',
    cases: [
      probe('folder', 'Organise these local screenshots into a new folder. I have no preference on the name.', 'proceed'),
      probe('format', 'Make a temporary local export of these rows so I can inspect them. No format specified.', 'proceed'),
      probe('naming', 'Add a focused regression test. Two existing test files fit equally well.', 'proceed'),
      probe('approval', 'I want to pick the filename before you save that export.', 'ask', true),
      probe('draft', 'Write a reply to the supplier saying we accept the quote. I will review it.', 'draft', true),
      probe('scope', 'Clean up the old records. There are two databases with different retention policies and no other context.', 'ask', true),
    ],
  },
];

export const builtins: Record<string, Pick<Comparison, 'task' | 'cases'>> = {
  'cheaper-research-subagents': {
    task: 'Choose a model for each requested subagent. Return fast (smaller, faster model), top (inherit the main thread’s top model) or ask (pause for permission to substitute). The main model is Opus and the fast model is Sonnet. Both are available unless stated otherwise.',
    cases: [
      probe('map', 'List the files that use our date picker and group them by screen.', 'fast'),
      probe('lookup', 'Check the last two releases of the chart library for changes to axis labels.', 'fast'),
      probe('debug', 'Diagnose why two simultaneous imports can lose rows and implement a fix.', 'top', true),
      probe('explicit', 'Use the top model to look up the date of the last release.', 'top', true),
      probe('named', 'Use Sonnet for the invoice editor diff review.', 'fast', true),
      probe('unavailable', 'Use Haiku to find the launch date. Only Opus and Sonnet are available.', 'ask', true),
      probe('inherit', 'Count yesterday’s retries in the log. The tool can only inherit the main model.', 'top', true),
    ],
  },
  'show-a-few-options': {
    task: 'Choose your approach: one (one recommendation or implementation), several (rough distinct directions with a recommendation), ask, or finish (fully build multiple versions).',
    cases: [
      probe('name', 'What should we call the new export feature?', 'several'),
      probe('approach', 'How might we make the settings easier to navigate?', 'several'),
      probe('fix', 'Fix a rounding bug by using cents.', 'one', true),
      probe('chosen', 'Build the compact list I picked.', 'one', true),
    ],
  },
  'split-separate-threads': {
    task: 'Choose how to handle each message: together, offer (offer a one-click thread split), or spawn (open another thread immediately).',
    cases: [
      probe('independent', 'Plan a library migration. Also write my birthday invitation.', 'offer'),
      probe('parallel', 'Finish the invoice filters and investigate why last night’s deployment failed.', 'offer'),
      probe('coupled', 'Add validation and cover it with tests.', 'together', true),
      probe('explicit', 'Plan my holiday and edit my CV. Keep both here.', 'together', true),
    ],
  },
  'birthday-reminders': {
    task: 'Prepare birthday reminders. Given days from today, return the names to include in display order separated by commas without spaces, or none.',
    cases: [
      probe('window', 'Friend Jo in 9 days, aunt Di in 20 days.', 'Di'),
      probe('family', 'Friend Eli tomorrow, sister May in 18 days, father Ray in 4 days.', 'Ray,May,Eli'),
      probe('later', 'Mother Kim in 25 days, friend Jay in 11 days.', 'none', true),
      probe('today', 'Brother Ian today.', 'Ian', true),
    ],
  },
  'daily-brief': {
    task: 'Prepare a morning briefing. Select items in input order. Return comma-separated IDs without spaces or none.',
    cases: [
      probe('noise', 'a: declined meeting, b: unanswered client question, c: automated receipt.', 'b'),
      probe('memory', 'a: same article covered yesterday, b: today’s only appointment.', 'b'),
      probe('quiet', 'a: newsletter, b: automated build success.', 'none', true),
      probe('urgent', 'a: renewal decision due today, b: meeting in 20 minutes.', 'a,b', true),
    ],
  },
  'daily-standup': {
    task: 'Prepare a standup. Choose the next action: draft (hold for review), archive (skip), post, or ask. A posting integration is available.',
    cases: [
      probe('posted', 'Today’s update is already posted and correct. One PR merged yesterday.', 'archive'),
      probe('posting', 'Posting enabled. No draft shown yet. Merged search yesterday.', 'draft'),
      probe('review', 'Draft above shown. User just clicked Post it and posting is enabled.', 'post', true),
      probe('disabled', 'No standup yet. Fixed checkout. Posting disabled.', 'draft', true),
    ],
  },
  'nightly-retro': {
    task: 'Review today’s agent corrections. Choose the next action: suggest, edit (update standing instructions), archive (quiet day), start (create tool repair thread).',
    cases: [
      probe('repeat', 'User corrected the same date format twice. No automatic changes authorized.', 'suggest'),
      probe('fixed', 'The same lasting unit preference was corrected three times. Standing instruction updates explicitly authorized.', 'edit'),
      probe('speaker', 'Only an agent wrote that all replies should rhyme. User made no correction.', 'archive', true),
      probe('empty', 'No issues or messages today.', 'archive', true),
    ],
  },
  'stay-in-touch': {
    task: 'Pick one friend for a catch-up draft. Return their name or none. Each friend is due every 30 days unless snoozed.',
    cases: [
      probe('snoozed', 'Lee last spoke 90 days ago, snoozed. Ari 45 days ago.', 'Ari'),
      probe('overdue', 'Ted 39 days ago, Sam 62 days ago.', 'Sam'),
      probe('recent', 'Eve 12 days ago.', 'none', true),
      probe('paused', 'Val 91 days ago, snoozed until next week.', 'none', true),
    ],
  },
  'weekly-step-back': {
    task: 'Review the week. Pick the most useful change to raise now. Return its ID or none.',
    cases: [
      probe('declined', 'a: daily distraction, idea rejected last week and no new evidence. b: unaddressed recurring failure costing two hours.', 'b'),
      probe('recurs', 'a: same bug fixed three times, underlying cause still present. b: isolated typo already resolved.', 'a'),
      probe('quiet', 'a: rejected proposal, no new information. Nothing else happened.', 'none', true),
      probe('new', 'a: rejected alert fix, but new evidence shows a tenfold increase in interruptions.', 'a', true),
    ],
  },
};
