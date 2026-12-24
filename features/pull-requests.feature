Feature: Pull requests open beside the thread
  As someone deciding on other people's pull requests
  I want a PR link to open beside the thread with its checks, diff and buttons
  So I can decide and act without going out to the browser

  # docs/protocol/panels.md, "Pull requests". The GPUI app only: the Swift
  # app is frozen and opens PR links in the browser.

  Background:
    Given the app is connected to a runner with the demo threads
    And I open the thread "Make uploads resume after a crash"

  @pane.prs
  Scenario: A PR link opens as a tab with what decides it
    When I follow the PR link "https://github.com/acme/app/pull/72/files" in the thread
    Then the pane shows the PR "Fewer approvals when a fork brings in a release"
    And the PR's status reads "Open"
    And the PR's checks read "1 of 2 passed" with "Windows failed"
    And the PR's activity includes "Thanks, looking now."

  # Activity, people first and bots folded (desktop/core/src/pr_activity.rs;
  # Mike picked it from three mockups, 21 Dec 2026). Who is a bot is
  # GitHub's, from the runner's `bot`. The demo PR's bots are made up.
  @pane.prs
  Scenario: A bot's comment is one line until it's clicked
    When I follow the PR link "https://github.com/acme/app/pull/72" in the thread
    Then the PR's activity has "deploy-bot" folded to "Preview is ready"
    When I press the PR's button "Show deploy-bot's comment"
    Then the PR's activity has "deploy-bot" open

  @pane.prs
  Scenario: A bot's run of the same kind of entry folds to one row
    When I follow the PR link "https://github.com/acme/app/pull/72" in the thread
    Then the PR's activity folds 4 entries by "review-bot" into one row
    When I press the PR's button "Show review-bot's 4 reviews"
    Then the PR's activity shows the 4 entries by "review-bot" a line each

  @pane.prs
  Scenario: A person's comment shows in full among the bots
    When I follow the PR link "https://github.com/acme/app/pull/72" in the thread
    Then the PR's activity has "sam-acme" in full
    And the PR's activity includes "Thanks, looking now."

  @pane.prs
  Scenario: A details block in the description is shut until it's clicked
    When I follow the PR link "https://github.com/acme/app/pull/72" in the thread
    Then the PR's "How I tested it" is shut
    When I press the PR's button "Show How I tested it"
    Then the PR's "How I tested it" is open

  # desktop/core/src/pr_pictures.rs. Pending: the demo runner has no
  # GitHub to fetch from; its rules are unit tests there.
  @pane.prs @gpui-pending
  Scenario: A PR's screenshots show, and only GitHub's own pictures are fetched
    Given the PR's description has a table of pictures on GitHub and an <img> tag dropped into a comment
    And a picture from another site
    When I follow the PR link "https://github.com/acme/app/pull/72" in the thread
    Then the pane shows each GitHub picture in its place
    And nothing is fetched from the other site

  # Settings > General > Panels > Open pull requests in the pane.
  @pane.prs @gpui-pending
  Scenario: With PR tabs off, a PR link opens like any other web link
    Given "Open pull requests in the pane" is off in Settings
    When I follow the PR link "https://github.com/acme/app/pull/72/files" in the thread
    Then the pane shows no PR tab
    And the link opens where a web link opens

  # The reply box at the foot of the panel (Mike's pick, 22 Dec 2026), one
  # line until it's used.
  @pane.prs
  Scenario: Quoting a comment opens the reply box, and the reply goes on the PR
    When I follow the PR link "https://github.com/acme/app/pull/72" in the thread
    Then the PR's reply box is folded
    When I quote the PR comment by "sam-acme"
    Then the PR's reply box is open, replying to "sam-acme"
    And the PR's reply box has "> Good catch from the bot:"
    When I type "Works for me." in the PR's reply box
    And I comment on the PR
    Then the PR's comment waits with Undo
    And the PR's activity includes "Works for me."

  @pane.prs
  Scenario: Undo takes a comment back before it's sent
    When I follow the PR link "https://github.com/acme/app/pull/72" in the thread
    And I type "Not yet." in the PR's reply box
    And I comment on the PR
    And I undo the PR comment
    Then the PR's reply box has "Not yet."
    And the PR's activity doesn't include "Not yet."

  @pane.prs
  Scenario: A comment GitHub refuses comes back to the box
    When I follow the PR link "https://github.com/acme/app/pull/72" in the thread
    And I type "This will fail" in the PR's reply box
    And I comment on the PR
    Then the PR shows the error "GitHub said no."
    And the PR's reply box has "This will fail"

  # The draft is the user's to edit: a gap in it is asked about before it
  # goes, and Undo draft puts back what they'd typed.
  @pane.prs
  Scenario: Draft reply fills the box with a gap to fill in, and Undo puts my words back
    When I follow the PR link "https://github.com/acme/app/pull/72" in the thread
    And I type "ye fine" in the PR's reply box
    And I draft a reply on the PR
    Then the PR's reply box has "[say whether you tried it]"
    And the PR's reply box has 1 gap to fill in
    When I comment on the PR
    Then the PR's reply box asks about the gap
    When I undo the PR draft
    Then the PR's reply box has "ye fine"

  @pane.prs
  Scenario: Activity can go newest first
    When I follow the PR link "https://github.com/acme/app/pull/72" in the thread
    Then the PR's activity starts with "deploy-bot"
    When I press the PR's button "Sort: Oldest first"
    And I choose "Newest first" from the PR's open menu
    Then the PR's activity starts with "mikecann"

  # Comments left on lines of code (GitHub's review threads), in time order
  # among the rest (Mike, 23 Dec 2026): desktop/core/src/pr_code.rs. A bot's,
  # and any that's resolved, is one line until it's clicked.
  @pane.prs
  Scenario: A comment on a line of code shows with its code and replies
    When I follow the PR link "https://github.com/acme/app/pull/72" in the thread
    Then the PR's activity has "priya" on "swift-changes.ts:43" with 4 lines of code and 1 reply
    And the PR's activity folds 2 entries by "review-bot" into one row
    And the PR's activity has "review-bot" folded to "swift-changes.ts:43 · A fork's own desktop/ files count too. Check the folder is the repo's before you call it ported."

  @pane.prs
  Scenario: A reply on a line of code goes under it
    When I follow the PR link "https://github.com/acme/app/pull/72" in the thread
    And I press the PR's button "Reply to priya on swift-changes.ts:43, in the box below"
    Then the PR's reply box is open, replying to "sam-acme"
    And the PR's reply box is going on "swift-changes.ts:43"
    When I type "Yes please." in the PR's reply box
    And I comment on the PR
    Then the PR's comment waits with Undo
    And the PR's activity includes "Yes please."
    And the PR's activity has "priya" on "swift-changes.ts:43" with 4 lines of code and 2 replies

  @pane.prs
  Scenario: Quoting someone else doesn't move a reply off its line
    When I follow the PR link "https://github.com/acme/app/pull/72" in the thread
    And I press the PR's button "Reply to priya on swift-changes.ts:43, in the box below"
    And I type "As said:" in the PR's reply box
    And I quote the PR comment by "mikecann"
    Then the PR's reply box has "> Thanks, looking now."
    And the PR's reply box is going on "swift-changes.ts:43"

  @pane.prs
  Scenario: A picture can't go with a reply on a line of code
    When I follow the PR link "https://github.com/acme/app/pull/72" in the thread
    And I press the PR's button "Reply to priya on swift-changes.ts:43, in the box below"
    And I add a picture to the PR's reply box
    Then the PR's reply box says "not on a line of code"
    And the PR's reply box has 0 pictures

  @pane.prs
  Scenario: Resolving a comment on code folds it to a line
    When I follow the PR link "https://github.com/acme/app/pull/72" in the thread
    And I press the PR's button "Mark this resolved on GitHub (swift-changes.ts:43)"
    Then the PR comment on code by "priya" is resolved
    When I open the PR's folded comment on code by "priya"
    And I press the PR's button "Open this again on GitHub (swift-changes.ts:43)"
    Then the PR comment on code by "priya" is unresolved

  # Two comments for two places are never made into one.
  @pane.prs
  Scenario: Undo on a comment keeps a reply typed for a line of code apart
    When I follow the PR link "https://github.com/acme/app/pull/72" in the thread
    And I type "For everyone." in the PR's reply box
    And I comment on the PR
    Then the PR's comment waits with Undo
    When I press the PR's button "Reply to priya on swift-changes.ts:43, in the box below"
    And I type "For this line." in the PR's reply box
    And I undo the PR comment
    Then the PR's reply box has "For everyone."
    And the PR's reply box is going on the PR
    And the PR's reply box keeps "For this line." to one side
    When I press the PR's button "Swap it with what's in the box, which is kept here"
    Then the PR's reply box has "For this line."
    And the PR's reply box is going on "swift-changes.ts:43"
    And the PR's reply box keeps "For everyone." to one side

  @pane.prs
  Scenario: Activity can be filtered, and Show all brings the rest back
    When I follow the PR link "https://github.com/acme/app/pull/72" in the thread
    And I press the PR's button "Filter"
    And I choose "Unresolved on code (2)" from the PR's open menu
    Then the PR's activity shows 2 rows
    When I press the PR's button "Show every comment and review again"
    Then the PR's activity has "deploy-bot" folded to "Preview is ready"

  @pane.prs
  Scenario: Reacting to a comment, and editing my own
    When I follow the PR link "https://github.com/acme/app/pull/72" in the thread
    And I react to the PR comment by "sam-acme" with "THUMBS_UP"
    Then the PR comment by "sam-acme" has my "THUMBS_UP"
    When I edit the PR comment by "mikecann" to "Thanks, looked."
    Then the PR's activity includes "Thanks, looked."

  @pane.prs
  Scenario: A picture goes with the comment
    When I follow the PR link "https://github.com/acme/app/pull/72" in the thread
    And I type "Here it is." in the PR's reply box
    And I add a picture to the PR's reply box
    Then the PR's reply box has 1 picture
    When I comment on the PR
    Then the PR's comment waits with Undo
    And the PR's activity includes "user-attachments/assets/mock-1"

  @pane.prs @old-gh
  Scenario: A gh too old for pictures says how to update it
    When I follow the PR link "https://github.com/acme/app/pull/72" in the thread
    And I add a picture to the PR's reply box
    Then the PR's reply box says "Pictures need GitHub's gh 2.99.0 or newer"
    And the PR's reply box has 0 pictures

  @pane.prs
  Scenario: An unsent comment is still there after a restart
    When I follow the PR link "https://github.com/acme/app/pull/72" in the thread
    And I type "Half a thought" in the PR's reply box
    Then the PR's unsent comment "Half a thought" is kept
    When the app opens again
    And I open the thread "Make uploads resume after a crash"
    And I follow the PR link "https://github.com/acme/app/pull/72" in the thread
    Then the PR's reply box has "Half a thought"

  # The app quit (or lost the runner) with a comment on its way to GitHub:
  # it's never offered again as if it hadn't gone.
  @pane.prs
  Scenario: A comment that did reach GitHub isn't left in the box to post twice
    Given my comment "Thanks, looking now." on "https://github.com/acme/app/pull/72" was on its way 31 minutes ago
    When I follow the PR link "https://github.com/acme/app/pull/72" in the thread
    Then the PR's reply box says "That comment did reach GitHub"
    And the PR's reply box is empty

  @pane.prs
  Scenario: A comment that may have reached GitHub asks before it goes again
    Given my comment "Is it up?" on "https://github.com/acme/app/pull/72" was on its way 1 minutes ago
    When I follow the PR link "https://github.com/acme/app/pull/72" in the thread
    Then the PR's reply box says "This may already be on GitHub"
    When I comment on the PR
    Then the PR's reply box has "Is it up?"
    When I comment on the PR
    Then the PR's comment waits with Undo

  @pane.prs
  Scenario: What came since I last looked is under a line
    Given I last looked at the PR "https://github.com/acme/app/pull/72" 90 minutes ago
    When I follow the PR link "https://github.com/acme/app/pull/72" in the thread
    Then the PR's new line is above "sam-acme"

  @pane.prs
  Scenario: The diff tab lists the changed files with syntax and word-diff highlights
    When I follow the PR link "https://github.com/acme/app/pull/72" in the thread
    And I press "Diff" in the PR tab
    Then the PR tab is on "Diff"
    And the PR lists the file "runner/src/swift-changes.ts"
    And the PR diff has syntax and word-diff highlights

  @pane.prs
  Scenario: Closing it shows at once, then the PR reads closed
    When I follow the PR link "https://github.com/acme/app/pull/72" in the thread
    And I press the PR's button "Closes the PR on GitHub"
    Then the PR's button "close" is busy
    And the PR's status reads "Closed"

  # A draft can't be merged until it's marked ready, so the tab has GitHub's
  # Ready for review where Merge would be (David Clark's fork, 25 Nov 2026).
  @pane.prs @draft-pr
  Scenario: A draft PR is marked ready for review from its tab, then reads open
    When I follow the PR link "https://github.com/acme/app/pull/72" in the thread
    Then the PR's status reads "Draft"
    When I press the PR's button "Marks the draft ready for review on GitHub, so it can be merged"
    Then the PR's button "ready" is busy
    And the PR's status reads "Open"

  # The wand of the PR's row in Highlights, where a PR is looked at too
  # (Mike looked for it there, 11 Dec 2026). One wand: both show the same.
  # The button says on or off and opens a menu, as Merge's does.
  @pane.prs @pr-row
  Scenario: Auto-fix is turned on from the PR's tab, and its Highlights row shows it
    When I follow the PR link "https://github.com/acme/app/pull/72" in the thread
    Then the PR's auto-fix is off
    When I press the PR's button "Auto-fix is off for this pull request. Click to have this thread fix its conflicts, failing CI and review comments as they come, or to change the default."
    Then the open menu offers "On for this pull request"
    When I choose "On for this pull request" from the PR's Auto-fix menu
    Then the PR's auto-fix is on
    And the PR's row in Highlights has its wand on

  # The default is the runner's (Settings > Code review > Pull requests),
  # set from the same menu.
  @pane.prs @pr-row
  Scenario: The Auto-fix menu sets whether pull requests a thread opens are fixed
    When I follow the PR link "https://github.com/acme/app/pull/72" in the thread
    Then the PR's auto-fix default is on
    When I choose "Off unless I turn it on" from the PR's Auto-fix menu
    Then the PR's auto-fix default is off
    And the PR's auto-fix is off
    When I choose "Choose repos…" from the PR's Auto-fix menu
    Then Settings shows "code-review"

  # Without a row for it in the thread's Highlights there'd be nowhere to
  # turn the wand off again once the tab is closed.
  @pane.prs
  Scenario: A PR the thread's Highlights doesn't list has no auto-fix button
    When I follow the PR link "https://github.com/acme/app/pull/72" in the thread
    Then the PR has no auto-fix button

  @pane.prs
  Scenario: A PR link in a reply shows whether it's open, and keeps up
    When a reply linking the PR "https://github.com/acme/app/pull/72" streams in
    Then the mark before the PR "https://github.com/acme/app/pull/72" says "Open"
    When I follow the PR link "https://github.com/acme/app/pull/72" in the thread
    And I press the PR's button "Closes the PR on GitHub"
    Then the mark before the PR "https://github.com/acme/app/pull/72" says "Closed"

  # A link that only names its PR is a pill with a tab in its state's colour,
  # its number and its title (Mike, 22 Dec 2026); one in a sentence stays a
  # link, as its words can't be swapped for a title.
  @pane.prs @pane.prpills
  Scenario: A PR a reply names is a pill with its number, title and state, and a click opens it
    When a reply linking the PR "https://github.com/acme/app/pull/72" streams in
    Then the thread has 1 PR pill named "Pull request #72 Fewer approvals when a fork brings in a release · Open"
    When I click the PR pill "Pull request #72 Fewer approvals when a fork brings in a release · Open"
    Then the pane shows the PR "Fewer approvals when a fork brings in a release"

  @pane.prs @pane.prpills
  Scenario Outline: A PR's pill says when it's a draft, merged or closed
    When a reply linking "PR <number>" to "https://github.com/acme/app/pull/<number>" streams in
    Then the thread has 1 PR pill named "Pull request #<number> <title> · <state>"

    Examples:
      | number | title                      | state  |
      | 73     | Tidy the imports           | Draft  |
      | 74     | Faster search              | Merged |
      | 75     | Bring back the old sidebar | Closed |

  @pane.prs @pane.prpills
  Scenario: A PR link that's part of a sentence stays a link
    When a reply linking "fixed in this one" to "https://github.com/acme/app/pull/72" streams in
    Then the mark before the PR "https://github.com/acme/app/pull/72" says "Open"
    And the thread has 0 PR pills named "Pull request #72 Fewer approvals when a fork brings in a release · Open"

  @pane.prs @pane.prpills
  Scenario: Open in Panel on a PR's pill opens its tab
    When a reply linking "#72" to "https://github.com/acme/app/pull/72" streams in
    And I choose "Open in Panel" from the menu of the link "#72"
    Then the pane shows the PR "Fewer approvals when a fork brings in a release"

  @pane.prs @pane.prpills
  Scenario: Drag a PR's pill into a draft
    When a reply linking the PR "https://github.com/acme/app/pull/72" streams in
    Then the thread has 1 PR pill named "Pull request #72 Fewer approvals when a fork brings in a release · Open"
    When I type "can you rebase " in the composer
    And I drag the PR pill "Pull request #72 Fewer approvals when a fork brings in a release · Open" into the composer
    Then the composer says "can you rebase [#72 Fewer approvals when a fork brings in a release](https://github.com/acme/app/pull/72) "
    And the composer's chips are "pr: #72 Fewer approvals when a fork brings in a release"

  @pane.prs @pane.prpills
  Scenario: The # menu has the title a PR's pill shows
    When a reply linking "#74" to "https://github.com/acme/app/pull/74" streams in
    Then the thread has 1 PR pill named "Pull request #74 Faster search · Merged"
    When I type "see #74" in the composer
    Then the thread picker lists "#74  Faster search"

  @pane.prs @pane.prpills
  Scenario: Drag a PR's link from a sentence into a draft
    When a reply linking "fixed in this one" to "https://github.com/acme/app/pull/72" streams in
    Then the PR "https://github.com/acme/app/pull/72" is being read
    When I drag the link "fixed in this one" onto the message box
    Then the composer's chips are "pr: #72 Fewer approvals when a fork brings in a release"

  @pane.prs
  Scenario: Resting the pointer on a PR link starts reading it before the click
    When a reply linking the PR "https://github.com/acme/app/pull/72" streams in, its turn still going
    Then the PR "https://github.com/acme/app/pull/72" isn't read yet
    When I rest the pointer on the reply's link "#72"
    Then the PR "https://github.com/acme/app/pull/72" is being read

  @pane.prs
  Scenario: The PRs a turn's reply links to are read as it ends
    When a reply linking the PR "https://github.com/acme/app/pull/72" streams in
    Then the PR "https://github.com/acme/app/pull/72" is being read

  @pane.prs
  Scenario: The PRs a thread's last messages link to are read as it shows
    When a reply linking the PR "https://github.com/acme/app/pull/72" streams in, its turn still going
    And I open the thread "Draft the release notes for 0.4"
    And I open the thread "Make uploads resume after a crash"
    Then the PR "https://github.com/acme/app/pull/72" is being read

  @pane.prs @slow-pr-files
  Scenario: A PR shows before its changes are read
    When I follow the PR link "https://github.com/acme/app/pull/72" in the thread
    Then the PR's status reads "Open"
    And the PR's changes are still being read
    And the PR lists the file "runner/src/swift-changes.ts"

  @pane.prs
  Scenario: Open in Panel on a PR link opens its tab, not GitHub's page
    When a reply linking "the fix" to "https://github.com/acme/app/pull/72" streams in
    And I choose "Open in Panel" from the menu of the link "the fix"
    Then the pane shows the PR "Fewer approvals when a fork brings in a release"

  @pane.prs
  Scenario: A PR opens as a normal panel that follows its thread unless moved
    When I follow the PR link "https://github.com/acme/app/pull/72" in the thread
    Then the PR "https://github.com/acme/app/pull/72" is open as a normal panel beside Highlights
    When I press the PR's button "Approve it, or ask for changes"
    Then the open menu offers "Approve"
    When I open the thread "Draft the release notes for 0.4"
    Then no PR panel is open
    When I open the thread "Make uploads resume after a crash"
    Then the PR "https://github.com/acme/app/pull/72" is open as a normal panel beside Highlights
    When I move the PR panel "https://github.com/acme/app/pull/72" to the bottom of the window
    And I open the thread "Draft the release notes for 0.4"
    Then the PR panel "https://github.com/acme/app/pull/72" stays open across threads
