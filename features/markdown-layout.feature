Feature: Tables and lists fit their words
  Background:
    Given the app is connected to a runner with the demo threads
    When I open the thread "Morning brief"

  @rich.table
  Scenario: A short table stays compact when the window gets wider
    When a reply with a short table and a list streams in
    Then the short table has a compact width
    When I widen the window around the short table
    Then the short table keeps its width

  @rich.blocks
  Scenario: List items have room between their lines
    When a reply with a short table and a list streams in
    Then the list items have six points between their lines

  @rich.table
  Scenario: A wide table breaks out symmetrically on a wide window while prose stays narrow
    When I choose "Collapse Threads" from the menu bar
    And I make the window wide enough for table breakout
    And a reply with prose, a wide table and a short table streams in
    Then the wide table extends past both sides of the prose while the short table stays aligned

  @rich.table
  Scenario: A wide table keeps readable columns and scrolls sideways on a narrow pane
    When I narrow the window around the wide table
    And a reply with prose, a wide table and a short table streams in
    Then the wide table keeps its headers on one line and overflows sideways instead of crushing them
    When I swipe sideways over the wide table to reveal its trailing columns
    Then the wide table scrolls sideways to show its trailing column without starting a page swipe
    When I hold the middle mouse button over the wide table and drag right
    Then the wide table scrolls back to show its first column
