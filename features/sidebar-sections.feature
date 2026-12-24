Feature: Section headings in the sidebar
  As someone with a long list of threads
  I want to fold sections away and choose the Inbox's order
  So I can keep what I'm working through in view

  Background:
    Given the app is connected to a runner with the demo threads

  @sidebar.sections
  Scenario: A folded heading says how many threads it's hiding
    Then the "Archived" section is folded
    And the "Archived" heading says "3"

  @sidebar.sections
  Scenario: The Inbox heading keeps its count when open or folded
    Then the "Inbox" section isn't folded
    And the Inbox heading matches the Threads badge
    When I click the "Inbox" heading
    Then the "Inbox" section is folded
    And the Inbox heading matches the Threads badge

  @sidebar.sections
  Scenario: Other open headings still omit the count
    When I click the "Archived" heading
    Then the "Archived" heading says nothing

  @sidebar.sections
  Scenario: Clicking a heading folds it, and clicking again unfolds it
    When I click the "Inbox" heading
    Then the "Inbox" section is folded
    When I click the "Inbox" heading
    Then the "Inbox" section isn't folded

  # Mike picked a menu with ticks (A of three), 23 Dec 2026. The heading's
  # menu has it too, as a full list has hardly any background to click.
  @sidebar.sections
  Scenario: Hiding a section from its heading, and bringing it back from the background
    When I right-click the "Inbox" heading
    And I choose "Hide Inbox" in the menu
    Then the sidebar has no "Inbox" section
    And the Threads badge still counts the Inbox
    When I right-click the sidebar's background
    And I choose "Inbox" in the menu
    Then the sidebar has an "Inbox" section

  @sidebar.sections
  Scenario: Search finds a thread in a hidden section
    When I right-click the "Inbox" heading
    And I choose "Hide Inbox" in the menu
    And I search the threads for "Morning brief"
    Then the "Inbox" section lists "Morning brief"

  @sidebar.sections
  Scenario: Show Archived brings a hidden Archived back until it's folded
    When I right-click the "Inbox" heading
    And I choose "Archived" in the menu
    Then the sidebar has no "Archived" section
    When I show Archived from the Go menu
    Then the "Archived" section lists "Write the Quick Ask README"
    When I click the "Archived" heading
    Then the sidebar has no "Archived" section

  # Mike picked tasks inside the Inbox (C of three), from the views he
  # chooses, each task once (23 Dec 2026). Pressing shows #4 and #6, and the
  # row of the thread working on #6 already stands for that one.
  @projects.tasks @task-workspace @sidebar.sections
  Scenario: The Inbox lists the tasks of the views I tick, but not one a thread's row stands for
    Then the Inbox lists no tasks
    When I right-click the "Inbox" heading
    And I choose "Tasks in the Inbox > Pressing" in the menu
    Then the Inbox lists the tasks "Retry with backoff"
    And the "Inbox" section lists "Compare SQLite and plain files for the runner"
    And the Inbox heading and the Threads badge count its threads and tasks
    When I search the threads for "Retry"
    Then the thread has 0 task controls named "Open task #4 Retry with backoff"

  @projects.tasks @task-workspace @sidebar.sections
  Scenario: A task in the Inbox opens beside the thread, and its circle marks it done
    When I right-click the "Inbox" heading
    And I choose "Tasks in the Inbox > Pressing" in the menu
    # The row is still fading in as it's pressed, and done before it's let go.
    And I press the control "Open task #4 Retry with backoff" and let go 400 ms later
    Then the thread has 1 task control named "Close task details (Esc)"
    When I press the control "Mark #4 done"
    Then the Inbox lists no tasks

  @projects.tasks @task-workspace @sidebar.sections
  Scenario: A view's own menu in Tasks takes its tasks out of the Inbox
    When I right-click the "Inbox" heading
    And I choose "Tasks in the Inbox > Pressing" in the menu
    Then the Inbox lists the tasks "Retry with backoff"
    When I click "Tasks" in the activity bar
    And I right-click the view "Pressing" in Tasks and choose "Show in Inbox"
    And I click "Threads" in the activity bar
    Then the Inbox lists no tasks

  @sidebar.archived.paging
  Scenario: The Archived section draws the most recent few, and more on asking
    Given there are 30 more archived threads
    And the "archived" section is unfolded
    Then the Archived section draws 20 of its 33 threads
    When I ask for more of the Archived section
    Then the Archived section draws 33 of its 33 threads
    When I click the "Archived" heading
    And I click the "Archived" heading
    Then the Archived section draws 20 of its 33 threads

  @sidebar.archived.paging
  Scenario: Opening an old archived thread does not dump hundreds of rows into Archived
    Given there are 40 more archived threads
    When I open the thread "Archived thread 35"
    And the "archived" section is unfolded
    Then the Archived section draws 20 of its 43 threads

  @sidebar.sections
  Scenario: Scrolling deep into Archived pins its header, lets you fold back to top, or jump to top
    Given there are 40 more archived threads
    And the "archived" section is unfolded
    And I ask for more of the Archived section
    When I scroll the sidebar to the bottom
    Then the sidebar pins the "Archived" sticky header
    When I click the sticky header scroll-to-top button
    Then the sidebar is scrolled back to the top
    And the sidebar has no sticky header
    And the "Archived" section isn't folded
    When I scroll the sidebar to the bottom
    Then the sidebar pins the "Archived" sticky header
    When I click "Threads" in the activity bar
    Then the sidebar is scrolled back to the top
    And the sidebar has no sticky header
    When I scroll the sidebar to the bottom
    Then the sidebar pins the "Archived" sticky header
    When I click the sticky header to fold "Archived"
    Then the "Archived" section is folded
    And the sidebar is scrolled back to the top
    And the sidebar has no sticky header

  @sidebar.sort
  Scenario: The Inbox can be sorted oldest first
    Given the Inbox is sorted by what needs me first
    And "Ship the beta to TestFlight" comes before "Add dark mode to the dashboard" in the "Inbox" section
    When I sort the Inbox oldest first
    Then the Inbox is sorted oldest first
    And "Add dark mode to the dashboard" comes before "Ship the beta to TestFlight" in the "Inbox" section

  # A thread whose turn waits on a card (ask_secret, a question) goes first
  # whatever the order, as the card runs out: sorted oldest first it sat at
  # the bottom while Mike worked down from the top, and his password card
  # timed out unseen (19 Nov).
  # The Swift app is frozen (AGENTS.md, "The GPUI port"), so only the GPUI app has it.
  @sidebar.sort
  Scenario: A thread waiting on a card stays first when the Inbox is sorted oldest first
    Given the Inbox is sorted by what needs me first
    When I sort the Inbox oldest first
    Then the Inbox is sorted oldest first
    And "Stop Keep Awake asking for my password" comes before "Add dark mode to the dashboard" in the "Inbox" section
    And "Add dark mode to the dashboard" comes before "Compare SQLite and plain files for the runner" in the "Inbox" section

  # Mike, 18 Dec (#144): the Inbox ordered by what matters, from the task
  # linked to each thread, with that task as a small pill on its row. Only
  # with the Tasks page on. Low and untasked threads keep the Needs you
  # first order, so the thread that only needs me drops below.
  @projects.tasks @task-workspace @sidebar.sort
  Scenario: Priority first puts a thread with a high-priority task above one that only needs me
    Given the Inbox is sorted by what needs me first
    And "Ship the beta to TestFlight" comes before "Compare SQLite and plain files for the runner" in the "Inbox" section
    When I choose "Priority > High" on the row "Compare SQLite and plain files for the runner"
    Then the thread has 1 task control named "Open #6 Compare SQLite and plain files · High priority · Due today"
    When I sort the Inbox by priority
    Then the Inbox is sorted by priority
    And "Compare SQLite and plain files for the runner" comes before "Ship the beta to TestFlight" in the "Inbox" section

  # A thread with no task offers one, so the order has something to go by;
  # Mike makes it himself in New task (no task is made for him).
  @projects.tasks @task-workspace @sidebar.sort
  Scenario: Track as Task… on a thread with no task saves one linked to it
    When I choose "Track as Task…" on the row "Add dark mode to the dashboard"
    Then the thread has 1 task control named "Choose projects for this task"
    When I click Save task in the New task dialog
    Then the task "Add dark mode to the dashboard" is todo with 1 linked thread

  # A tick beside the order it's in, in its own column beside the line's
  # icon, as a macOS menu has it (Mike, 12 Nov: the GPUI app's had none).
  @sidebar.sort
  Scenario: The sort menu ticks the order the Inbox is in
    Given the Inbox is sorted by what needs me first
    When I open the Inbox's sort menu
    Then the sort menu ticks "Needs you first" and nothing else
    When I sort the Inbox oldest first
    Then the Inbox is sorted oldest first
    When I open the Inbox's sort menu
    Then the sort menu ticks "Oldest first" and nothing else

  # Mike, 8 Dec: a group button left of the sort one, its own icon, and a
  # small heading on each menu saying which it is.
  @sidebar.sort
  Scenario: The Inbox can be grouped by folder
    When I open the Inbox's group menu
    Then the group menu ticks "None" and nothing else
    When I group the Inbox by folder
    Then the Inbox has a "misc" group
    When I open the Inbox's group menu
    Then the group menu ticks "Folder" and nothing else

  # Mike, 8 Dec: groups start folded, and a shift-click opens or folds them all.
  @sidebar.sort
  Scenario: Inbox groups start folded and shift-click opens them all
    When I group the Inbox by folder
    Then every Inbox group is folded
    When I click the "misc" group
    Then only the "misc" group is open
    When I shift-click the "photo-sync" group
    Then every Inbox group is open
    When I shift-click the "misc" group
    Then every Inbox group is folded

  @sidebar.sections
  Scenario: A quiet thread with a check-in booked waits under Hibernating
    Given the "Inbox" section lists "Add dark mode to the dashboard"
    When a check-in is booked on "Add dark mode to the dashboard"
    And the "hibernating" section is unfolded
    Then the "Hibernating" section lists "Add dark mode to the dashboard"
    And the row "Add dark mode to the dashboard" says when its schedule messages it

  # Waiting on its own work isn't done: on 19 Nov a thread waiting for
  # main's CI before it could land showed Done, and Mike archived it with
  # nothing landed. It stays under Running until the work is over.
  @sidebar.sections
  Scenario: A thread waiting on another thread stays under Running
    Given the "Inbox" section lists "Add dark mode to the dashboard"
    When "Add dark mode to the dashboard" waits on "Ship the beta to TestFlight"
    Then the "Running" section lists "Add dark mode to the dashboard"
    And the row "Add dark mode to the dashboard" says "Waiting on" on the right

  @sidebar.sections
  Scenario: A thread waiting for the app to update stays under Running
    Given the "Inbox" section lists "Add dark mode to the dashboard"
    When "Add dark mode to the dashboard" waits for the app update
    Then the "Running" section lists "Add dark mode to the dashboard"
    And the row "Add dark mode to the dashboard" says "Waiting for the app update" on the right

  # 22 Dec 2026: a thread checking on its own YouTube upload sat in the Inbox
  # saying Done, with an Archive button, while it was still uploading.
  @sidebar.sections @card.done
  Scenario: A thread watching its own upload stays under Running and doesn't say Done
    When I open the thread "Tidy the imports in the uploader"
    Then the done card's button is "Archive this thread"
    When "Tidy the imports in the uploader" waits for its own work "the YouTube upload"
    Then the "Running" section lists "Tidy the imports in the uploader"
    And the row "Tidy the imports in the uploader" says "Waiting for the YouTube upload" on the right
    And the card in the composer says "Waiting for the YouTube upload"
    And the done card has no Archive button

  # The Swift app is frozen (AGENTS.md, "The GPUI port"), so only the GPUI app has these.
  @sidebar.sections
  Scenario: Dragging a section heading folds open sections, reorders them live, and remembers the order
    When I hover the row "Morning brief"
    And I press the row button "Star: keep at the top"
    Then the "Starred" section lists "Morning brief"
    And the "Inbox" section comes before the "Running" section
    When I start dragging the "Running" heading to "Starred"
    Then the "Inbox" section is folded
    And the "Running" section comes before the "Starred" section
    When I drop the dragged section heading
    Then the "Running" section comes before the "Starred" section
    And the "Inbox" section isn't folded
    When the app is quit and opened again
    Then the "Running" section comes before the "Starred" section

  @sidebar.sections
  Scenario: Pressing Escape while dragging a section heading cancels the reorder
    When I hover the row "Morning brief"
    And I press the row button "Star: keep at the top"
    Then the "Starred" section lists "Morning brief"
    And the "Starred" section comes before the "Inbox" section
    When I start dragging the "Running" heading to "Starred"
    Then the "Running" section comes before the "Starred" section
    When I cancel the section heading drag
    Then the "Starred" section comes before the "Inbox" section
    And the "Inbox" section comes before the "Running" section
    And the "Inbox" section isn't folded
