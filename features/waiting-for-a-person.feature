Feature: A thread waiting for someone
  As someone whose threads often stop until a person writes back
  I want to see who a thread is waiting for, and what they said when they do
  So I never have to work out why it's asleep, or what woke it

  Background:
    Given the app is connected to a runner with the demo threads
    And "Add dark mode to the dashboard" waits for Priya to send the test files

  @transcript.personwait
  Scenario: The thread ends in a card saying who it waits for
    When I open the thread "Add dark mode to the dashboard"
    Then the thread ends in a card saying "Waiting for Priya to send the test files"
    And the waiting card says it "Wakes on an email or direct message, or"
    And the thread doesn't say Done

  @transcript.personwait
  Scenario: Its row says the same, and the latest it waits
    When the "hibernating" section is unfolded
    Then the "Hibernating" section lists "Add dark mode to the dashboard"
    And the row "Add dark mode to the dashboard" is in "Waiting for Priya to send the test files"
    And the row "Add dark mode to the dashboard" says "by " on the right

  @transcript.personwait
  Scenario: With nothing watching for the reply, the card says so
    Given nothing is watching for the reply "Add dark mode to the dashboard" waits for
    When I open the thread "Add dark mode to the dashboard"
    Then the waiting card says it "Wakes "
    And the waiting card says "Threadbear isn't watching for the reply here."

  @transcript.personwait
  Scenario: Wake now brings it back
    When I open the thread "Add dark mode to the dashboard"
    And I press "Wake now" on the waiting card
    Then the waiting card is gone
    And the "Inbox" section lists "Add dark mode to the dashboard"

  @transcript.reply
  Scenario: Their message takes the card's place
    When I open the thread "Add dark mode to the dashboard"
    And Priya sends "Here are the test files." on Slack to "Add dark mode to the dashboard"
    Then the thread shows Priya's Slack message "Here are the test files."
    And the waiting card is gone
    And the row "Add dark mode to the dashboard" is in "Priya replied"
    And her message opens with "Open in Slack"

  @transcript.reply
  Scenario: The wrong message goes back to waiting
    When I open the thread "Add dark mode to the dashboard"
    And Priya sends "Lunch?" on Slack to "Add dark mode to the dashboard"
    And I say it's not the one
    Then the thread ends in a card saying "Waiting for Priya to send the test files"
    And the "Hibernating" section lists "Add dark mode to the dashboard"

  @transcript.reply
  Scenario: Only the message that woke it now can be sent back
    When I open the thread "Add dark mode to the dashboard"
    And Priya sends "Lunch?" on Slack to "Add dark mode to the dashboard"
    And I say it's not the one
    Then the thread ends in a card saying "Waiting for Priya to send the test files"
    When Priya sends "Here are the test files." on Slack to "Add dark mode to the dashboard"
    Then the thread shows Priya's Slack message "Here are the test files."
    And only her latest message can be sent back
