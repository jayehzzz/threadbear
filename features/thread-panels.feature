Feature: The panels round the thread
  As someone with several threads going at once
  I want to fold the thread list away and keep a thread open beside another
  So the window shows what I'm working on and nothing else

  Background:
    Given the app is connected to a runner with the demo threads

  @menu.view
  Scenario: Collapse Threads folds the list away, and ⌘/ brings it back as it was
    Then the "View" menu has "Collapse Threads" on "⌘/"
    When I choose "Collapse Threads" from the menu bar
    Then the Threads panel is folded away
    And the panels are laid out as "row[threads (no title) 29% | thread 47% | highlights 24%]"
    When I press "/" with "cmd"
    Then the Threads panel is showing

  # A scripted Swift app's menu items keep their titles from the last time
  # the menu was opened, so only the GPUI app can say them as they change.
  @menu.view
  Scenario: The View menu's items say what they'll do once the list is folded away
    When I choose "Collapse Threads" from the menu bar
    Then the "View" menu has "Expand Threads" on "⌘/"
    And the "View" menu has "Show Threads"
    When I choose "Expand Threads" from the menu bar
    Then the Threads panel is showing
    And the "View" menu has "Hide Threads"

  @menu.view
  Scenario: ⌘/ folds the list away, and the activity bar's Threads button brings it back
    When I press "/" with "cmd"
    Then the Threads panel is folded away
    When I click "Threads" in the activity bar
    Then the Threads panel is showing

  @menu.view
  Scenario: The folded list stays folded when the app is opened again
    When I press "/" with "cmd"
    Then the Threads panel is folded away
    When the app is quit and opened again
    Then the Threads panel is folded away

  # ⇧⌘B is the GPUI app's own (Wayne, 22 Nov).
  @menu.view
  Scenario: ⇧⌘B closes the panels under the list and brings the same ones back
    When I open the Updates panel
    Then the "View" menu has "Hide Sidebar Panels" on "⇧⌘B"
    When I press "b" with "cmd,shift"
    Then the Updates panel is closed
    And the Threads panel is showing
    And the "View" menu has "Show Sidebar Panels" on "⇧⌘B"
    When I press "b" with "cmd,shift"
    Then the Updates panel is open

  @dock.threadpanel
  Scenario: Open in New Panel puts a thread beside the main one, and the main panel moves on
    When I open the thread "Morning brief"
    And I open "Morning brief" in a new panel
    Then "Morning brief" is in a panel of its own, showing its transcript
    And the new-thread page shows in the main panel
    When I open the thread "Rename the Settings tabs"
    Then the open thread is "Rename the Settings tabs"
    And "Morning brief" is in a panel of its own, showing its transcript

  @dock.threadpanel
  Scenario: The row's menu offers Open in New Panel, then Move to Main Panel
    When I right-click the row "Morning brief"
    Then the row's menu offers "Open in New Panel | Open in New Tab"
    When I open "Morning brief" in a new panel
    And I right-click the row "Morning brief"
    Then the row's menu offers "Move to Main Panel"
    And the row's menu doesn't offer "Open in New Tab"

  # The GPUI app's own: the same panel, as a tab in the main panel's group
  # rather than a split beside it.
  @dock.threadtab
  Scenario: Open in New Tab puts a thread in a tab beside the main panel's, in front
    When I open the thread "Rename the Settings tabs"
    And I open "Morning brief" in a new tab
    Then "Morning brief" is a tab with the main panel, in front
    And "Morning brief" is in a panel of its own, showing its transcript
    And the open thread is "Rename the Settings tabs"

  @dock.threadtab
  Scenario: Open in New Tab on the open thread moves it to a tab, and the main panel moves on
    When I open the thread "Morning brief"
    And I open "Morning brief" in a new tab
    Then "Morning brief" is a tab with the main panel, in front
    And "Morning brief" is in a panel of its own, showing its transcript
    When I open the thread "Rename the Settings tabs"
    Then the open thread is "Rename the Settings tabs"
    And "Morning brief" is a tab with the main panel, behind it

  @dock.threadtab @menu.file
  Scenario: ⌘T moves the open thread to a tab and starts a new thread in front
    When I open the thread "Morning brief"
    And I press "t" with "cmd"
    Then the new-thread page shows in the main panel
    And "Morning brief" is a tab with the main panel, behind it
    When I open the thread "Rename the Settings tabs"
    And I press "t" with "cmd"
    Then the new-thread page shows in the main panel
    And "Morning brief" is a tab with the main panel, behind it
    And "Rename the Settings tabs" is a tab with the main panel, behind it

  @dock.threadtab @menu.file
  Scenario: ⌘T with no thread open is New Thread
    When I press "t" with "cmd"
    Then the new-thread page shows in the main panel
    And the panels are laid out as "row[threads (no title) 29% | thread 47% | highlights 24%]"

  @dock.threadpanel
  Scenario: Picking a thread that's in its own panel leaves the main panel as it is
    When I open "Morning brief" in a new panel
    And I open the thread "Rename the Settings tabs"
    And I pick "Morning brief" in the sidebar
    Then the open thread is "Rename the Settings tabs"
    And "Morning brief" is in a panel of its own, showing its transcript

  # The box in a thread's own panel is that thread's, chips and done card
  # too: they used to change whichever thread the main panel had open, and
  # do nothing with none open (23 Nov review). The script reaches a panel's
  # box by its thread, which only the GPUI app's does.
  @dock.threadpanel
  Scenario: A chip in a thread's own panel changes that thread, with nothing open in the main panel
    When I open "Morning brief" in a new panel
    And I pick "Ask before edits" from the "permission" menu in the panel of "Morning brief"
    Then the panel of "Morning brief" says its permission mode is "ask"

  @dock.threadpanel
  Scenario: A chip in a thread's own panel leaves the main panel's thread alone
    When I open "Morning brief" in a new panel
    And I open the thread "Rename the Settings tabs"
    And I pick "Ask before edits" from the "permission" menu in the panel of "Morning brief"
    Then the panel of "Morning brief" says its permission mode is "ask"
    And the composer's permission mode is "full"

  @dock.threadpanel @card.done
  Scenario: Archive on the done card in a thread's own panel archives that thread
    When I open "Tidy the imports in the uploader" in a new panel
    And I open the thread "Rename the Settings tabs"
    And I press "archive" on the card in the panel of "Tidy the imports in the uploader"
    Then the "Archived" section lists "Tidy the imports in the uploader"
    And the runner was told I archived "Tidy the imports in the uploader" as ""
    And the open thread is "Rename the Settings tabs"
    And the "Archived" section doesn't list "Rename the Settings tabs"

  # The menu's thread commands act on the thread being typed in.
  @dock.threadpanel
  Scenario: ⌘E in a thread's own panel's box archives that thread
    When I open "Tidy the imports in the uploader" in a new panel
    And I open the thread "Rename the Settings tabs"
    And I put the cursor in the box in the panel of "Tidy the imports in the uploader"
    And I press "e" with "cmd"
    Then the "Archived" section lists "Tidy the imports in the uploader"
    And the open thread is "Rename the Settings tabs"
    And the "Archived" section doesn't list "Rename the Settings tabs"

  @dock.threadpanel
  Scenario: Move to Main Panel closes the thread's panel and shows it in the main one
    When I open "Morning brief" in a new panel
    And I move "Morning brief" to the main panel
    Then "Morning brief" isn't in a panel of its own
    And the open thread is "Morning brief"

  # Back goes through the same pick as a click on the row (the Swift app's
  # `select`), so it brings the thread's own panel forward.
  @dock.threadpanel
  Scenario: Back to a thread that's in its own panel leaves the main panel as it is
    When I open the thread "Morning brief"
    And I open the thread "Rename the Settings tabs"
    And I open "Morning brief" in a new panel
    And I press the mouse's "back" button
    Then the open thread is "Rename the Settings tabs"
    And "Morning brief" is in a panel of its own, showing its transcript

  # In both apps opening a thread in any way (its row, a link, Back) sends a
  # thread that has a panel of its own there, so no click leaves the main
  # panel with it selected. The note is the Swift app's safety net
  # (DetailView's `OpenElsewhereNote` branch), so the script puts the window
  # in that state (`open-panel` with `keepSelected`) to check what it says.
  @dock.openelsewhere
  Scenario: A main panel left with a thread that's in its own panel says so
    Given the main panel has "Morning brief" selected while it's in a panel of its own
    Then the main panel says "Morning brief" is open in its own panel
    When I press "Go to it" on the main panel's note
    Then "Morning brief" is in a panel of its own, showing its transcript
    When I press "Show it here" on the main panel's note
    Then "Morning brief" isn't in a panel of its own
    And the open thread is "Morning brief"

  @dock.contexttabs
  Scenario: A panel opened as a tab beside the thread closes when another thread is picked
    When I open the thread "Morning brief"
    And I'm looking at the app
    And the agent asks to show the "updates" panel as a tab
    Then the panels are laid out as "row[threads (no title) 29% | thread+updates* 47% | highlights 24%]"
    When I open the thread "Rename the Settings tabs"
    Then the panels are laid out as "row[threads (no title) 29% | thread 47% | highlights 24%]"

  @dock.contexttabs
  Scenario: A tab dragged away from the thread stays when another thread is picked
    When I open the thread "Morning brief"
    And I'm looking at the app
    And the agent asks to show the "updates" panel as a tab
    # The ask reaches the app through the runner, so the tab may not be
    # there yet: on GitHub's Windows the move came first ("updates isn't in
    # the layout", run 43399468986).
    Then the dock has the "updates" panel
    When I move the "updates" panel to the "left" edge
    And I open the thread "Rename the Settings tabs"
    Then the dock has the "updates" panel

  @manual @dock.bars
  Scenario: A tab with a long title keeps its × in a crowded bar
    When I open a file with a long name in the pane beside Highlights
    And the pane is too narrow for the whole name
    Then the file's tab cuts its name short with "…"
    And hovering the tab shows its × on the tab, where a click closes it
