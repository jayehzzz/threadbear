Feature: The keys, shown while ⌘ is held
  As someone learning the app's keys
  I want each button's key to show beside it while I hold ⌘
  So I can learn them at a glance without them printed on the buttons all the time

  Background:
    Given the app is connected to a runner with the demo threads

  @nav.hints
  Scenario: Holding ⌘ shows each button's key beside it, and letting go puts them away
    Then no keys show beside the buttons
    When I hold ⌘
    Then the keys show beside the buttons: "Threads ⌘1 | Scheduled ⌘2 | Projects ⌘3 | Librarian ⌘4 | Recipes ⌘5 | Live pages ⌘6 | Settings ⌘, | Search ⌘K | New thread ⌘N | Back ⌘[ | Forward ⌘] | Message ⌘L | Attach ⇧⌘A | Next inbox ⌥⌘↓ | Needs you ⌥⇧⌘↓ | Terminal ⌘J | Panels ⌥⌘P | Sidebar ⌘/"
    When I let go of ⌘
    Then no keys show beside the buttons

  @nav.hints
  Scenario: Holding ⌘ on a finished thread shows Archive, Find, Copy and Highlights too
    When I open the thread "Tidy the imports in the uploader"
    And I hold ⌘
    Then the keys show beside the buttons: "Archive ⌘E | Highlights ⌥⌘P | Find ⌘F | Copy ⇧⌘C"
    When I let go of ⌘
    Then no keys show beside the buttons

  @nav.hints @linux-pending @windows-pending
  Scenario: Archiving shows the Undo button with ⌘Z
    When I open the thread "Tidy the imports in the uploader"
    And I archive the open thread
    And I hold ⌘
    Then the keys show beside the buttons: "Undo ⌘Z"
    When I let go of ⌘
    Then no keys show beside the buttons

  @nav.hints
  Scenario: A key changed in shortcuts.json shows as it's changed
    When shortcuts.json gives "newThread" the key "cmd+u"
    And I hold ⌘
    Then the keys show beside the buttons: "New thread ⌘U"

  # The Swift app's scripted keys go straight to the menu bar
  # (`performKeyEquivalent`), past the event watch that puts the keys away,
  # so only the GPUI app can be pressed through here.
  @nav.hints
  Scenario: Using ⌘ for a shortcut puts the keys away
    When I hold ⌘
    And I press "1" with "cmd"
    Then no keys show beside the buttons
