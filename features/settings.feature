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
  @settings.window @mac-pending
  Scenario: Settings opens About Threadbear where there's no menu bar
    When I open Settings
    And I press "About Threadbear" in Settings
    Then the About window opens

  # A scripted Swift app's arrow keys go only to a text box (`arrow`), so the
  # list's arrows are checked on the GPUI app.
  @settings.window
  Scenario: Up and down move through Settings' sections
    When I open Settings
    And I press the down arrow in Settings
    Then Settings shows "appearance"
    When I press the down arrow in Settings
    Then Settings shows "notifications"
    When I press the up arrow in Settings
    Then Settings shows "appearance"

  @settings.window
  Scenario: Searching Settings finds sections across tabs and jumps straight to them
    When I open Settings
    And I search Settings for "quiet"
    Then Settings search lists "Quiet inbox"
    When I press "Open Notifications settings" in Settings
    Then Settings shows "notifications"
    And Settings search is empty

  # The Swift app's Settings is an AppKit form: a scripted click on one of its
  # controls starts a tracking loop that waits for a real mouse-up, so the
  # command never answers. Those scenarios are driven on the GPUI app only.
  @settings.general
  Scenario: Turning off Keep the Mac awake changes the runner's setting
    When I open Settings
    Then Settings says the Mac is kept awake
    When I press "Stop your Mac sleeping on its own while a thread is working" in Settings
    Then Settings says the Mac isn't kept awake

  # The Swift app is frozen, so it never gets this switch (AGENTS.md).
  @settings.general
  Scenario: Turning on full sync changes the runner's setting
    When I open Settings on "devices"
    Then Settings says full sync is off
    When I press "Send tool output and diffs to your Convex deployment" in Settings
    Then Settings says full sync is on

  @settings.general
  Scenario: Turning on Quiet inbox changes the runner's setting
    When I open Settings on "notifications"
    Then Settings says Quiet inbox is off
    When I press "Archive finished threads of yours when a model judges you didn't need to see the reply" in Settings
    Then Settings says Quiet inbox is on

  # A pull request a thread opens has its auto-fix wand on from the start
  # (Settings.prAutoFix, on unless turned off; Mike, 10 Dec 2026).
  @settings.general
  Scenario: Turning off fixing pull requests a thread opens changes the runner's setting
    When I open Settings on "code-review"
    Then Settings says pull requests a thread opens are fixed
    When I press "Turn on the auto-fix wand for each pull request a thread opens" in Settings
    Then Settings says pull requests a thread opens aren't fixed

  # Which repos that's in: the gh login's own, plus the ones named here, less
  # the ones named in Never (Settings.prAutoFixAlso and prAutoFixNever;
  # Mike, 11 Dec 2026, after it turned itself on for a work repo's PR).
  @settings.general
  Scenario: Naming repos sets where pull requests a thread opens are fixed
    When I open Settings on "code-review"
    Then Settings says pull requests are also fixed in ""
    When I type "acme, me/tools acme" as the repos pull requests are also fixed in
    Then Settings says pull requests are also fixed in "acme | me/tools"
    When I type "acme/secret" as the repos pull requests are never fixed in
    Then Settings says pull requests are never fixed in "acme/secret"
    And Settings says pull requests are also fixed in "acme | me/tools"

  # An email reaching a thread nobody is watching holds it on Auto
  # (Settings.outsideHold, on unless turned off; only Mike can change it,
  # never a thread's key; Mike, 11 Dec 2026).
  @settings.general
  Scenario: Turning off holding a thread after an email changes the runner's setting
    When I open Settings on "general"
    Then Settings says a thread is held after an email
    When I press "Put a thread on Auto after an email reaches it, until you write there" in Settings
    Then Settings says a thread isn't held after an email

  @settings.models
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

  @settings.general
  Scenario: A reviewer can be taken off the list of who reviews code
    When I open Settings on "code-review"
    Then Settings lists the reviewers "codex, claude"
    When I press "Take Codex off the list" in Settings
    Then Settings lists the reviewers "claude"

  # Add Reviewer opens the model picker every model choice opens (6 Dec 2026).
  @settings.general
  Scenario: A reviewer is added by picking its model
    When I open Settings on "code-review"
    Then Settings lists the reviewers "codex, claude"
    When I pick "Opus 5.5" from Add Reviewer in Settings
    Then Settings lists the reviewers "codex, claude, claude"

  # Appearance's accent and spacing (Mike picked them, 17 Nov). The Swift app
  # is frozen, so it never gets them (AGENTS.md).
  @settings.general
  Scenario: Picking an accent and Compact spacing changes how Threadbear looks
    When I open Settings on "appearance"
    Then Settings says the accent is "system"
    When I press "Use Plum as the accent" in Settings
    Then Settings says the accent is "plum"
    When I press "Rows and turns closer together" in Settings
    Then Settings says the spacing is compact

  @settings.general
  Scenario: Picking a custom accent hex remembers it across preset switches and warns when low contrast
    When I open Settings on "appearance"
    And I press "Always dark, whatever the system is set to" in Settings
    And I set the custom accent hex to "#E8006A"
    Then Settings says the accent is "custom"
    And Settings says the custom accent is "#e8006a"
    And Settings says there is no accent contrast warning
    When I set the custom accent hex to "not-a-hex"
    Then Settings says the custom accent is "#e8006a"
    When I press "Use Plum as the accent" in Settings
    Then Settings says the accent is "plum"
    And Settings says the custom accent is "#e8006a"
    When I set the custom accent hex to "#111111"
    Then Settings says there is an accent contrast warning

  @settings.general
  Scenario: Picking a background preset or custom hex applies to that look and refuses unreadable colours
    When I open Settings on "appearance"
    And I press "Always dark, whatever the system is set to" in Settings
    And I press "Use Pure black as the background" in Settings
    Then Settings says the dark background is "#000000"
    And Settings says the window background is "#000000"
    When I set the custom background hex to "#ffffff"
    Then Settings says the dark background is "#000000"
    And Settings says there is a background contrast warning
    When I set the custom background hex to "#120c18"
    Then Settings says the dark background is "#120c18"
    And Settings says the window background is "#120c18"
    And Settings says there is no background contrast warning
    When I press "Always light, whatever the system is set to" in Settings
    And I press "Use Paper as the background" in Settings
    Then Settings says the light background is "#faf6ee"
    And Settings says the window background is "#faf6ee"
    When I press "Always dark, whatever the system is set to" in Settings
    Then Settings says the window background is "#120c18"
