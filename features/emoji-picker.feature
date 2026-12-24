Feature: Finding an emoji by its name with :
  As someone who types emoji by name everywhere else
  I want : and a few letters to list the emoji in the message box
  So I can put one in without leaving the keyboard

  Background:
    Given the app is connected to a runner with the demo threads
    And I open the thread "Morning brief"

  @composer.emoji
  Scenario: Typing : and a name lists the emoji, and Return puts the first one in
    When I type "thanks :h" in the composer
    Then the emoji list is closed
    When I type "eart" in the composer
    Then the emoji list's pick is "❤️"
    And the emoji list has "😍"
    When I press Return
    Then the composer says "thanks ❤️ "
    And the emoji list is closed

  @composer.emoji
  Scenario: The arrows move the pick, and the ones I pick come first next time
    When I type ":heart" in the composer
    And I press the down arrow
    Then the emoji list's pick is "😍"
    When I press Return
    Then the composer says "😍 "
    When I type ":he" in the composer
    Then the emoji list's pick is "😍"

  @composer.emoji
  Scenario: Clicking an emoji in the list puts it in
    When I type "nice :tad" in the composer
    And I click "🎉" in the emoji list
    Then the composer says "nice 🎉 "

  @composer.emoji
  Scenario: Esc leaves the name as words, however it's carried on
    When I type "see :heart" in the composer
    Then the emoji list's pick is "❤️"
    When I press Escape
    Then the emoji list is closed
    When I type "_e" in the composer
    Then the emoji list is closed
    And the composer says "see :heart_e"

  @composer.emoji
  Scenario: Closing a whole name swaps the emoji in, and undo brings the name back
    When I type "shipped :tada" in the composer
    And I type ":" in the composer
    Then the composer says "shipped 🎉"
    When I undo in the composer
    Then the composer says "shipped :tada:"

  @composer.emoji
  Scenario: Times, links and code don't open it
    When I type "at 10:30" in the composer
    Then the emoji list is closed
    When I type "`x :heart" in the composer, replacing what's there
    Then the emoji list is closed
