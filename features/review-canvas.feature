Feature: The review as a canvas
  As someone an agent shows design options to
  I want them laid out on a board I can drag and zoom, with the agent's notes on the pictures
  So I can see what it means, mark the parts I want to talk about, and say so

  # The standard GPUI review board; the Swift app is frozen.
  # Mike, 22 Nov 2026, after an audit of how
  # other apps show options with several pictures, picked the board with the
  # agent's tour from three mockups, the agent's notes in the Convex Explained
  # doodle style with a switch to hide them, and tools to circle, highlight or
  # pin a part that drop numbered chips in the reply. The demo review's option
  # A has two of the agent's notes on its picture and a second page with one
  # more (the mock's addCanvasMarks).
  Background:
    Given the app is connected to a runner with the demo threads
    When I open the thread "Compare account picker designs"

  @review.canvas
  Scenario: The review opens as a board, on the agent's lead and the first option
    When I open the review
    Then the review is a board on stop 1 of 7
    And the board has 3 of the agent's notes, showing

  @review.canvas
  Scenario: Next flies through every picture in the agent's order, then everything
    When I open the review
    And I press "Next (→)" in the review
    Then the review is a board on stop 2 of 7
    When I press "See everything (0)" in the review
    Then the review is a board on stop 7 of 7

  @review.canvas
  Scenario: The notes switch hides the agent's notes
    When I open the review
    And I press "Hide the agent's notes (N)" in the review
    Then the board's notes are hidden

  @review.canvas
  Scenario: A part circled on a picture is a chip in the reply and goes to the agent
    When I open the review
    And I circle a part of option A's picture on the board
    Then the board has my mark "1 circle A 0"
    And the review's reply is "[Mark 1]"

  # Mike, 23 Nov: a click in the reply box under its first line left no
  # cursor and no blue edge, as the window took the keys straight back.
  @review.canvas
  Scenario: A click anywhere in the reply box puts the cursor in it
    When I open the review
    And I click low in the review's reply box
    Then the review's reply box has the keys

  # Videos and sounds play inline on the HTML board with centered play controls
  # (no top pills), one at a time.
  @review.canvas @review.media @windows-pending @linux-pending
  Scenario: A clip plays where it sits on the board
    Given the agent shows options with several shots each
    When I open that review
    And the board flies to option "C"
    And I play option "C", shot 1 on the board
    Then the board plays a clip in place
    When I stop media on the board
    Then nothing plays on the board

  @review.canvas @review.media @windows-pending @linux-pending
  Scenario: A sound plays where it sits on the board
    Given the agent shows options with several shots each
    When I open that review
    And the board flies to option "B", shot 3
    And I play option "B", shot 3 on the board
    Then the board plays a sound in place
    When I stop media on the board
    Then nothing plays on the board

  @review.canvas @review.nav
  Scenario: The board visits every page before the next option
    Given the agent shows options with several shots each
    When I open that review
    And the board flies to option "A"
    Then the board frames option "A", shot 1
    When I press "Next (→)" in the review
    Then the board frames option "A", shot 2
    When I press "Next (→)" in the review
    Then the board frames option "A", shot 3
    When I press "Next (→)" in the review
    Then the board frames option "B", shot 1
    When I press "Back (←)" in the review
    Then the board frames option "A", shot 3

  @review.canvas @review.nav @windows-pending @linux-pending
  Scenario: A fly lands on time while the review window is out of sight
    Given the agent shows options with several shots each
    When I open that review
    And I minimise the review window
    And the board flies to option "B", shot 2

  @review.canvas @review.nav
  Scenario: Arrow keys move between pages and options on the board
    Given the agent shows options with several shots each
    When I open that review
    And the board flies to option "A"
    And I press the "right" key in the review
    Then the board frames option "A", shot 2
    When I press the "down" key in the review
    Then the board frames option "B", shot 1
    When I press the "escape" key in the review
    Then the review is a board on stop 11 of 11

  @review.canvas @review.media @windows-pending @linux-pending
  Scenario: Live HTML renders immediately without top pills and marking switches tools cleanly
    Given the agent shows options with several shots each
    When I open that review
    And the board flies to option "B", shot 2
    Then HTML option "B", shot 2 is live on the board
    When I press "Circle a part (O)" on the board
    Then the board tool is "circle"

  # Mike, 30 Nov 2026: a mouse wheel over a scrollable live HTML option should
  # scroll that page, not zoom or pan the board. Command-wheel still zooms there,
  # and so does the plain wheel once a marking tool hands the pointer to the board.
  @review.canvas @review.media @windows-pending @linux-pending @real-screen
  Scenario: A mouse wheel over scrollable live HTML scrolls the page, not the board
    Given the agent shows a scrollable HTML option
    When I open that review
    And the board flies to option "B", shot 2
    Then HTML option "B", shot 2 is live on the board
    When I turn the mouse wheel over the middle of the board
    Then HTML option "B", shot 2 scrolled its own page
    And the board kept its zoom
    When I turn the mouse wheel with Command over the middle of the board
    Then the board zoomed
    When I press "Circle a part (O)" on the board
    And I turn the mouse wheel over the middle of the board
    Then the board zoomed

  # Mike, 1 Dec 2026: a wheel over a scrollable card did nothing until he
  # clicked in it. The wheel goes through the window's own dispatch here, so
  # it runs without the real screen, and checks the page itself moved.
  @review.canvas @review.media @windows-pending @linux-pending
  Scenario: A mouse wheel over scrollable live HTML scrolls its page with nothing clicked
    Given the agent shows a scrollable HTML option
    When I open that review
    And the board flies to option "B", shot 2
    Then HTML option "B", shot 2 is live on the board
    When the mouse wheel turns over the middle of the board, with nothing clicked
    Then HTML option "B", shot 2 scrolled its own page
    And the board kept its zoom

  # 1 Dec 2026: a page a little wider than its card scrolls only sideways, and
  # an up-and-down wheel over it vanished instead of zooming the board.
  @review.canvas @review.media @windows-pending @linux-pending
  Scenario Outline: A mouse wheel over live HTML that can't scroll its way zooms the board
    Given the agent shows an HTML option <page>
    When I open that review
    And the board flies to option "B", shot 2
    Then HTML option "B", shot 2 is live on the board
    When the mouse wheel turns over the middle of the board, with nothing clicked
    Then the board zoomed

    Examples:
      | page                       |
      | that fits its card         |
      | that only scrolls sideways |

  # Mike, 2 Dec 2026: the wheel goes by whatever is under the pointer at each
  # notch. Earlier a spin stayed where it started, so carrying it onto a page
  # kept zooming and carrying it off kept the board still.
  @review.canvas @review.media @windows-pending @linux-pending @real-screen
  Scenario: A wheel carried off scrollable live HTML zooms the board straight away
    Given the agent shows a scrollable HTML option
    When I open that review
    And the board flies to option "B", shot 2
    Then HTML option "B", shot 2 is live on the board
    When I spin the mouse wheel over the middle of the board and carry on beside it
    Then HTML option "B", shot 2 scrolled its own page
    And the board zoomed

  @review.canvas @review.media @windows-pending @linux-pending @real-screen
  Scenario: A wheel carried onto scrollable live HTML scrolls it straight away
    Given the agent shows a scrollable HTML option
    When I open that review
    And the board flies to option "B", shot 2
    Then HTML option "B", shot 2 is live on the board
    When I spin the mouse wheel beside the middle of the board and carry on over it
    Then the board zoomed
    And HTML option "B", shot 2 scrolled its own page

  # Mike, 2 Dec 2026: his wheel's flick, smoothed by his Mikey Mouse tool,
  # coasts on for most of a second after his finger stops. The coasting stays
  # with what the flick began over, and a fresh flick goes to what's under the
  # pointer then, even mid-coast.
  @review.canvas @review.media @windows-pending @linux-pending @real-screen
  Scenario: A wheel flick that begins on the board keeps zooming it as the pointer coasts onto scrollable live HTML
    Given the agent shows a scrollable HTML option
    When I open that review
    And the board flies to option "B", shot 2
    Then HTML option "B", shot 2 is live on the board
    When I flick the wheel on the board beside the card and move onto the card as it coasts
    Then the board zoomed
    And HTML option "B", shot 2 kept its own page where it was

  @review.canvas @review.media @windows-pending @linux-pending @real-screen
  Scenario: A fresh wheel flick over scrollable live HTML scrolls it while the board's flick still coasts
    Given the agent shows a scrollable HTML option
    When I open that review
    And the board flies to option "B", shot 2
    Then HTML option "B", shot 2 is live on the board
    When I flick the wheel on the board beside the card, move onto the card and flick again
    Then the board zoomed
    And HTML option "B", shot 2 scrolled its own page

  @review.canvas @review.media @windows-pending @linux-pending @real-screen
  Scenario: A wheel flick that begins on scrollable live HTML keeps scrolling it as the pointer coasts off
    Given the agent shows a scrollable HTML option
    When I open that review
    And the board flies to option "B", shot 2
    Then HTML option "B", shot 2 is live on the board
    When I flick the wheel on the card and move off it as it coasts
    Then HTML option "B", shot 2 scrolled its own page
    And the board kept its zoom

  # Mike, 1 Dec 2026: a mouse wheel over a non-scrollable HTML option must zoom
  # the board rather than chaining into a vertical board pan.
  @review.canvas @review.media @windows-pending @linux-pending @real-screen
  Scenario: A mouse wheel over non-scrollable live HTML zooms the board
    Given the agent shows an HTML option that fits its card
    When I open that review
    And the board flies to option "B", shot 2
    Then HTML option "B", shot 2 is live on the board
    When I turn the mouse wheel over the middle of the board
    Then the board zoomed

  @review.canvas @review.media
  Scenario: Double-clicking HTML only looks closer and keeps its marks
    Given the agent shows options with several shots each
    When I open that review
    And I double-click HTML option "B", shot 2 on the board
    Then nothing plays on the board

  @review.canvas @review.media @windows-pending @linux-pending
  Scenario: A changed HTML file revokes live serving with a persistent dismissible media notice
    Given the agent shows options with several shots each
    When I open that review
    And the board flies to option "B", shot 2
    Then HTML option "B", shot 2 is live on the board
    And changing the HTML leaves a persistent dismissible media notice
