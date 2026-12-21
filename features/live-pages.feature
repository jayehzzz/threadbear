Feature: Live pages
  As someone whose agents keep making little HTML pages
  I want one list of every page I've been shown or opened
  So I can find one again without remembering which thread it was in

  # The Live pages list (docs/protocol/connection.md, `artifacts.list`): the
  # GPUI app only. The mock's seven pages (TB_MOCK_PAGES_LIST, seeded with
  # @live-pages) are two in Walkies, three in Threadbear and two in no
  # project: one shared and holding data, one private, two opened only once,
  # one whose file has gone and one that is only a web copy.

  Background:
    Given the app is connected to a runner with the demo threads

  @livepages.page @live-pages
  Scenario: One list interleaves projects by time, newest first
    When I click "Live pages" in the activity bar
    Then the sidebar shows the "livepages" view
    And the activity bar's "Live pages" button counts 7
    And the Live pages list in order reads "Share button colours, Settings tabs mockup, Release notes 0.4 preview, Scratch chart, Walk sharing RSVP, Storage options compared, Launch party invite"
    And the Live pages list shows "Walk sharing RSVP" as "Walkies"
    And the Live pages list shows "Share button colours" as "Walkies"
    And the Live pages list shows "Release notes 0.4 preview" as "Threadbear"
    And the Live pages list shows "Storage options compared" as "Threadbear"
    And the Live pages list shows "Scratch chart" as ""
    And the tooltip of the page "Walk sharing RSVP" names the thread "Add dark mode to the dashboard"

  @livepages.page @live-pages
  Scenario: The filter hides the pages opened only once
    When I open the Live pages page
    Then the Live pages filter is off
    When I click the Live pages filter
    Then the Live pages filter is on
    And the Live pages list in order reads "Share button colours, Release notes 0.4 preview, Walk sharing RSVP, Storage options compared, Launch party invite"
    And the Live pages list doesn't show "Settings tabs mockup"
    And the Live pages list doesn't show "Scratch chart"
    When I click the Live pages filter
    Then the Live pages list in order reads "Share button colours, Settings tabs mockup, Release notes 0.4 preview, Scratch chart, Walk sharing RSVP, Storage options compared, Launch party invite"

  @livepages.page @live-pages
  Scenario: Typing in the search narrows the list by title
    When I open the Live pages page
    And I search the Live pages list for "rsvp"
    Then the Live pages list in order reads "Walk sharing RSVP"
    And the Live pages list shows "Walk sharing RSVP" as "Walkies"
    When I search the Live pages list for "no such page"
    Then the Live pages list says "No pages match."
    When I search the Live pages list for ""
    Then the Live pages list in order reads "Share button colours, Settings tabs mockup, Release notes 0.4 preview, Scratch chart, Walk sharing RSVP, Storage options compared, Launch party invite"

  @livepages.page @live-pages
  Scenario: Live pages opens on the overview and the rail returns to it
    When I open the Live pages page
    Then the Live pages overview shows "7 Pages, 2 Projects, 2 Shared, 1 Private links, 2 With data tables, 1 Web only"
    When I pick the live page "Share button colours"
    Then the main panel shows the live page "Share button colours" from "share-button-colours.html"
    When I pick the live page "Release notes 0.4 preview"
    Then the main panel shows the live page "Release notes 0.4 preview" from "release-notes.html"
    And the page "Release notes 0.4 preview" is still counted as opened 4 times
    When I search the Live pages list for "rsvp"
    Then the main panel shows the live page "Release notes 0.4 preview" from "release-notes.html"
    When I click "Live pages" in the activity bar
    Then the Live pages overview shows "7 Pages, 2 Projects, 2 Shared, 1 Private links, 2 With data tables, 1 Web only"

  @livepages.page @live-pages
  Scenario: A saved copy opens inside the app and only opens externally on request
    When I open the Live pages page
    And I pick the live page "Launch party invite"
    Then the main panel has loaded the saved page "Launch party invite"
    And nothing was opened in the browser
    When I press the main panel's "Open this page on the web"
    Then "https://pages.example.test/a/q2launch" was opened in the browser
    When I press the main panel's "Change who can open this link"
    And I choose "Remove web copy" in the menu
    Then the Live pages list doesn't show "Launch party invite"
    And the activity bar's "Live pages" button counts 6
    And the Live pages overview shows "6 Pages, 2 Projects, 1 Shared, 1 Private links, 1 With data tables, 0 Web only"

  @livepages.page @live-pages
  Scenario: A file moves after the list arrives and the web copy takes its place
    When I open the Live pages page
    And the runner moves the local RSVP file without refreshing the list
    And I pick the live page "Walk sharing RSVP"
    Then the main panel has loaded the saved page "Walk sharing RSVP"
    And nothing was opened in the browser

  @livepages.page @live-pages
  Scenario: Open in Side Pane falls back to the main viewer if the file moved
    When I open the thread "Rename the Settings tabs"
    And I open the Live pages page
    And the runner moves the local RSVP file without refreshing the list
    And I choose "Open in Side Pane" from the menu of the page "Walk sharing RSVP"
    Then the main panel has loaded the saved page "Walk sharing RSVP"
    And nothing was opened in the browser

  @livepages.page @live-pages @web-runtime
  Scenario: A private saved copy runs in the same viewer after switching pages
    Given the web runtime is installed
    When I open the Live pages page
    And I pick the live page "Launch party invite"
    Then the local page in the pane is titled "Party invite ready"
    When I press the main panel's "Change who can open this link"
    And I choose "Private" in the menu
    Then the page "Launch party invite" has a lock in the list
    When I pick the live page "Scratch chart"
    And I pick the live page "Launch party invite"
    Then the local page in the pane is titled "Party invite ready"
    And nothing was opened in the browser

  @livepages.page @live-pages
  Scenario: A page whose file has gone can only be taken off the list
    When I open the Live pages page
    And I pick the live page "Storage options compared"
    Then the main panel offers "Remove from list" for "Storage options compared"
    When I press the main panel's "Take this page off the list"
    Then the Live pages list doesn't show "Storage options compared"
    And nothing on the Live pages page is waiting on the runner

  @livepages.page @live-pages
  Scenario: A row's right-click menu is its own, and opens the page beside the thread
    When I open the thread "Rename the Settings tabs"
    And I open the Live pages page
    And I right-click the visible pane row "Show Share button colours"
    Then exactly one context menu offers "Open in Side Pane | Copy Link"
    When I press Escape
    Then no right-click menu is open
    And the menu of the page "Scratch chart" offers "Remove from List"
    And the menu of the page "Share button colours" doesn't offer "Remove from List"
    When I choose "Open in Side Pane" from the menu of the page "Share button colours"
    Then the open thread is "Rename the Settings tabs"
    And the page file "share-button-colours.html" is open in a tab beside the thread
    And the page "Share button colours" is still counted as opened 3 times

  @livepages.panel @live-pages
  Scenario: A thread in a project has that project's pages on the right rail
    When I open the thread "Add dark mode to the dashboard"
    Then the right rail has a "This project's live pages" button
    When I click "This project's live pages" in the right rail
    Then the project's Live pages panel lists only "Share button colours, Walk sharing RSVP"
    When I click the panel's page "Walk sharing RSVP"
    Then the page file "walk-rsvp.html" is open in a tab beside the thread
    And the page "Walk sharing RSVP" is still counted as opened 6 times

  @livepages.panel @live-pages
  Scenario: A thread in no project has no Live pages panel
    When I open the thread "Export last quarter's invoices as CSV"
    Then the right rail has a "Files" button
    And the activity bar's "Live pages" button counts 7
    And the right rail has no "This project's live pages" button

  @livepages.anything @live-pages
  Scenario: Open Anything finds a page by its title once something is typed
    When I press "k" with "cmd"
    Then the Open Anything box is up
    And the box has no "Live pages" group
    When I type "rsvp" in the Open Anything box
    Then the box lists "Walk sharing RSVP | Walkies · Shared" under "Live pages"
    When I press the down arrow until the box's pick is "Walk sharing RSVP"
    And I press Return in the Open Anything box
    Then the sidebar shows the "livepages" view
    And the main panel shows the live page "Walk sharing RSVP" from "walk-rsvp.html"
    And the page "Walk sharing RSVP" is counted as opened 7 times

  @livepages.anything @live-pages
  Scenario: ⌘Return on a page in Open Anything opens it beside the thread
    When I open the thread "Rename the Settings tabs"
    And I press "k" with "cmd"
    And I type "release notes 0.4 preview" in the Open Anything box
    And I press the down arrow until the box's pick is "Release notes 0.4 preview"
    And I press ⌘Return in the Open Anything box
    Then the open thread is "Rename the Settings tabs"
    And the page file "release-notes.html" is open in a tab beside the thread
    And the page "Release notes 0.4 preview" is counted as opened 5 times

  @livepages.page @live-pages
  Scenario: A page opened from a thread's reply is counted on the list
    When I open the thread "Rebuild the three landing pages"
    And a reply with the live page "Drawn mockup" at "mockups/drawn.html" streams in
    And I click the live page bar
    Then the page "drawn.html" is counted as opened 1 times
    And the activity bar's "Live pages" button counts 8

  @livepages.page @live-pages-off
  Scenario: When the runner keeps no Live pages list there is no button, no panel and no group
    When I open the thread "Add dark mode to the dashboard"
    Then the runner keeps no Live pages list
    And the right rail has a "Files" button
    And the activity bar has no "Live pages" button
    And the right rail has no "This project's live pages" button
    When I ask for the Live pages page
    Then the sidebar shows the "inbox" view
    When I press "k" with "cmd"
    And I type "rsvp" in the Open Anything box
    Then the box has no "Live pages" group
