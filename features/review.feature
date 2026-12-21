Feature: Design reviews
  As someone an agent shows design options to (its show_options)
  I want every review card, link and pending-reviews bar to open the review beside the thread
  So I can jump straight to any option, answer it, and look back at what was sent

  # The demo thread's review has four options, each one picture: A, B and C to
  # pick from, C the agent's pick, and D for reference only.
  Background:
    Given the app is connected to a runner with the demo threads
    When I open the thread "Compare account picker designs"

  @review.pane @transcript.review
  Scenario: The card opens the review on its first option
    When I press "Compare 4 images"
    Then the review is beside the thread on option "A"

  # The card shows each option's small picture and name, and a click on one
  # opens the review pane on it.
  @review.pane @transcript.review
  Scenario: An option's picture on the card opens the review on that option
    When I press the picture of "C. Account pools" on the review's card
    Then the review is beside the thread on option "C"

  @review.pane @transcript.review
  Scenario: Reopening from another picture starts the review there
    When I press the picture of "C. Account pools" on the review's card
    Then the review is beside the thread on option "C"
    When I close the "Account picker" review beside the thread
    And I press the picture of "B. One picker" on the review's card
    Then the review is beside the thread on option "B"

  # Beside Highlights in a narrow window the two tabs don't both fit at full
  # length: the review's tab cuts its title short and keeps its × on screen,
  # rather than the strip running it past the bar's buttons (10 Dec 2026).
  @review.pane @dock.bars
  Scenario: The review's tab keeps its × in a narrow window
    When the window is 900 by 640 points
    And I press the picture of "C. Account pools" on the review's card
    Then the review is beside the thread on option "C"
    When I close the "Account picker" review beside the thread

  @review.pane
  Scenario: A review: link in the agent's reply opens that review
    When I follow the link "review:review_account" in the agent's last reply
    Then the review is beside the thread on option "A"

  @review.pane @card.needsyou
  Scenario: A review: link on an ask in the composer opens that review
    When I send "Which one? Pick a design"
    Then the card in the composer asks "Pick one of the account picker designs"
    When I press link 1 of ask 1 on the card
    Then the review is beside the thread on option "A"

  @header.pendingreviews
  Scenario: The bar over the thread says how many reviews are waiting
    Then the bar over the thread says "Review design options (1)"

  @header.pendingreviews
  Scenario: The bar's list opens a review that's waiting
    When I press the bar's "Review design options (1)"
    And I press the review "Account picker" in the bar's list
    Then the review is beside the thread on option "A"

  @review.picks
  Scenario: Answering a review locks it so nothing can be changed after
    When I press "Compare 4 images"
    And I tick "C · Account pools" in the review beside the thread
    And I type "C, please." in the composer
    And I press Return
    Then the review beside the thread is closed
    And the transcript shows my message "Review: Account picker"
    When I press "Open review"
    Then the review beside the thread is answered with "C"
