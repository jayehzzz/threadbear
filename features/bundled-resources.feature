Feature: Pictures and diagrams travel with the app
  As someone running an installed copy of Threadbear
  I want its own pictures and diagram renderer to come with it
  So they still work away from the source checkout

  # desktop/scripts/spec.sh runs GPUI from a private folder containing only
  # the executable and its web helper, without shared/art or shared/rich.
  # The artwork checks inspect the rendered pixels, not just an image label.

  Background:
    Given the app is connected to a runner with the demo threads

  @schedule.page
  Scenario: The installed app shows the Scheduled illustration
    When I click "Scheduled" in the activity bar
    Then the Scheduled page is in place of the thread
    And the home-page illustration "The bear winding a big alarm clock, beside a calendar" is drawn

  @librarian.page
  Scenario: The installed app shows the Librarian illustration
    When I click "Librarian" in the activity bar
    Then the Librarian page is in place of the thread
    And the home-page illustration "The librarian bear, filing a card in a card catalogue" is drawn

  @rich.mermaid @web-runtime
  Scenario: The installed app draws a diagram with its bundled renderer
    Given the web runtime is installed
    When I open the thread "Morning brief"
    And a reply with a mermaid diagram streams in
    Then the reply shows its mermaid block drawn
