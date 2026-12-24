Feature: Plugins
  As someone whose repos come with their own buttons and panels
  I want to see what a plugin is for, and agree to what it can do once
  So a new one never does more than I agreed to

  # The Plugins page (docs/protocol/plugins.md, the `plugins` experiment): the
  # GPUI app only. The mock's plugins (TB_MOCK_PLUGINS, seeded with @plugins):
  # Walkies suggests Walkies stats, and Threadbear Storybook and Release tools
  # (Full access). Added already: Rust checks, whose 1.4.0 wants to do more;
  # Worktrees, which updated itself to 2.0.2; Tandem (Full access); and Dev
  # server, a folder that has never been turned on.

  Background:
    Given the app is connected to a runner with the demo threads

  @plugins.page @plugins
  Scenario: The page lists what you've added and what your repos suggest
    When I open the Plugins page
    Then the sidebar shows the "plugins" view
    And the Plugins list reads "Needs you: Rust checks | On: Worktrees, Tandem | Off: Dev server | Suggested: Walkies stats, Storybook, Release tools"
    And the plugin "Rust checks" is listed with "Wants to do more"
    And the plugin "Worktrees" is listed with "Which worktrees have work left"
    And the plugin "Tandem" is listed as Full access
    And only the plugin "Rust checks" has a dot

  @plugins.detail @plugins
  Scenario: A suggested plugin says what it's for, and turning it on asks once what it may do
    When I open the Plugins page
    And I pick the plugin "Walkies stats"
    Then the plugin's page is titled "Walkies stats"
    And the plugin's page says "Live numbers from production"
    And the plugin's page says "you notice a bad deploy before anyone writes in"
    And the plugin's page says "Open Walkies stats on the right of a Walkies thread"
    And the plugin's page says "From the Walkies repo"
    And the picture of the plugin has the button "Website" and the rows "Walks started today, New walkers, Failed payments, Average walk"
    And the plugin's page has no "What it can do"
    When I press "Turn on" on the plugin's page
    Then the plugin's sheet asks "Turn on Walkies stats in Walkies?"
    And the sheet lists under "It will be able to":
      | Run, by itself npx convex run --prod stats:overview       |
      | Open, when you press “Website” https://walkies.example/   |
      | See the thread's title                                    |
    And the sheet says it can't do anything else
    When I press "Turn on" on the sheet
    Then the plugin's switch is on
    And the plugin's page is titled "Walkies stats"
    And the plugin is on for "/Users/alex/dev/walkies"
    And the plugin's page has "What it can do"
    And the Plugins list reads "Needs you: Rust checks | On: Worktrees, Tandem, Walkies stats | Off: Dev server | Suggested: Storybook, Release tools"

  @plugins.detail @plugins
  Scenario: Cancelling turns nothing on
    When I open the Plugins page
    And I pick the plugin "Storybook"
    Then the picture of the plugin has "Story tests" after the turn
    When I press "Turn on" on the plugin's page
    Then the plugin's sheet asks "Turn on Storybook in Threadbear?"
    And the sheet lists under "It will be able to":
      | Run “Story tests” after a turn that changes “src/**/*.stories.tsx”, and tell the agent if it fails npx test-storybook |
      | Show the page http://localhost:6006                                                                                   |
    When I press "Cancel" on the sheet
    Then no plugin's sheet is up
    And the Plugins list reads "Needs you: Rust checks | On: Worktrees, Tandem | Off: Dev server | Suggested: Walkies stats, Storybook, Release tools"

  @plugins.updates @plugins
  Scenario: One that wants to do more waits for you, and Allow and update clears its dot
    Then the activity bar's "Plugins" button has the accent dot
    When I open the Plugins page
    Then the plugin's page is titled "Rust checks"
    And the plugin's page says "Version 1.4.0 wants to do more than you allowed. You still have 1.3.0, and it works."
    When I press "Review" on the plugin's page
    Then the plugin's sheet asks "Let Rust checks do more?"
    And the sheet lists under "With 1.4.0 it would also be able to":
      | + Run, by itself cargo audit --json |
      | + Show links to github.com          |
    And the sheet lists under "As it can now":
      | Run, by itself cargo clippy --message-format=json |
    When I press "Allow and update" on the sheet
    Then the plugin's versions read "1.4.0, you allowed it | 1.3.0, you turned it on"
    And the activity bar's "Plugins" button has no accent dot
    And the Plugins list reads "On: Rust checks, Worktrees, Tandem | Off: Dev server | Suggested: Walkies stats, Storybook, Release tools"

  @plugins.updates @plugins
  Scenario: Staying on the version you have stops it asking, and it can still be allowed
    When I open the Plugins page
    And I press "Stay on 1.3.0" on the plugin's page
    Then the activity bar's "Plugins" button has no accent dot
    And the Plugins list reads "On: Rust checks, Worktrees, Tandem | Off: Dev server | Suggested: Walkies stats, Storybook, Release tools"
    And the plugin "Rust checks" is listed with "You put off an update"
    And the plugin's page says "You still have 1.3.0, and it works."
    When I press "Review" on the plugin's page
    And I press "Allow and update" on the sheet
    Then the plugin's versions read "1.4.0, you allowed it | 1.3.0, you turned it on"

  @plugins.updates @plugins
  Scenario: Going back to the version before, and using the new one again
    When I open the Plugins page
    And I pick the plugin "Worktrees"
    Then the plugin's versions read "2.0.2, went in by itself | 2.0.1, you turned it on"
    When I press "Go back" beside version "2.0.1"
    Then the plugin's versions start with "2.0.1, you went back to it"
    And the plugin's page says "You went back from 2.0.2"
    When I press "Use again" beside version "2.0.2"
    Then the plugin's versions start with "2.0.2, you went back to it"
    And the plugin's page doesn't say "You went back from"

  @plugins.detail @plugins
  Scenario: One that only reads git goes on for every project without asking again
    When I open the Plugins page
    And I pick the plugin "Worktrees"
    Then the plugin is on for "/Users/alex/dev/walkies, /Users/alex/code/threadbear"
    When I turn the plugin on for every project
    Then the plugin is on for every project
    And no plugin's sheet is up

  @plugins.detail @plugins
  Scenario: A plugin that runs a project's commands by itself can't be turned on without a project
    When I open the Plugins page
    And I pick the plugin "Dev server"
    Then "Turn on" on the plugin's page is held back by "Pick at least one project first"
    When I press "Turn on" on the plugin's page
    Then no plugin's sheet is up
    When I give the plugin the project "/Users/alex/dev/walkies"
    Then "Turn on" on the plugin's page can be pressed
    When I give the plugin the project "/Users/alex/code/threadbear"
    And I press "Turn on" on the plugin's page
    Then the plugin's sheet asks "Turn on Dev server in walkies and threadbear?"
    When I press "Turn on" on the sheet
    Then the plugin's switch is on
    And the plugin is on for "/Users/alex/dev/walkies, /Users/alex/code/threadbear"
    When I take the plugin off "walkies"
    Then the plugin is on for "/Users/alex/code/threadbear"

  @plugins.detail @plugins
  Scenario: A project can be picked from the ones you work in
    When I open the Plugins page
    And I pick the plugin "Dev server"
    And I press "Add a project" on the plugin's page
    And I choose "/Users/alex/code/threadbear" in the menu
    Then "Turn on" on the plugin's page can be pressed

  @plugins.detail @plugins
  Scenario: A Full access suggestion is only added, and its own page warns before it's on
    When I open the Plugins page
    And I pick the plugin "Release tools"
    Then the plugin's page is marked Full access
    When I press "Add" on the plugin's page
    Then the Plugins list reads "Needs you: Rust checks | On: Worktrees, Tandem | Off: Dev server, Release tools | Suggested: Walkies stats, Storybook"
    And no plugin's sheet is up
    When I press "Turn on" on the plugin's page
    Then the plugin's sheet asks "Turn on Release tools?"
    And the sheet warns of Full access
    And the sheet lists under "Skills it gives your agents":
      | Cut a release |
    And the sheet promises nothing it can't do
    When I press "Turn on" on the sheet
    Then the plugin's switch is on

  @plugins.updates @plugins
  Scenario: One trusted for its skills before wants your OK for what it adds
    When the plugin "tandem" was trusted before its buttons were seen
    And I open the Plugins page
    And I pick the plugin "Tandem"
    Then the Plugins list reads "Needs you: Rust checks, Tandem | On: Worktrees | Off: Dev server | Suggested: Walkies stats, Storybook, Release tools"
    And the plugin's page says "It wants to add buttons and panels to your threads. Everything else in it works as before."
    When I press "Review" on the plugin's page
    Then the plugin's sheet asks "Let Tandem add to your threads everywhere?"
    When I press "Allow" on the sheet
    Then the Plugins list reads "Needs you: Rust checks | On: Worktrees, Tandem | Off: Dev server | Suggested: Walkies stats, Storybook, Release tools"

  @plugins.detail @plugins
  Scenario: The suggested ones can go on together, with one yes to each one's list
    When I open the Plugins page
    And I press "Turn on all" beside Suggested
    Then the plugin's sheet asks "Turn on 2 plugins?"
    And the sheet lists under "Walkies stats":
      | On in /Users/alex/dev/walkies                             |
      | Run, by itself npx convex run --prod stats:overview       |
      | Open, when you press “Website” https://walkies.example/   |
      | See the thread's title                                    |
    And the sheet lists under "Storybook":
      | On in /Users/alex/code/threadbear                                                                                     |
      | Run “Story tests” after a turn that changes “src/**/*.stories.tsx”, and tell the agent if it fails npx test-storybook |
      | Show the page http://localhost:6006                                                                                   |
    When I press "Turn them on" on the sheet
    # Full access is still agreed to on a page of its own.
    Then the Plugins list reads "Needs you: Rust checks | On: Worktrees, Tandem, Walkies stats, Storybook | Off: Dev server | Suggested: Release tools"
    When I pick the plugin "Walkies stats"
    Then the plugin is on for "/Users/alex/dev/walkies"
    When I pick the plugin "Storybook"
    Then the plugin is on for "/Users/alex/code/threadbear"

  @plugins.detail @plugins
  Scenario: Turning them on together, one that changed meanwhile stays off and says so
    When I open the Plugins page
    And I press "Turn on all" beside Suggested
    Then the plugin's sheet asks "Turn on 2 plugins?"
    # The app hasn't heard, so it's the runner that says no.
    When the plugin "Storybook"'s files change
    And I press "Turn them on" on the sheet
    Then the Plugins list reads "Needs you: Rust checks | On: Worktrees, Tandem, Walkies stats | Off: Dev server | Suggested: Storybook, Release tools"
    And the Plugins page says no with "Storybook isn't on: The plugin changed since it was shown. Look at it again."

  @plugins.detail @plugins
  Scenario: You only agree to what you were reading
    When I open the Plugins page
    And I pick the plugin "Storybook"
    And I press "Turn on" on the plugin's page
    Then the plugin's sheet asks "Turn on Storybook in Threadbear?"
    # The app hears of it with the sheet still up.
    When the plugin "Storybook"'s files change and the app is told
    And I press "Turn on" on the sheet
    Then the Plugins page says no with "It changed while you were reading, so nothing was done. Look at it again."
    # The app hasn't heard, so it's the runner that says no.
    When I press "Turn on" on the plugin's page
    And the plugin "Storybook"'s files change
    And I press "Turn on" on the sheet
    Then the Plugins page says no with "The plugin changed since it was shown. Look at it again."
    When I press "Turn on" on the plugin's page
    And I press "Turn on" on the sheet
    Then the plugin's switch is on

  @plugins.detail @plugins
  Scenario: A list too long for the sheet is read to its end before a yes
    When I open the Plugins page
    And I pick the plugin "Storybook"
    And the plugin "Storybook" asks for more than the sheet can show
    And I press "Turn on" on the plugin's page
    Then the plugin's sheet asks "Turn on Storybook in Threadbear?"
    And the sheet can't be said yes to before its end
    When I press "Turn on" on the sheet
    Then the plugin's switch is on

  @plugins.detail @plugins
  Scenario: Switching one off, and removing it after being asked
    When I open the Plugins page
    And I pick the plugin "Worktrees"
    And I switch the plugin off
    Then the Plugins list reads "Needs you: Rust checks | On: Tandem | Off: Worktrees, Dev server | Suggested: Walkies stats, Storybook, Release tools"
    When I press "Remove" on the plugin's page
    And I press "Remove" in the dialog
    Then the Plugins list reads "Needs you: Rust checks | On: Tandem | Off: Dev server | Suggested: Walkies stats, Storybook, Release tools"
    And no plugin is picked

  @plugins.page @plugins
  Scenario: Adding a folder shows it before anything runs
    When I open the Plugins page
    And I add the plugin folder "/Users/alex/plugins/not-one"
    Then the plugin's page is titled "not-one"
    And the plugin's page has no switch
    When I add the plugin folder "/Users/alex/photos"
    Then the Plugins page says no with "No plugin.json in that folder."

  @plugins.page @plugins-off
  Scenario: With no Plugins page on the runner there's no button and no page
    When I ask for the Plugins page
    Then the sidebar shows the "inbox" view
    And the activity bar has no "Plugins" button
