Feature: Links into the app from outside
  As someone whose agents work in my browser too
  I want BrowserBear's Open thread pill on an agent's tab to bring its thread up here
  So I go straight from the tab to the thread that's driving it

  Background:
    Given the app is connected to a runner with the demo threads

  @nav.deeplink
  Scenario: A threadbear link opens its thread
    When a threadbear link to "Morning brief" comes from outside the app
    Then the open thread is "Morning brief"

  @nav.deeplink
  Scenario: A threadbear link shows its thread in the Inbox view, whatever view was showing
    Given I click "Projects" in the activity bar
    When a threadbear link to "Rename the Settings tabs" comes from outside the app
    Then the sidebar shows the "inbox" view
    And the open thread is "Rename the Settings tabs"

  @nav.deeplink @remote-threads
  Scenario: A threadbear link opens another Mac's thread too
    When a threadbear link to "Check the photo library backup" comes from outside the app
    Then the open thread is "Check the photo library backup"

  # The Swift app is frozen, so it never gets settings links (AGENTS.md).
  @nav.deeplink @settings.window
  Scenario: A threadbear settings link opens Settings on General
    When I open Settings on "models"
    And the link "threadbear://settings" comes from outside the app
    Then Settings shows "general"

  @nav.deeplink @settings.window
  Scenario: A threadbear settings link opens the section it names
    When the link "threadbear://settings/models" comes from outside the app
    Then Settings shows "models"

  @nav.deeplink @settings.window
  Scenario: A settings link in a reply opens Settings too
    When I open the thread "Morning brief"
    And a reply linking "the settings" to "threadbear://settings/models" streams in
    And I click the link "the settings"
    Then Settings shows "models"

  @nav.deeplink @settings.window
  Scenario: A pinned settings link opens Settings too
    When I open the thread "Morning brief"
    And the agent pins the link "threadbear://settings/models" as "the settings"
    And I click the highlight "the settings"
    Then Settings shows "models"

  # A link is input from outside the app: anything but a thread, new-thread,
  # settings or sign-in link under the scheme (the phone's pairing link, say)
  # does nothing at all.
  @nav.deeplink
  Scenario: A threadbear link the app doesn't open does nothing
    When I open the thread "Morning brief"
    And the link "threadbear://pair?url=https%3A%2F%2Fx.convex.cloud&token=tb_1" comes from outside the app
    Then the open thread is "Morning brief"

  @nav.deeplink
  Scenario: A sign-in link opens the approval modal and Approve opens the private page signed in
    When the link "threadbear://sign-in?page=8fd09e30f5903a93471048c1c6c32d33" comes from outside the app
    Then the browser sign-in modal is open
    When I click the browser sign-in modal's "Approve" button
    Then the browser sign-in modal is closed
    And the browser opened a sign-in link for "/a/8fd09e30f5903a93471048c1c6c32d33"

  @nav.deeplink
  Scenario: Cancelling the sign-in modal opens nothing and a second link reopens it
    When the link "threadbear://sign-in?page=8fd09e30f5903a93471048c1c6c32d33" comes from outside the app
    Then the browser sign-in modal is open
    When I click the browser sign-in modal's "Cancel" button
    Then the browser sign-in modal is closed
    And no sign-in link was opened
    When the link "threadbear://sign-in?page=8fd09e30f5903a93471048c1c6c32d33" comes from outside the app
    Then the browser sign-in modal is open

  @nav.deeplink
  Scenario: Copy link in the sign-in modal copies the one-use link
    When the link "threadbear://sign-in?page=8fd09e30f5903a93471048c1c6c32d33&owner=1" comes from outside the app
    Then the browser sign-in modal is open
    When I click the browser sign-in modal's "Copy link" button
    Then the clipboard holds a sign-in link for "/a/8fd09e30f5903a93471048c1c6c32d33?owner=1"
