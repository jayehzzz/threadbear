Feature: Starting a thread on Cloud
  As someone who wants a thread to go on with my Mac off
  I want to pick Cloud and send, and set it up right there the first time
  So I never have to go and find a setup page before I can ask for something

  # The mock's Cloud isn't set up at first, and nothing moves on until a step
  # says so (MOCK_CLOUD in its server.mjs).
  Background:
    Given the app is connected to a runner with the demo threads

  @cloud.runs-on @cloud-start
  Scenario: Runs on offers Cloud before it's set up, and once it is
    When I start a new thread
    Then Runs on lists "[ ] Cloud - Set up…"
    When I pick "Cloud" in Runs on
    Then Runs on lists "[x] Cloud - Set up…"
    And the note under the box says "Starts in misc on Cloud. You'll set Cloud up after you send."
    When Cloud is "booting"
    Then Runs on lists "[x] Cloud - Setting up…"
    When Cloud is "ready"
    Then Runs on lists "[x] Cloud"
    And the note under the box says "Starts in misc on Cloud."

  @cloud.runs-on @cloud-start
  Scenario: Cloud can be where new threads start, and is gone from Runs on with its experiment off
    When I start a new thread
    And I make "Cloud" the default in Runs on
    Then Runs on lists "[x] Cloud * - Set up…"
    When the cloud experiment is turned off
    And I start a new thread
    Then Runs on has no "Cloud"
    And Runs on lists "[x] This Mac"

  @cloud.card @cloud-start
  Scenario: From sending to a machine being made, all in the thread
    When I send "Fix the flaky move test" on Cloud
    Then the runner was asked for a thread on Cloud
    And the thread is waiting with "Fix the flaky move test"
    And the cloud card says "Cloud runs in your own Fly account" with "Connect Fly, Run on this Mac"
    When the runner holds Cloud's answers
    And I press "Connect Fly" on the cloud card
    Then the cloud card is busy with "Connect Fly"
    When the runner lets Cloud's answers through
    Then the browser is sent to "https://fly.io/app/auth/cli/mock"
    And the cloud card says "Waiting for fly.io" with "Open the page again, Cancel"
    When Fly says who can pay
    Then the cloud card says "Who pays for Cloud?" with "Use Personal, Cancel"
    And the cloud card lists "[x] Personal (sam-lee) - Card on file, [-] Acme (acme) - No card yet, [ ] Personal (sam-old) - Card on file"
    When I choose "Personal (sam-old)" on the cloud card
    And I press "Use Personal" on the cloud card
    Then the cloud card says "Let Cloud use this Mac's Claude logins?" with "Allow and create Cloud, Create without them, Back"
    And the cloud card mentions "sam@example.com and sam@work.example"
    When I press "Allow and create Cloud" on the cloud card
    Then the cloud card says "Creating Cloud" with "Cancel and delete it"
    And the runner was asked to make Cloud for "org_old" with this Mac's logins
    When Cloud is "booting"
    Then the cloud card mentions "Installing Claude Code"

  @cloud.card @cloud-start
  Scenario: With no Claude login here it says where to add one
    Given this Mac has no Claude logins for Cloud
    When I send "Fix the flaky move test" on Cloud
    And Fly says who can pay
    And I press "Use Personal" on the cloud card
    Then the cloud card says "Create Cloud on Personal (sam-lee)?" with "Create Cloud, Back"
    And the cloud card mentions "Settings > Runners"
    When I press "Back" on the cloud card
    And I press "Cancel" on the cloud card
    Then the cloud card says "Cloud runs in your own Fly account" with "Connect Fly, Run on this Mac"

  @cloud.card @cloud-start
  Scenario: What went wrong is said in the card, and can be tried again
    When I send "Fix the flaky move test" on Cloud
    And the runner will refuse Cloud with "Couldn't reach Fly."
    And I press "Connect Fly" on the cloud card
    Then the cloud card's error is "Couldn't reach Fly."
    When Cloud failed with "Fly couldn't make the machine."
    Then the cloud card says "Cloud couldn't be set up" with "Try again, Run on this Mac"
    And the cloud card mentions "Fly couldn't make the machine."
    When I press "Try again" on the cloud card
    Then the cloud card says "Waiting for fly.io" with "Open the page again, Cancel"

  @cloud.card @cloud-start
  Scenario: Cancelling a machine being made asks first
    Given Cloud is "creating"
    When I send "Fix the flaky move test" on Cloud
    And I press "Cancel and delete it" on the cloud card
    Then a dialog offers "Keep Going | Stop and Delete"
    When I press "Stop and Delete" in the dialog
    Then the cloud card says "Cloud is being deleted" with "Try again, Run on this Mac"

  @cloud.card @cloud-start
  Scenario: Two threads waiting share one setup
    When I send "Fix the flaky move test" on Cloud
    And I start a new thread
    And I send "Port the usage chart" on Cloud
    And Fly says who can pay
    And I press "Use Personal" on the cloud card
    And I open the thread "Fix the flaky move test"
    Then the cloud card says "Let Cloud use this Mac's Claude logins?" with "Allow and create Cloud, Create without them, Back"

  @cloud.card @cloud-start
  Scenario: Cloud signs in to GitHub with a code
    Given Cloud is "ready"
    When I send "Fix the flaky move test" on Cloud
    Then the cloud card says "Starting on Cloud" with ""
    When the waiting threads are at "github"
    Then the cloud card says "Cloud needs GitHub to fetch acme/website" with "Connect GitHub, Run on this Mac"
    When I press "Connect GitHub" on the cloud card
    Then the cloud card shows the code "WDJB-MJHT"
    When I press "Copy code and open GitHub" on the cloud card
    Then the browser is sent to "https://github.com/login/device"
    When the waiting threads are at "failed"
    Then the cloud card says "This didn't start on Cloud" with "Try again, Run on this Mac"
    When I press "Try again" on the cloud card
    Then the cloud card says "Starting on Cloud" with ""

  @cloud.card @cloud-start
  Scenario: Run on this Mac starts the thread here
    When I send "Fix the flaky move test" on Cloud
    And I press "Run on this Mac" on the cloud card
    Then there's no cloud card
    And "Fix the flaky move test" has started here, its message there once

  @cloud.moved @cloud-start
  Scenario: Once it's on Cloud the thread there takes this one's place, with what I was typing
    Given Cloud is "ready"
    When I send "Fix the flaky move test" on Cloud
    And I type "and the one after it" in the composer
    And the waiting threads start on Cloud
    Then the open thread is the one on Cloud, and never went blank
    And the composer says "and the one after it"
    And there's no cloud card

  @cloud.moved @cloud-start
  Scenario: A thread I'm not looking at moves without taking me to it
    Given Cloud is "ready"
    When I send "Fix the flaky move test" on Cloud
    And I type "and the one after it" in the composer
    And I start a new thread
    And the waiting threads start on Cloud
    Then the row "Fix the flaky move test" is on the runner "On Cloud"
    And I'm still on the new-thread page
    When I open the thread "Fix the flaky move test"
    Then the composer says "and the one after it"

  @cloud.moved @cloud-start
  Scenario: A thread in a panel of its own stays in its panel
    Given Cloud is "ready"
    When I send "Fix the flaky move test" on Cloud
    And I open "Fix the flaky move test" in a new panel
    And the waiting threads start on Cloud
    Then "Fix the flaky move test" is in one panel of its own, on Cloud

  @cloud.settings @cloud-start
  Scenario: Settings says how Cloud is, and deletes it once I've said yes
    Given Cloud is "ready"
    When I open Settings on "runners"
    Then Settings says Cloud is "Ready" with "Delete Cloud…"
    And Settings has Cloud's "Paid for by: Personal on Fly, Region: London (lhr)"
    When I click "Delete Cloud…" in Settings
    And I click "Delete Cloud" in Settings
    Then Settings says Cloud is "Being deleted" with ""
    When Fly won't delete Cloud
    Then Settings' Cloud mentions "Delete the app threadbear-5f0c2a9b71de4c3aa812 on fly.io"
    When I click "I've deleted it" in Settings
    Then Settings has no Cloud

  @cloud.settings @cloud-start
  Scenario: A Cloud that's still there can be deleted with the experiment off
    Given Cloud is "ready"
    When the cloud experiment is turned off
    And I open Settings on "runners"
    Then Settings says Cloud is "On Fly" with "Delete Cloud…"
