Feature: The open card in the composer
  As someone an agent has finished for, or is waiting on
  I want its asks and follow-ups in the box I answer in
  So answering is one move, not a hunt through the transcript

  Background:
    Given the app is connected to a runner with the demo threads

  @card.needsyou
  Scenario: A card of asks sits in the composer
    When I open the thread "Ship the beta to TestFlight"
    Then the card in the composer says "Needs you"
    And the card in the composer asks "1. Accept the new agreement in App Store Connect"
    And the card in the composer asks "2. Check who gets the beta"

  @card.answers
  Scenario: A picked answer waits, then goes with the message
    When I open the thread "Ship the beta to TestFlight"
    And I pick answer 1 of ask 1 on the card
    Then ask 1 on the card is answered "done"
    When I send my picks
    Then the transcript shows my message "1. Accept the new agreement in App Store Connect"

  @card.somethingelse @card.answers
  Scenario: Something else takes my own words for an ask
    When I open the thread "Ship the beta to TestFlight"
    And I write "Just the internal testers" as my own answer to ask 2
    Then ask 2 on the card is answered "something else: \"Just the internal testers\""
    When I send my picks
    Then the transcript shows my message "2. Check who gets the beta"

  @card.somethingelse @windows-pending @linux-pending
  Scenario: A click gets back into a Something else box after the message box had the cursor
    When I open the thread "Ship the beta to TestFlight"
    And I pick answer 0 of ask 1 on the card
    And I type "Also" in the composer
    And I click into the Something else box of ask 1
    And I type "Accepted it already" where the cursor is
    Then ask 1 on the card is answered "something else: \"Accepted it already\""

  @card.somethingelse @windows-pending @linux-pending
  Scenario: Through AppKit, a click gets back into a Something else box after the message box had the keyboard
    When I open the thread "Ship the beta to TestFlight"
    And I pick answer 0 of ask 1 on the card
    And I type "maybe" on the keyboard
    And I press Backspace 5 times on the keyboard
    And I type "" in the composer
    And I type "Also" on the keyboard
    And I click into the Something else box of ask 1 through AppKit
    And I type "accepted" on the keyboard
    Then ask 1 on the card is answered "something else: \"accepted\""

  @card.returnflow
  Scenario: Return with picks and an ask still open goes no further
    When I open the thread "Ship the beta to TestFlight"
    And I pick answer 1 of ask 1 on the card
    And I press Return
    Then the card in the composer asks "1. Accept the new agreement in App Store Connect"
    And the transcript doesn't show my message "1. Accept the new agreement in App Store Connect"

  @card.returnflow
  Scenario: Return with every ask answered sends them
    When I open the thread "Ship the beta to TestFlight"
    And I pick answer 1 of ask 1 on the card
    And I write "Just the internal testers" as my own answer to ask 2
    And I press Return
    Then the transcript shows my message "1. Accept the new agreement in App Store Connect"

  @card.answers
  Scenario: A decision row keeps its description with the answer
    When I open the thread "Morning brief"
    And the agent there finishes a long reply that asks for a decision
    Then the decision shows "Ship it" with "Use the new depth matte for the next build"
    And the decision shows "Keep testing" with "Run one more benchmark clip first"
    When I press answer 2 of ask 1 on the card
    Then ask 1 on the card is answered "Keep testing"

  @card.collapse
  Scenario: Scrolling past the open card shows a sticky bar that jumps back to it
    When I open the thread "Morning brief"
    And the agent there finishes a long reply that asks for a decision
    Then the open decision card is on screen with no sticky bar
    When I scroll to the top of the transcript
    Then the composer shows the sticky decision bar "Decision needed: Ship the depth cutout prototype?"
    When I click the sticky decision bar
    Then the open decision card is on screen with no sticky bar

  @card.done
  Scenario: Scrolling past the open done card shows a sticky bar with Jump, Archive and picked follow-ups
    When I open the thread "Morning brief"
    And I click "Highlights" in the right rail
    And the agent there finishes a long reply that is done with follow-ups
    Then the open decision card is on screen with no sticky bar
    When I tick follow-up 1 on the card
    Then the box shows no picked answers
    When I scroll to the top of the transcript
    Then the composer shows the sticky decision bar "Done: 3 follow-ups"
    And the box shows the picked answers "✓ Switch the Weather app from Busselton to San Francisco"
    And the done card's button is "Archive this thread"
    When I remove the picked follow-up
    Then the box shows no picked answers
    When I click the sticky done bar
    Then the open decision card is on screen with no sticky bar

  @card.done
  Scenario: Archive on the sticky done bar archives while scrolled up
    When I open the thread "Morning brief"
    And the agent there finishes a long reply that is done with follow-ups
    When I scroll to the top of the transcript
    Then the composer shows the sticky decision bar "Done: 3 follow-ups"
    When I click Archive on the sticky done bar
    Then the "Archived" section lists "Morning brief"

  @card.done
  Scenario: A done card offers the agent's follow-ups
    When I open the thread "Tidy the imports in the uploader"
    Then the card in the composer says "Done"
    And the card offers the follow-up "Turn on the lint rule that sorts imports"

  # Mike kept pressing ? on follow-ups to learn why the agent offered them
  # (21 Dec 2026): each row now says why under it, muted, as an answer's note
  # does, and ticking it still sends only the row's words.
  @card.done
  Scenario: A done card's follow-ups say why the agent suggests them
    When I open the thread "Tidy the imports in the uploader"
    Then the follow-up "Run the upload end-to-end test" says why "Only the unit tests ran. Moving the side-effect import in s3-client.ts could change start-up order."
    And the follow-up "Turn on the lint rule that sorts imports" says why "Nothing stops new files drifting back: ESLint runs in CI but has no import order rule yet."
    When I tick follow-up 2 on the card
    And I press Return
    Then the transcript shows my message "Run the upload end-to-end test"

  # Mike picked A of three mockups (21 Dec 2026): a third button per row
  # would clutter it, so the row's Save as task and ? icons, and the new
  # Start it in a new thread, are under one faint ⋯. Its click never ticks
  # the row; a click on the row still does.
  @card.done
  Scenario: A follow-up's ⋯ opens its menu without ticking the row
    When I open the thread "Tidy the imports in the uploader"
    And I open the menu of follow-up 2 on the card
    Then the follow-up's menu offers "Add to my next message | Start it in a new thread | Ask what this means"
    And no follow-up on the card is ticked

  @card.done @card.answers
  Scenario: Add to my next message in a follow-up's menu ticks it
    When I open the thread "Tidy the imports in the uploader"
    And I open the menu of follow-up 2 on the card
    And I choose "Add to my next message" in the follow-up's menu
    Then the follow-up "Run the upload end-to-end test" is ticked
    When I press Return
    Then the transcript shows my message "Run the upload end-to-end test"

  @card.done
  Scenario: Ask what this means in a follow-up's menu asks about it, and again takes it back
    When I open the thread "Tidy the imports in the uploader"
    And I open the menu of follow-up 1 on the card
    And I choose "Ask what this means" in the follow-up's menu
    Then the follow-up "Turn on the lint rule that sorts imports" asks what it means
    And no follow-up on the card is ticked
    When I open the menu of follow-up 1 on the card
    And I choose "Ask what this means" in the follow-up's menu
    Then the follow-up "Turn on the lint rule that sorts imports" doesn't ask what it means

  # The runner makes the thread (protocol `threads.carryOn`) so every app
  # gets the same one. Mike stays on this thread, as he may start two or
  # three, and the row links to the new one. The row it started comes off
  # this thread's next message as soon as it's sent, or it could go with
  # the next message while the thread's being made and two agents would do
  # it (Codex and Gemini's reviews); the note the runner leaves here keeps
  # the card and the other rows as he'd ticked or asked about them, links
  # to the new thread, and gives the row its link back after a restart.
  @card.done
  Scenario: Start it in a new thread starts a thread for the follow-up and stays here
    Given the runner holds the next follow-up started in a new thread
    When I open the thread "Tidy the imports in the uploader"
    And I tick follow-up 1 on the card
    And I tick follow-up 2 on the card
    And I open the menu of follow-up 2 on the card
    And I choose "Ask what this means" in the follow-up's menu
    And I open the menu of follow-up 3 on the card
    And I choose "Ask what this means" in the follow-up's menu
    And I open the menu of follow-up 2 on the card
    And I choose "Start it in a new thread" in the follow-up's menu
    Then the follow-up "Run the upload end-to-end test" is starting in a new thread
    And the follow-up "Run the upload end-to-end test" isn't ticked
    And the follow-up "Run the upload end-to-end test" doesn't ask what it means
    And the follow-up "Turn on the lint rule that sorts imports" is ticked
    And the follow-up "Drop lodash and moment" asks what it means
    When I tick follow-up 2 on the card
    Then the follow-up "Run the upload end-to-end test" isn't ticked
    When the runner lets the follow-up start
    Then the runner was asked to start follow-up 2 "Run the upload end-to-end test" of "Tidy the imports in the uploader" in a new thread
    And the follow-up "Run the upload end-to-end test" links to the thread it started
    And the open thread is "Tidy the imports in the uploader"
    And the transcript shows the line "Started a new thread from a follow-up"
    And the follow-up "Run the upload end-to-end test" isn't ticked
    And the follow-up "Run the upload end-to-end test" doesn't ask what it means
    And the follow-up "Turn on the lint rule that sorts imports" is ticked
    And the follow-up "Drop lodash and moment" asks what it means
    When I open the menu of follow-up 2 on the card
    Then the follow-up's menu offers "Add to my next message | Open the new thread | Ask what this means"
    When I choose "Open the new thread" in the follow-up's menu
    Then the open thread is "Run the upload end-to-end test"

  @card.done
  Scenario: The note a started follow-up leaves opens its thread, after a restart too
    When I open the thread "Tidy the imports in the uploader"
    And I open the menu of follow-up 2 on the card
    And I choose "Start it in a new thread" in the follow-up's menu
    Then the transcript shows the line "Started a new thread from a follow-up"
    When I click the pill of the note starting "Started a new thread from a follow-up"
    Then the open thread is "Run the upload end-to-end test"
    When I open the thread "Tidy the imports in the uploader"
    And the app comes back from restarting onto its next version with "Tidy the imports in the uploader" open
    Then the follow-up "Run the upload end-to-end test" links to the thread it started
    When I open the menu of follow-up 2 on the card
    Then the follow-up's menu offers "Add to my next message | Open the new thread | Ask what this means"
    When I click the pill of the note starting "Started a new thread from a follow-up"
    Then the open thread is "Run the upload end-to-end test"

  @card.done
  Scenario: Start it in a new thread says why when the runner refuses
    Given the runner refuses the next follow-up started in a new thread with "That follow-up isn't on the card any more."
    When I open the thread "Tidy the imports in the uploader"
    And I tick follow-up 2 on the card
    And I open the menu of follow-up 2 on the card
    And I choose "Ask what this means" in the follow-up's menu
    And I open the menu of follow-up 2 on the card
    And I choose "Start it in a new thread" in the follow-up's menu
    Then the error bar says "That follow-up isn't on the card any more."
    And the follow-up "Run the upload end-to-end test" links to no new thread
    And the follow-up "Run the upload end-to-end test" is ticked
    And the follow-up "Run the upload end-to-end test" asks what it means

  @card.done @card.answers
  Scenario: Ticked follow-ups go when I send
    When I open the thread "Tidy the imports in the uploader"
    And I tick follow-up 1 on the card
    Then the follow-up "Turn on the lint rule that sorts imports" is ticked
    When I press Return
    Then the transcript shows my message "Turn on the lint rule that sorts imports"

  # The runner's loose-ends check (protocol "Loose ends") comes on the
  # thread's summary: the GPUI app dropped it, so its done card never said
  # "Still open" when the Swift app's did (12 Nov).
  @card.done
  Scenario: Archive on the done card archives straight off
    When I open the thread "Tidy the imports in the uploader"
    And I press "archive" on the card
    Then the "Archived" section lists "Tidy the imports in the uploader"
    And the runner was told I archived "Tidy the imports in the uploader" as ""

  # 26 Nov: an archived thread's done card still offered Archive.
  @card.done
  Scenario: An archived thread's done card offers Back to Inbox
    When I open the thread "Tidy the imports in the uploader"
    And I archive the open thread
    And I click the Archived note
    Then the open thread is "Tidy the imports in the uploader"
    And the done card's button is "Unarchive this thread"
    When I press "archive" on the card
    Then the "Inbox" section lists "Tidy the imports in the uploader"
    And the done card's button is "Archive this thread"

  @card.done @planned.exp.looseends
  Scenario: A done card lists what the runner found still open
    Given the runner found "4 commits it made in convex-native-v7 aren't pushed" still open on "Tidy the imports in the uploader"
    When I open the thread "Tidy the imports in the uploader"
    Then the card in the composer says "Done"
    And the done card lists "4 commits it made in convex-native-v7 aren't pushed" as still open

  # Mike picked B of three mockups (17 Dec 2026): the bubble's chips in the
  # done card's words, for the PRs and threads its rows name. A chip opens
  # what it stands for and never ticks its row.
  @card.done
  Scenario: A done card's rows draw the PRs and threads they name as chips
    When I open the thread "Tidy the imports in the uploader"
    And the agent there finishes done with follow-ups linking the PR "https://github.com/acme/app/pull/72" and the thread "Ship the beta to TestFlight" as "the beta"
    And the runner finds the PR "https://github.com/acme/app/pull/72" unmerged on "Tidy the imports in the uploader"
    Then the card offers the follow-up "Check uploads #72 for reviewer comments [pr: uploads #72]"
    And the card offers the follow-up "Then pick up the beta [thread: the beta]"
    And the done card shows "[pr: app #72] isn't merged" still open
    When I click the chip "uploads #72" on the done card
    Then the PR "https://github.com/acme/app/pull/72" is open as a normal panel beside Highlights
    And no follow-up on the card is ticked
    When I click the chip "the beta" on the done card
    Then the open thread is "Ship the beta to TestFlight"

  @planned.exp.looseends
  Scenario: What's still open follows the runner's check while the thread is open
    When I open the thread "Tidy the imports in the uploader"
    Then the card in the composer says "Done"
    When the runner finds "1 commit on thread/tidy isn't on main" still open on "Tidy the imports in the uploader"
    Then the done card lists "1 commit on thread/tidy isn't on main" as still open
    When the runner finds nothing left open on "Tidy the imports in the uploader"
    Then the done card lists nothing as still open

  # The Swift app swaps in the re-read list on reconnecting and resubscribes
  # an open transcript without handing it the summary's new loose ends
  # (AppModel+Connection, 12 Nov); frozen, so it stays pending there.
  @planned.exp.looseends
  Scenario: A check that finished while the app was away shows once it's back
    When I open the thread "Tidy the imports in the uploader"
    And the runner finds "2 files in the worktree aren't committed" still open on "Tidy the imports in the uploader" without saying so
    And the runner restarts
    Then the app is connected again
    And the done card lists "2 files in the worktree aren't committed" as still open

  @card.review
  Scenario: A missing verdict is visible above the reply
    When I open the thread "Tidy the imports in the uploader"
    And the agent there finishes a turn without a review verdict
    Then the transcript's review line says "Not reviewed · No verdict received"

  @card.review
  Scenario: Another lab's findings show in the transcript, not on the done card
    When I open the thread "Tidy the imports in the uploader"
    And the agent there finishes a turn another lab reviewed
    Then the card in the composer says "Done"
    And the transcript's review line says "Reviewed by Codex: 1 open"
    And the card doesn't show "Reviewed by"
    # Folded to its heading as the line of work is, open findings too (28 Nov).
    And the transcript's review line is folded
    When I open the transcript's review line
    Then the transcript's review line is open
    And the transcript's review line says "#1 fixed: Drops the session on refresh."

  @card.collapse
  Scenario: Scrolled away from the open card, its picks show as chips over the box and can be taken back
    When I open the thread "Morning brief"
    And the agent there finishes a long reply that asks for a decision
    And I pick answer 1 of ask 1 on the card
    Then the box shows no picked answers
    When I scroll to the top of the transcript
    Then the box shows the picked answers "1: Ship it"
    When I take the picked answer back
    Then the box shows no picked answers
    And the transcript doesn't show my message "Ship the depth cutout prototype?"

  @card.somethingelse
  Scenario: A picture put in a Something else box goes with that answer
    When I open the thread "Ship the beta to TestFlight"
    And I write "Like this one" as my own answer to ask 2
    And I put the picture in my own answer to ask 2
    Then ask 2 on the card is answered with 1 picture
    When I send my picks
    Then the transcript shows my message "2. Check who gets the beta" with the chip "picture: Picture 1"

  # A page out of sight isn't drawn, so the cursor left in its box took
  # keys and Voice Type's paste nowhere (16 Dec 2026).
  @card.somethingelse
  Scenario: Paging on from a Something else box takes the cursor to the next ask's box
    When I open the thread "Ship the beta to TestFlight"
    And I write "Done" as my own answer to ask 1
    And I pick answer 0 of ask 2 on the card
    And I press "page:1" on the card
    And I type "Later" where the cursor is
    Then ask 2 on the card is answered "something else: \"Later\""
    And ask 1 on the card is answered "something else: \"Done\""

  # Through the answer's own row, which moves a paged card on to the
  # next ask, so Return finds the one still open already in front.
  @card.returnflow
  Scenario: Return beeps when the ask still open is the one in front
    When I open the thread "Ship the beta to TestFlight"
    And I press answer 1 of ask 1 on the card
    And the card has had a moment to move on
    And I press Return
    Then the app beeps

  # docs/guide.md promises a peek "in a reply or on a Needs you card's
  # buttons". The Swift app shows it too (RowRenderer's AskButton peek), but
  # its `ask` has no way to rest on one.
  @card.needsyou @rich.linkpeek
  Scenario: Resting on a card's link button shows where it goes
    When I open the thread "Morning brief"
    And I send "decisions"
    Then the card in the composer says "Needs you"
    When I rest on link 1 of ask 1 on the card
    Then the card shows the peek "See the list of repos | github.com/alex-example?tab=repositories"

  @card.somethingelse @card.answers
  Scenario: A repeated question keeps my draft when its position changes
    When I open the thread "Ship the beta to TestFlight"
    And I write "Only internal testers" as my own answer to ask 2
    And the next turn asks about the beta group again before a new question
    Then the card in the composer asks "1. Check who gets the beta"
    And the card in the composer asks "2. When should the beta go out?"
    And ask 1 on the card is answered "something else: \"Only internal testers\""

  # A rule an agent wants changed (propose_rule with the line it replaces):
  # a short question, the old line in a block struck through, the new one in
  # a block under it, and the rule's own button beside Skip.
  @card.needsyou @card.answers
  Scenario: A rule change shows the old rule and the new one under the question
    When I open the thread "Ship the beta to TestFlight"
    And the next turn asks to replace one of my rules
    Then the rule card asks "Replace this rule in your global rules?"
    And the rule card takes out "- For a Slack link, run slack-read."
    And the rule card puts in "- For a Slack link, try the connector first, then slack-read."
    When I pick answer 1 of ask 1 on the card
    Then ask 1 on the card is answered "Replace"
