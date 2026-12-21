Feature: Settings › Connectors
  As someone using connectors across agents
  I want to see which services are signed in, and sign one back in from there
  So an agent never stalls on a service I didn't know had signed out

  Background:
    Given the app is connected to a runner with the demo threads

  @connectors.panel
  Scenario: Each service says whether it's signed in, and a signed-out one has Connect
    When I open Settings on "connectors"
    Then Settings › Connectors' heading is "Connectors"
    And Settings › Connectors lists "Notion: Signed in"
    And Settings › Connectors lists "Sentry: Signed out [Connect]"
    And Settings › Connectors lists "  The sign-in expired."

  @connectors.panel
  Scenario: It says when the gateway can't be reached, and catches up once it's back
    When I open Settings on "connectors"
    And the gateway can't be reached
    Then Settings › Connectors lists "Can't reach mac-mini: timed out."
    When every service on the gateway is signed in
    Then Settings › Connectors lists "Sentry: Signed in"
    And Settings › Connectors doesn't list "Can't reach mac-mini: timed out."

  @connectors.panel
  Scenario: My accounts appear together before the services I can add
    When I open Settings on "connectors"
    Then Settings › Connectors lists "Services you can add on this device [Show]"
    And Settings › Connectors lists "Gmail · Personal: Signed in [Manage] [Remove]"
    And Settings › Connectors lists "Gmail · Personal · Same account in Codex [Apply]"
    And Settings › Connectors lists "List labels"
    And Settings › Connectors lists "Notion: Signed in"
    And Settings › Connectors doesn't list "DeepWiki [Add]"
    When I press "Show or hide services" in Settings
    Then Settings › Connectors lists "DeepWiki [Add]"

  @connectors.panel
  Scenario: With no accounts yet I can add a service straight away
    Given I have no connectors yet
    When I open Settings on "connectors"
    Then Settings › Connectors lists "Gmail [Add]"
    And Settings › Connectors lists "DeepWiki [Add]"
    And Settings › Connectors doesn't list "Services you can add on this device [Show]"
    And Settings › Connectors doesn't list "No Connectors gateway is set up for this runner."
    When I press "Add Gmail" in Settings
    Then Settings › Connectors lists "Gmail: Signed out [Connect] [Remove]"
    And Settings › Connectors lists "DeepWiki [Add]"

  @connectors.panel
  Scenario: Slack needs an app of my own, and an agent sets it up with me
    Given I have no connectors yet
    And Slack needs an app of my own
    When I open Settings on "connectors"
    Then Settings › Connectors lists "Slack: Needs your own Slack app [Set up with an agent]"
    And Settings › Connectors doesn't list "Slack [Add]"
    When I press "Start a thread that helps you make your own Slack app" in Settings
    Then the thread "Set up Slack" is open

  @connectors.panel
  Scenario: I can reconnect on a shared host and see each account once
    Given the same host reports my connectors both ways
    When I open Settings on "connectors"
    Then Settings › Connectors lists "Gmail (Work): Signed out [Connect]"
    And Settings › Connectors lists "Gmail (Personal): Signed in [Manage]"
    And Settings › Connectors lists "Team docs: Signed in [Manage]"
    And Settings › Connectors doesn't list "Gmail (Personal): Signed in"
    And Settings › Connectors doesn't list "Gmail (Work): Signed out"
    And Settings › Connectors doesn't list "DeepWiki [Add]"
    When I press "Open Gmail (Work)" in Settings
    Then Settings › Connectors lists "Gmail (Work): Signed in [Manage]"
