Feature: Acting on a thread from its sidebar row
  As someone working through the inbox
  I want to star, hibernate, archive and otherwise handle a thread right there
  So I don't have to open each one to deal with it

  Background:
    Given the app is connected to a runner with the demo threads

  @sidebar.row.hoverbuttons
  Scenario: Hovering a row swaps its time for its buttons
    When I hover the row "Morning brief"
    Then the row "Morning brief" offers the buttons "Star: keep at the top, Hibernate, Archive"

  @sidebar.row.hoverbuttons
  Scenario: Starring from the row's button moves it to Starred at once
    When I hover the row "Morning brief"
    And I press the row button "Star: keep at the top"
    Then the "Starred" section lists "Morning brief"
    And the "Inbox" section doesn't list "Morning brief"

  @sidebar.row.hoverbuttons
  Scenario: Archiving from the row's button takes it out of the inbox
    When I hover the row "Morning brief"
    And I press the row button "Archive"
    Then the "Inbox" section doesn't list "Morning brief"
    And the "Archived" section lists "Morning brief"

  @sidebar.row.hoverbuttons
  Scenario: An archived row offers Unarchive and Delete, and Unarchive brings it back
    Given the "archived" section is unfolded
    And the "inbox" section is folded away
    When I hover the row "Write the Quick Ask README"
    Then the row "Write the Quick Ask README" offers the buttons "Unarchive, Delete chat…"
    When I press the row button "Unarchive"
    Then the "Archived" section doesn't list "Write the Quick Ask README"

  # Another Mac's thread is deleted through Convex, which has no delete
  # (runner/src/parity.ts), so its Delete is greyed out and names that Mac.
  @sidebar.row.hoverbuttons @remote-threads
  Scenario: Another Mac's archived row greys out Delete and names that Mac
    When I hover the row "Tidy the media drive"
    And I press the row button "Archive"
    And the "archived" section is unfolded
    And the "inbox" section is folded away
    And I hover the row "Tidy the media drive"
    Then the row "Tidy the media drive" offers the buttons "Unarchive, Delete it on mac-mini"

  @sidebar.newthread
  Scenario: The compose button leaves the open thread for a new one
    Given I open the thread "Morning brief"
    When I press the row button "Start a new thread"
    Then no thread is open

  @sidebar.row.menu
  Scenario: Right-clicking a row offers what can be done to it
    When I right-click the row "Morning brief"
    Then the row's menu offers "Rename | Star | Hibernate | Archive | Copy thread id"

  # The Swift app's is AppKit's own menu, which takes Escape by itself; its
  # script can't press a key into one.
  @sidebar.row.menu
  Scenario: Escape closes a row's right-click menu
    When I right-click the row "Morning brief" and leave its menu open
    Then a right-click menu is open
    When I press Escape
    Then no right-click menu is open

  # Rename in a row's menu used to open the thread and edit the title in its
  # panel's bar, which isn't there when that panel's title is hidden. The
  # Swift app's menu still does that.
  @sidebar.row.menu
  Scenario: Rename in a row's menu renames that thread without opening it
    When I open the thread "Rename the Settings tabs"
    And I right-click the row "Morning brief" and leave its menu open
    And I choose "Rename" in the menu
    Then the rename box is open
    When I type "Evening brief" where the cursor is
    And I press Return
    Then the rename box is closed
    And the sidebar lists "Evening brief"
    And the open thread is "Rename the Settings tabs"

  @sidebar.row.menu
  Scenario: Escape in the rename box leaves the name as it was
    When I open the thread "Rename the Settings tabs"
    And I right-click the row "Morning brief" and leave its menu open
    And I choose "Rename" in the menu
    Then the rename box is open
    When I type "Evening brief" where the cursor is
    And I press Escape
    Then the rename box is closed
    And the sidebar lists "Morning brief"
    And the open thread is "Rename the Settings tabs"

  @sidebar.hibernate.presets
  Scenario: The Hibernate menu lists when to bring it back
    When I open the Hibernate menu for "Morning brief"
    Then the menu lists "1 hour | Tomorrow, 9 am | Next Monday, 9 am | Pick a time… | Wake when…"

  @sidebar.hibernate.presets
  Scenario: While a restart is waiting, the menu offers coming back after it
    Given a runner restart is waiting
    When I open the Hibernate menu for "Morning brief"
    Then the menu lists "Until the runner restarts"

  @sidebar.hibernate.presets
  Scenario: Choosing a preset hibernates the thread
    When I open the Hibernate menu for "Morning brief"
    And I choose "1 hour" in the menu
    Then the "Inbox" section doesn't list "Morning brief"
    And the "Hibernating" section lists "Morning brief"

  @sidebar.hibernate.presets
  Scenario: A preset's inbox button hibernates it till then or the Inbox emptying
    When I open the Hibernate menu for "Morning brief"
    And I choose the inbox button on "1 hour" in the menu
    Then the "Inbox" section doesn't list "Morning brief"
    And the "Hibernating" section lists "Morning brief"
    And the runner was asked to wake "Morning brief" when the Inbox empties

  @sidebar.hibernate.presets
  Scenario: A second thread can wake at the time I picked for the first
    When I open the Hibernate menu for "Morning brief"
    And I choose "Pick a time…" in the menu
    And I confirm the suggested time in the calendar
    Then the "Hibernating" section lists "Morning brief"
    When I open the Hibernate menu for "Draft the release notes for 0.4"
    And I choose the time from the calendar directly in the menu
    Then "Morning brief" and "Draft the release notes for 0.4" have the same wake time

  # Editing the calendar and time field still needs a person.
  @manual @sidebar.hibernate.pick
  Scenario: Pick a time hibernates the thread until a date and time
    When I open the Hibernate menu for "Morning brief"
    And I choose "Pick a time…" in the menu
    Then the Hibernate dialog shows a month calendar and a separate time field
    And I pick tomorrow at 9:00
    Then the "Hibernating" section lists "Morning brief"

  @manual @sidebar.hibernate.pick
  Scenario: An earlier time today can be corrected in the Hibernate dialog
    When I open the Hibernate menu for "Morning brief"
    And I choose "Pick a time…" in the menu
    And I choose an earlier time today and press Hibernate
    Then the Hibernate dialog says "That time has already gone. Pick a later one."
    And its chosen day and time remain available to edit

  @sidebar.hibernate.wake
  Scenario: Wake when puts it away in my own words
    When I ask to wake the thread "Morning brief" "next time I talk about woodworking"
    Then the "Hibernating" section lists "Morning brief"
    And the row "Morning brief" says "woodworking" on the right
