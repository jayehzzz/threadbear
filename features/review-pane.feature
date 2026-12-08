Feature: A design review beside its thread
  As someone an agent shows design options to (its show_options)
  I want them in the pane beside the thread, one at a time
  So I can look at one and say what I think in the thread's own message box, and the agent knows which one I mean

  # The reviewPane experiment (runner/src/experiments/reviewPane.md). Mike,
  # 4 Dec 2026, picked it from four rounds of sketches: one option at a time
  # in the pane on the right, a strip of small pictures along the bottom to
  # flick between them and tick, the agent's notes under each picture with its
  # marks on the picture, and the message box knowing which one is on show, as
  # it knows the Storybook story.
  #
  # A Mac only for now: the option's page is the sealed web view the
  # comparison board uses there (review_window/html_canvas.rs), so on Windows
  # and Linux the card still opens the window.
  #
  # The demo review has four options: A, B and C to pick from, and D for
  # reference only. Option A has two pictures (the mock's addCanvasMarks).
  Background:
    Given the app is connected to a runner with the demo threads
    When I open the thread "Compare account picker designs"

  @review.pane @windows-pending @linux-pending
  Scenario: The review's card opens it beside the thread, on its first option
    When I press "Compare 4 images"
    Then the review is beside the thread on option "A"
    And the message box says I'm looking at "A · Auto account › 1 of 2"

  @review.pane @windows-pending @linux-pending
  Scenario: A small picture on the strip shows that option
    When I press "Compare 4 images"
    And I show "B · One picker" in the review beside the thread
    Then the review is beside the thread on option "B"
    And the message box says I'm looking at "B · One picker"

  @review.pane @windows-pending @linux-pending
  Scenario: A message carries which option is on show, once, and closes the review
    When I note the dock widths before opening the review
    And I press "Compare 4 images"
    And I show "B · One picker" in the review beside the thread
    And I type "Why is the menu so long?" in the composer
    And I press Return
    Then my last message says "Why is the menu so long?" and "(Looking at \"B. One picker\" in the review \"Account picker\")"
    And the message box doesn't say what I'm looking at
    And the review beside the thread is closed
    And the dock widths are back to how they were

  @review.pane @windows-pending @linux-pending
  Scenario: A tick shows over the message box, and Return sends it as the review's answer
    When I press "Compare 4 images"
    And I tick "C · Account pools" in the review beside the thread
    Then the message box holds the pick "C · Account pools"
    When I type "C, please." in the composer
    And I press Return
    Then the transcript shows my message "Review: Account picker"
    And a review card says "images · answered"
    And the message box holds no picks
    And the review beside the thread is closed

  @review.pane @windows-pending @linux-pending
  Scenario: Opening a review widens the sidebar, shrinks the threads list, and sending puts both back
    When I note the dock widths before opening the review
    And I press "Compare 4 images"
    Then the review beside the thread widened the sidebar and narrowed the threads list
    When I tick "C · Account pools" in the review beside the thread
    And I type "C, please." in the composer
    And I press Return
    Then the review beside the thread is closed
    And the dock widths are back to how they were

  @review.pane @windows-pending @linux-pending
  Scenario: Ticking it again takes it back
    When I press "Compare 4 images"
    And I tick "C · Account pools" in the review beside the thread
    And I tick "C · Account pools" in the review beside the thread
    Then the message box holds no picks

  # Mike, 5 Dec: the strip didn't show which one the agent recommends. A
  # "Recommended" chip with its gold star sits on that option's picture.
  @review.pane @windows-pending @linux-pending
  Scenario: The agent's pick is marked on the strip
    When I press "Compare 4 images"
    Then "C" is marked recommended in the review beside the thread

  @review.pane @windows-pending @linux-pending
  Scenario: An option there for reference has no tick
    When I press "Compare 4 images"
    Then "Moving mid-thread" can't be ticked in the review beside the thread

  @review.pane @windows-pending @linux-pending
  Scenario: The pen on the bar hides the agent's marks, and shows them again
    When I press "Compare 4 images"
    Then the agent's marks are showing in the review beside the thread
    When I press the pen on the review's bar
    Then the agent's marks are hidden in the review beside the thread
    When I press the pen on the review's bar
    Then the agent's marks are showing in the review beside the thread

  @review.pane @windows-pending @linux-pending
  Scenario: The comparison window is still there, from the bar
    When I press "Compare 4 images"
    And I show "B · One picker" in the review beside the thread
    And I open the comparison window from the review's bar
    Then the review window is open on option "B"
