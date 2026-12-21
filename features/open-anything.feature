Feature: Open Anything
  As someone who knows the name of what they want
  I want one box that opens any thread, panel, project or page
  So I can get there without hunting through the sidebar and the rails

  # Mike picked this design, "A, the palette", in thread 5d33618f.

  Background:
    Given the app is connected to a runner with the demo threads

  @nav.openanything
  Scenario: ⌘K puts the box up with the pages and their keys, and Esc puts it away
    When I press "k" with "cmd"
    Then the Open Anything box is up
    And the box lists "Inbox | ⌘1" under "Go to"
    And the box lists "Settings | ⌘," under "Go to"
    And the box's pick is "Inbox"
    When I press Escape
    Then the Open Anything box is down

  @nav.openanything
  Scenario: What was opened lately is under Recent
    When I open the thread "Rename the Settings tabs"
    And I press "k" with "cmd"
    Then the box lists "Rename the Settings tabs | thread" under "Recent"

  @nav.openanything
  Scenario: A thread something else started has that mark where its icon goes
    When I open the thread "Rename the Settings tabs"
    And I press "k" with "cmd"
    Then the box marks "Rename the Settings tabs" with "pawprint", saying "Started by another thread: Uploads (fixing a hook it hit)"
    When I type "cloudflare tunnel" in the Open Anything box
    Then the box has no mark on "Set up the Cloudflare tunnel for the preview server"

  @nav.openanything
  Scenario: A whole word in a thread title beats a shorter prefix on Return
    Given there's a thread called "When is the last bus?" with the id "thread_bus"
    And there's a thread called "Buses" with the id "thread_buses"
    When I press "k" with "cmd"
    And I type "bus" in the Open Anything box
    Then the box lists the thread "Buses"
    And the box's pick is "When is the last bus?"
    When I press Return in the Open Anything box
    Then the open thread is "When is the last bus?"

  @nav.openanything
  Scenario: Typing finds a thread by name, archived ones too, and Return opens it
    When I press "k" with "cmd"
    And I type "cloudflare tunnel" in the Open Anything box
    Then the box's first thread is "Set up the Cloudflare tunnel for the preview server", archived
    When I press Return in the Open Anything box
    Then the open thread is "Set up the Cloudflare tunnel for the preview server"
    And the Open Anything box is down

  # Picking the thread that's open already used to leave the keyboard with
  # no one: the box's field went, and opening a shown thread focused nothing,
  # so ⌘K did nothing until a click (found benchmarking, thread 0b6b183c).
  @nav.openanything
  Scenario: Picking the thread that's open already leaves the keys working
    When I open the thread "Rename the Settings tabs"
    And I press "k" with "cmd"
    And I type "Rename the Settings tabs" in the Open Anything box
    And I press Return in the Open Anything box
    Then the Open Anything box is down
    And the open thread is "Rename the Settings tabs"
    When I press "k" with "cmd"
    Then the Open Anything box is up

  @nav.openanything
  Scenario: A panel opens where it's from, with its button lit
    When I press "k" with "cmd"
    And I type "simulator" in the Open Anything box
    Then the box's pick is "Simulator"
    When I press Return in the Open Anything box
    Then the "Simulator" button in the right rail is lit

  @nav.openanything
  Scenario: Settings' sections are there to type
    When I press "k" with "cmd"
    And I type "keyboard" in the Open Anything box
    Then the box lists "Settings › Keyboard | ⌘," under "App"
    When I press Return in the Open Anything box
    Then Settings shows "keyboard"

  # "usage" finds "Make a poster for the meetup" by its words, and Threads
  # come before App, but a page named for what's typed is the pick.
  @nav.openanything
  Scenario: A page named for what's typed is the pick over a thread that mentions it
    When I press "k" with "cmd"
    And I type "usage" in the Open Anything box
    Then the box lists the thread "Make a poster for the meetup"
    And the box lists "Usage" under "App"
    And the box's pick is "Usage"

  @nav.openanything
  Scenario: The arrows move the pick, and ⌘Return opens a thread in a panel of its own
    When I press "k" with "cmd"
    And I press the down arrow
    Then the box's pick is "Scheduled"
    When I type "dark mode" in the Open Anything box
    Then the box's pick is "Add dark mode to the dashboard"
    When I press ⌘Return in the Open Anything box
    Then "Add dark mode to the dashboard" is in a panel of its own, showing its transcript

  # The box makes its list as it opens and searches it on a background
  # thread, so a letter shows at once (Mike, 13 Nov: typing fast lagged). A
  # thread that starts while it's up still shows: the list is made again
  # shortly after the app changes.
  @nav.openanything
  Scenario: A thread that starts while the box is up shows in it
    When I press "k" with "cmd"
    And I type "zebra crossing" in the Open Anything box
    And there's a thread called "Paint the zebra crossing" with the id "thread_zebra"
    Then the box lists the thread "Paint the zebra crossing"
    When I press Return in the Open Anything box
    Then the open thread is "Paint the zebra crossing"

  @nav.openanything
  Scenario: ⌘P opens it as well, and Settings lists both keys
    When I press "p" with "cmd"
    Then the Open Anything box is up
    When I press Escape
    Then the Open Anything box is down
    And the "Go" menu has "Open Anything…" on "⌘K"
    When I open Settings on "keyboard"
    Then Settings lists "Open Anything: ⌘K" under Keyboard
    And Settings lists "Open Anything (second key): ⌘P" under Keyboard

  # Asking for a thread (docs/protocol/threads.md, "Asking for a thread"): a
  # thread whose name won't come can be described in a sentence, and the
  # runner's small model says which it is. Mike typed "footage" for a thread
  # called "Upload SF office takes to Bruce" and got eight others (10 Dec).
  # The mock's TB_MOCK_ASK has no model: a description with "upload" or
  # "crash" in it finds "Make uploads resume after a crash", sure, then a
  # thread this app hasn't got and "Draft the release notes for 0.4" as a
  # maybe; one with "poster" or "flyer" finds the poster thread as a maybe;
  # one with "offline" fails; anything else finds nothing.

  # A name opens as it always has: nothing of the librarian's shows, and
  # the runner's model is never asked.
  @nav.openanything.ask @ask-box
  Scenario: A name shows nothing from the librarian
    When I press "k" with "cmd"
    And I type "usage" in the Open Anything box
    Then the box's pick is "Usage"
    And the box shows nothing from the librarian
    When I type "rename the settings" in the Open Anything box
    Then the box's pick is "Rename the Settings tabs"
    And the box shows nothing from the librarian
    And the librarian was never asked which thread

  # "uploads" finds threads but none is named for it, so the librarian is
  # one quiet row under them, and the pick stays where it was.
  @nav.openanything.ask @ask-box
  Scenario: Words that find threads but name none offer the librarian, and Tab asks
    When I press "k" with "cmd"
    And I type "uploads" in the Open Anything box
    Then the box lists "Ask the librarian | ⇥" under "Librarian"
    And the box's pick is "Make uploads resume after a crash"
    And the box's pick is one of its own
    When I press Tab
    Then the librarian finds "Make uploads resume after a crash | running"
    And the box's pick is the librarian's "Make uploads resume after a crash"
    And the box lists the thread "Make uploads resume after a crash"

  @nav.openanything.ask @ask-box
  Scenario: The arrows reach the librarian's row, and Return on it asks
    When I press "k" with "cmd"
    And I type "uploads" in the Open Anything box
    Then the box lists "Ask the librarian | ⇥" under "Librarian"
    When I press the down arrow until the box's pick is "Ask the librarian"
    And I press Return in the Open Anything box
    Then the Open Anything box is up
    And the librarian finds "Make uploads resume after a crash | running"

  @nav.openanything.ask @ask-box
  Scenario: A sentence is asked by itself, and the thread it finds has the librarian's line under it
    When I press "k" with "cmd"
    And I type "the one about uploads failing halfway" in the Open Anything box
    Then the librarian finds "Make uploads resume after a crash | running"
    And the librarian says "Uploads pick up from the last finished chunk. Waiting on you to try a forced quit." under "Make uploads resume after a crash"
    And the librarian finds "Draft the release notes for 0.4" as a maybe
    And the librarian finds 2 threads
    And the box's pick is the librarian's "Make uploads resume after a crash"
    And the runner was warmed as the box opened and again after the answer
    When I press Return in the Open Anything box
    Then the open thread is "Make uploads resume after a crash"
    And the Open Anything box is down

  @nav.openanything.ask @ask-box
  Scenario: ⌘Return on a thread the librarian found opens it in a panel of its own
    When I press "k" with "cmd"
    And I type "the one about uploads failing halfway" in the Open Anything box
    Then the box's pick is the librarian's "Make uploads resume after a crash"
    When I press ⌘Return in the Open Anything box
    Then "Make uploads resume after a crash" is in a panel of its own, showing its transcript

  @nav.openanything.ask @ask-box @slow-ask
  Scenario: Return while the librarian is looking opens the thread it's sure of
    When I press "k" with "cmd"
    And I type "the one about uploads failing halfway" in the Open Anything box
    Then the librarian is looking
    And the box's pick is "Looking…"
    When I press Return in the Open Anything box
    Then the Open Anything box is up
    And the open thread is "Make uploads resume after a crash"
    And the Open Anything box is down

  @nav.openanything.ask @ask-box @slow-ask
  Scenario: An answer the librarian isn't sure of waits to be picked
    When I press "k" with "cmd"
    And I type "that flyer for the meetup night" in the Open Anything box
    Then the librarian is looking
    When I press Return in the Open Anything box
    Then the librarian finds "Make a poster for the meetup" as a maybe
    And the box's pick is the librarian's "Make a poster for the meetup"
    And the Open Anything box is up
    When I press Return in the Open Anything box
    Then the open thread is "Make a poster for the meetup"

  @nav.openanything.ask @ask-box @slow-ask
  Scenario: An answer for words since changed is dropped
    When I press "k" with "cmd"
    And I type "the one about uploads failing halfway" in the Open Anything box
    Then the librarian is looking
    When I type "where I left the garden shed plans" in the Open Anything box
    Then the librarian answers "No thread like that"
    And the librarian finds 0 threads

  @nav.openanything.ask @ask-box
  Scenario: Nothing like it, or a model that didn't answer, says so
    When I press "k" with "cmd"
    And I type "where I left the garden shed plans" in the Open Anything box
    Then the librarian answers "No thread like that"
    When I type "the offline sync thing from yesterday" in the Open Anything box
    Then the librarian answers "The librarian's model didn't answer in 20 seconds."

  @nav.openanything.ask
  Scenario: With no model to ask the box is as it always was
    When I press "k" with "cmd"
    And I type "uploads" in the Open Anything box
    Then the box lists the thread "Make uploads resume after a crash"
    And the box shows nothing from the librarian
    When I type "the one about uploads failing halfway" in the Open Anything box
    Then the box shows nothing from the librarian
    And the librarian was never asked which thread
