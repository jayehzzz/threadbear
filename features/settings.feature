Feature: Settings
  As someone who wants Threadbear set up my way
  I want the runner's settings in one window, each saying what it's for
  So I can change the few that matter here, and ask an agent for the rest

  Background:
    Given the app is connected to a runner with the demo threads

  @settings.window
  Scenario: Settings opens on General, and another section can be picked
    When I open Settings
    Then Settings shows "general"
    When I open Settings on "models"
    Then Settings shows "models"

  # Windows and Linux have no menu bar, so About Threadbear sits at the foot
  # of Settings' sections there. macOS keeps it in the app menu (menus.feature).
  @settings.window @mac-pending @swift-pending
  Scenario: Settings opens About Threadbear where there's no menu bar
    When I open Settings
    And I press "About Threadbear" in Settings
    Then the About window opens

  # A scripted Swift app's arrow keys go only to a text box (`arrow`), so the
  # list's arrows are checked on the GPUI app.
  @settings.window @swift-pending
  Scenario: Up and down move through Settings' sections
    When I open Settings
    And I press the down arrow in Settings
    Then Settings shows "models"
    When I press the down arrow in Settings
    Then Settings shows "pools"
    When I press the up arrow in Settings
    Then Settings shows "models"

  # The Swift app's Settings is an AppKit form: a scripted click on one of its
  # controls starts a tracking loop that waits for a real mouse-up, so the
  # command never answers. Those scenarios are driven on the GPUI app only.
  @settings.general @swift-pending
  Scenario: Turning off Keep the Mac awake changes the runner's setting
    When I open Settings
    Then Settings says the Mac is kept awake
    When I press "Stop your Mac sleeping on its own while a thread is working" in Settings
    Then Settings says the Mac isn't kept awake

  # The Swift app is frozen, so it never gets this switch (AGENTS.md).
  @settings.general @swift-pending
  Scenario: Turning on full sync changes the runner's setting
    When I open Settings
    Then Settings says full sync is off
    When I press "Send tool output and diffs to your Convex deployment" in Settings
    Then Settings says full sync is on

  @settings.general @swift-pending
  Scenario: Turning on Quiet inbox changes the runner's setting
    When I open Settings
    Then Settings says Quiet inbox is off
    When I press "Archive finished threads of yours when a model judges you didn't need to see the reply" in Settings
    Then Settings says Quiet inbox is on

  @settings.models @swift-pending
  Scenario: A private folder can be taken off
    When I open Settings on "models"
    Then Settings lists the private folder "~/dev/clients/acme"
    When I press "Stop keeping this folder private" in Settings
    Then Settings lists no private folders

  @settings.models
  Scenario: Small jobs can run on the Codex pool
    When I open Settings on "models"
    Then Settings offers the small jobs pool "Codex"
    And Settings offers the small jobs pool "Claude"

  @settings.general @swift-pending
  Scenario: A reviewer can be taken off the list of who reviews code
    When I open Settings
    Then Settings lists the reviewers "codex, claude"
    When I press "Take Codex off the list" in Settings
    Then Settings lists the reviewers "claude"

  # Appearance's accent and spacing (Mike picked them, 17 Nov). The Swift app
  # is frozen, so it never gets them (AGENTS.md).
  @settings.general @swift-pending
  Scenario: Picking an accent and Compact spacing changes how Threadbear looks
    When I open Settings
    Then Settings says the accent is "system"
    When I press "Use Plum as the accent" in Settings
    Then Settings says the accent is "plum"
    When I press "Rows and turns closer together" in Settings
    Then Settings says the spacing is compact
