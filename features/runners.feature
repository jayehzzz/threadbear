Feature: The runners' cards in Settings › Runners
  As someone whose threads run on more than one machine
  I want to see which machines are up, what they run and what's running on each
  So I can tell where my threads are and whether a machine needs a look

  Background:
    Given the app is connected to a runner with the demo threads

  @runners.panel
  Scenario: Each runner says it's up, for how long, and the commit it runs
    When I open Settings on "runners"
    Then Settings › Runners says "All online"
    And Settings › Runners shows "laptop" online on "c4d90ca"
    And Settings › Runners shows "mac-mini" online on "51ae514"

  @runners.panel
  Scenario: A runner's details show its CPU, memory and disk
    When I open Settings on "runners"
    And I open mac-mini's details in Settings › Runners
    And the runners send their figures
    Then Settings › Runners shows "Memory 7.4 of 8 GB (high)" under "mac-mini"
    And Settings › Runners shows "Disk 41 GB free" under "mac-mini"
    And Settings › Runners shows "Apple M1, macOS 27.1" under "mac-mini"
    When I close mac-mini's details in Settings › Runners
    Then Settings › Runners shows no figures under "mac-mini"

  @runners.panel @remote-threads
  Scenario: A runner lists the threads running on it, and one opens from there
    When I open Settings on "runners"
    Then Settings › Runners shows "> Render the shed walkthrough" under "mac-mini"
    When I press "Open Render the shed walkthrough" in Settings › Runners
    Then the open thread is "Render the shed walkthrough"

  # Another runner's Claude logins get a year-long token from here: that
  # runner runs claude setup-token, the page opens in the browser, and the
  # code it ends on comes back from the clipboard. The Swift app is frozen
  # and never had it. The login's buttons can be below the window's fold,
  # so a press scrolls to them as a person would.
  @runners.panel
  Scenario: A year-long token for another runner's login
    Given the window is 1024 by 675 points
    When I open Settings on "runners"
    And I open mac-mini's details in Settings › Runners
    Then Settings › Runners offers a year-long token for "alex@example.com" under "mac-mini"
    When I press "Make a year-long token for alex@example.com on mac-mini" in Settings › Runners
    Then Settings › Runners shows "  Approve it in your browser, press Copy code on the page it ends on, then Paste code." under "mac-mini"
    And the app opened the claude.ai page for that token
    When I copy "abcdefgh123#SomeoneElsesState0000"
    And I press "Send the code you copied from the page to that runner" in Settings › Runners
    Then Settings › Runners shows "  That isn't the code from this page." under "mac-mini"
    When I copy "abcdefgh123#MockState0123456789abcdef"
    And I press "Send the code you copied from the page to that runner" in Settings › Runners
    Then Settings › Runners shows "  Year-long token made." under "mac-mini"

  # Another runner can use this Mac's Claude logins: the switch sends the ones
  # with year-long tokens there, sealed to that runner's key, and keeps them
  # up to date; off takes them back off. The click shows at once and takes no
  # more clicks until this Mac's runner says how it went. The Swift app is
  # frozen and never had it.
  @runners.panel
  Scenario: Using this Mac's Claude logins on another runner
    Given the window is 1024 by 675 points
    And the runner holds shared logins
    When I open Settings on "runners"
    And I open mac-mini's details in Settings › Runners
    Then Settings › Runners shows "Use this Mac's Claude logins: off" under "mac-mini"
    When I press "Send this Mac's Claude logins with year-long tokens to mac-mini" in Settings › Runners
    Then Settings › Runners shows "Use this Mac's Claude logins: on (busy)" under "mac-mini"
    And Settings › Runners shows "  Sending this Mac's logins…" under "mac-mini"
    When the runner lets the shared logins through
    Then Settings › Runners shows "Use this Mac's Claude logins: on" under "mac-mini"
    And Settings › Runners shows "  From this Mac: me@example.com" under "mac-mini"
    And Settings › Runners shows "  Signed in there already: alex@example.com" under "mac-mini"
    When I press "Take this Mac's Claude logins off mac-mini" in Settings › Runners
    Then Settings › Runners shows "Use this Mac's Claude logins: off" under "mac-mini"

  # Which computers get this Mac's memory (your rules and memory notes) is
  # this Mac's choice: one switch a runner, off until you switch it on. Off,
  # that runner stops getting them and removes the copy it has. The click
  # shows at once and takes no more clicks until this Mac's runner says the
  # backend has it; refused, the switch goes back and the error bar says why.
  @runners.panel
  Scenario: Choosing which computers get this Mac's memory
    Given the window is 1024 by 675 points
    And the runner holds the memory switch
    When I open Settings on "runners"
    And I open mac-mini's details in Settings › Runners
    Then Settings › Runners shows "Get this Mac's memory: off" under "mac-mini"
    And Settings › Runners shows "  Not chosen yet, so it gets none of them. Anything it has from before stays." under "mac-mini"
    When I press "On: mac-mini gets your rules and memory notes." in Settings › Runners
    Then Settings › Runners shows "Get this Mac's memory: on (busy)" under "mac-mini"
    And Settings › Runners shows "  Switching on…" under "mac-mini"
    When the runner lets the memory switch through
    Then Settings › Runners shows "Get this Mac's memory: on" under "mac-mini"
    And Settings › Runners shows "  Gets your rules and memory notes." under "mac-mini"
    When I press "On: mac-mini gets your rules and memory notes." in Settings › Runners
    Then Settings › Runners shows "Get this Mac's memory: off" under "mac-mini"
    And Settings › Runners shows "  Gets none of them. Its copy is removed when it next checks in on an up to date Threadbear." under "mac-mini"
    When the runner refuses the next memory switch
    And I press "On: mac-mini gets your rules and memory notes." in Settings › Runners
    Then the error bar says "Runner runner_mini hasn't connected yet: set this once it has."
    And Settings › Runners shows "Get this Mac's memory: off" under "mac-mini"

  # A runner nobody has chosen for may hold a copy from before there was a
  # switch. Remove its copy says off outright, so it never has to be switched
  # on first, which would send it everything new in between. It shows a
  # spinner and takes no more clicks until this Mac's runner says the backend
  # has it, then goes, as the runner is switched off; refused, it comes back
  # and the error bar says why.
  @runners.panel
  Scenario: Removing a never-chosen computer's copy of this Mac's memory
    Given the window is 1024 by 675 points
    And the runner holds the memory switch
    When I open Settings on "runners"
    And I open mac-mini's details in Settings › Runners
    Then Settings › Runners shows "  Not chosen yet, so it gets none of them. Anything it has from before stays." under "mac-mini"
    And Settings › Runners shows "  Remove its copy" under "mac-mini"
    When the runner refuses the next memory switch
    And I press "Tell mac-mini to delete the rules and memory notes it has from this Mac." in Settings › Runners
    Then Settings › Runners shows "Get this Mac's memory: off (busy)" under "mac-mini"
    And Settings › Runners shows "  Removing its copy…" under "mac-mini"
    And Settings › Runners shows "  Remove its copy (busy)" under "mac-mini"
    When the runner lets the memory switch through
    Then the error bar says "Runner runner_mini hasn't connected yet: set this once it has."
    And Settings › Runners shows "  Remove its copy" under "mac-mini"
    And Settings › Runners shows "  Not chosen yet, so it gets none of them. Anything it has from before stays." under "mac-mini"
    When I press "Tell mac-mini to delete the rules and memory notes it has from this Mac." in Settings › Runners
    Then Settings › Runners shows "Get this Mac's memory: off" under "mac-mini"
    And Settings › Runners shows "  Gets none of them. Its copy is removed when it next checks in on an up to date Threadbear." under "mac-mini"
    And Settings › Runners no longer shows "  Remove its copy" under "mac-mini"

  # A refusal means what the card shows may be out of date, so the switches
  # are asked for again: a runner whose key was revoked meanwhile has no
  # switch any more, and its stale one goes instead of staying as it was.
  @runners.panel
  Scenario: A refused memory switch is looked up again, so a revoked runner's goes
    Given the window is 1024 by 675 points
    When I open Settings on "runners"
    And I open mac-mini's details in Settings › Runners
    Then Settings › Runners shows "Get this Mac's memory: off" under "mac-mini"
    When mac-mini's runner key is revoked elsewhere
    And I press "On: mac-mini gets your rules and memory notes." in Settings › Runners
    Then the error bar says "Runner runner_mini has no key of its own (tb runner list shows them), so there's no memory switch for it."
    And Settings › Runners no longer shows "Get this Mac's memory: off" under "mac-mini"
    And Settings › Runners no longer shows "Get this Mac's memory: on" under "mac-mini"
