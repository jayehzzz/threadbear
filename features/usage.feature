Feature: The Usage panel and its honey pot
  As someone running threads on several logins
  I want to see what I've spent and how much room each login has left
  So I know which login to lean on and when one will run out

  Background:
    Given the app is connected to a runner with the demo threads

  # The numbers come at once, from what the runner has kept: the refresh the
  # panel asks for as it opens can take 20 seconds (the mock's does).
  # The chart's menu has Today, 7, 30 and 90 days, and the third tile follows
  # it (option C of Mike's 9 Dec review).
  @usage.spend
  Scenario: The panel says what's been spent, by the hour today, by the day, or by the week over 90 days
    When I click the honey pot in the activity bar
    Then the Usage panel is open
    And the Usage panel's tiles are "Today, Last hour, 7 days", each with a number
    And the Usage chart is "Tokens by hour"
    When I show the last 7 days on the Usage chart
    Then the Usage chart is "Tokens by day"
    And the Usage chart's key names "alex, work, alex+3, alex+4, Codex"
    When I show the last 30 days on the Usage chart
    Then the Usage chart is "Tokens by day"
    And the Usage panel's tiles are "Today, Last hour, 30 days", each with a number
    When I show the last 90 days on the Usage chart
    Then the Usage chart is "Tokens by week"
    And the Usage panel's tiles are "Today, Last hour, 90 days", each with a number

  @usage.pools
  Scenario: A card for each pool, with what each login has left
    When I click the honey pot in the activity bar
    Then the Usage panel has a card for each pool: "Claude, Work, Codex, Personal, Weekends"
    And in the "Claude" card, "alex@example.com" has "Weekly 78% left, Weekly Fable 71% left"
    And in the "Claude" card, "alex+4@example.com" says "Limit reached"
    And the "Personal" card names each login's provider: "Codex: alex@example.com, Claude: alex+3@example.com"

  # Option B of Mike's 17 Nov review: a card per login with its logo, a ring
  # with its week, and one line where "Limit reached" sat over "Used up". A
  # login with no number says why. The frozen Swift app has none of it.
  @usage.pools
  Scenario: Each login's card has its logo, a ring and one line saying how it stands
    When I click the honey pot in the activity bar
    Then in the "Claude" card, "alex@example.com" has the "claude" logo and a ring at 78%
    And in the "Claude" card, "alex+4@example.com" has the "claude" logo and a ring at 31%
    And in the "Claude" card, "alex+4@example.com"'s line starts "Used up, back"
    When a Grok login with no reading is added
    Then in the "Not in a pool" card, "Grok" has the "grok" logo and no ring
    And in the "Not in a pool" card, "Grok" says why: "Not read yet"
    When a Cursor login with no reading is added
    Then in the "Not in a pool" card, "Cursor" says why: "Needs a Cursor API key"

  # Mike's Gemini login showed no figures (23 Nov 2026). The runner reads its
  # Google plan with antigravity-acp's own /usage. The Gemini models and the
  # Claude and GPT models have separate 5-hour and weekly limits, so each
  # gets a row of its own (9 Dec 2026): one running out leaves the other's
  # models running.
  @usage.pools
  Scenario: A Gemini login shows how much of its Google plan is left
    When I click the honey pot in the activity bar
    And a Gemini login with its plan's usage is added
    Then in the "Not in a pool" card, "Gemini models" has the "antigravity" logo and a ring at 55%
    And in the "Not in a pool" card, "Gemini models" has "5-hour 91% left, Weekly 55% left"
    And in the "Not in a pool" card, "Claude and GPT models" has the "antigravity" logo and a ring at 100%
    And in the "Not in a pool" card, "Claude and GPT models" has "5-hour 100% left, Weekly 100% left"

  # Option B of Mike's 11 Dec 2026 review: crisp one-line forecasts ("Runs out
  # 3 days early", "About 100% unused, resets Wed") with exact times on hover.
  @usage.pools
  Scenario: Usage forecasts stay one crisp line with exact run-out times on hover
    When I click the honey pot in the activity bar
    And a Gemini login with its plan's usage is added
    Then in the "Not in a pool" card, "Gemini models"'s line matches "^Runs out \d+ days? early$"
    And in the "Not in a pool" card, "Gemini models"'s line tooltip contains "so it runs out "
    And in the "Not in a pool" card, "Claude and GPT models"'s line matches "^About \d+% unused, resets (tomorrow|[A-Z][a-z]{2}|\d+ [A-Z][a-z]{2})$"

  # Option A of Mike's 27 Nov 2026 review: OpenCode has no weekly quota for
  # pay-as-you-go API keys, so its row shows today's spend badge, today/week
  # spend, and expands to a 7-day chart and Google vs OpenCode breakdown.
  @usage.pools @opencode-spend
  Scenario: An OpenCode login shows its API spend inline and breaks it down when opened
    When I click the honey pot in the activity bar
    Then in the "Not in a pool" card, "OpenCode" shows spend badge "$37" and line "$36.52 today · $50.03 this week"
    When I click "opencode-main"'s row in the Usage panel
    Then in the "Not in a pool" card, "OpenCode" is open
    And in the "Not in a pool" card, "OpenCode" breaks down spend as "Google gemini-4-neon, OpenCode grok-4.7, Free models"

  # Option A of Mike's 20 Nov review: a card per login with its own chart
  # took a screen for two or three logins, so each is one row now, and its
  # charts and buttons wait until it's clicked open.
  @usage.pools
  Scenario: A login's row opens to its charts and buttons when clicked, and shuts again
    When I click the honey pot in the activity bar
    Then in the "Claude" card, "alex@example.com" is shut
    When I click "claude-main"'s row in the Usage panel
    Then in the "Claude" card, "alex@example.com" is open
    And in the "Claude" card, "alex+4@example.com" is shut
    When I click "claude-main"'s row in the Usage panel
    Then in the "Claude" card, "alex@example.com" is shut

  # Ville Lahdenvuo-Malta, 30 Nov: a Monday-to-Friday week was run on
  # around the clock, so a busy Friday said it ran out on Sunday. The demo
  # runner has no two weeks of tokens to show it; `quiet_weekends`, the
  # `Pace` tests and the week chart's in desktop/core/src/usage.rs cover it.
  @usage.pools @manual
  Scenario: A login that keeps weekends quiet gets a weekday pace that skips the weekend
    Given "alex@example.com" has two weeks of tokens on weekdays only
    And it is Friday noon with 40% of its week left, after four weekdays
    When I click the honey pot in the activity bar
    Then in the "Claude" card, "alex@example.com"'s line doesn't say it runs out
    And its ring's tooltip says "15% a day on weekdays, with quiet weekends"
    And its week chart's dashed line goes flat from Saturday to Monday

  # The dated quota readings and resulting pace are covered in desktop/core/src/usage.rs.
  @usage.pools @manual
  Scenario: A refill near the end of a Codex week keeps the earlier pace available
    Given Codex was using its weekly quota steadily before a refill near the end of the week
    And it is still the first half day of the new week
    When I click the honey pot in the activity bar
    Then the Codex weekly forecast continues at the measured pace from before the refill

  # Mike, 18 Nov: the panel's settings were dumped at its foot; they're in
  # Settings › General › Usage now. The frozen Swift app keeps its card.
  @usage.pools
  Scenario: Weekly Fable can be switched off in Settings, and stays off
    When I open Settings
    Then Settings' "Show Weekly Fable" switch is on
    When I press "A login's own limit on one model" in Settings
    Then Settings' "Show Weekly Fable" switch is off
    When I click the honey pot in the activity bar
    Then in the "Claude" card, "alex@example.com" has "Weekly 78% left"
    # The GPUI app writes its settings at most every 300 ms, and the spec's
    # quit doesn't wait for that.
    When I wait a moment
    And the app is quit and opened again
    And I click the honey pot in the activity bar
    Then in the "Claude" card, "alex@example.com" has "Weekly 78% left"

  # Mike, 3 Dec 2026: Show Weekly Fable was off, nothing in the panel said
  # so, and he asked for the meter as a new feature. Option B of that day's
  # review: the panel's two settings in a menu on its header, as well as in
  # Settings.
  @usage.pools
  Scenario: The panel's header has its settings in a menu, each ticked while it's on
    When I click the honey pot in the activity bar
    Then Usage's settings menu has "Show Weekly Fable" ticked
    And Usage's settings menu has "Tell me when a week's about to go unused" ticked
    When I press "Usage settings" in the Usage panel
    Then the open menu offers "Show Weekly Fable"
    And the open menu offers "Tell me when a week's about to go unused"
    When I choose "Show Weekly Fable" in Usage's settings menu
    Then Usage's settings menu has "Show Weekly Fable" unticked
    And in the "Claude" card, "alex@example.com" has "Weekly 78% left"
    When I press "Usage settings" in the Usage panel
    And I choose "Tell me when a week's about to go unused" in Usage's settings menu
    Then Usage's settings menu has "Tell me when a week's about to go unused" unticked
    When I open Settings
    Then Settings' "Show Weekly Fable" switch is off
    And Settings says spare week nudges are off

  # Option C of Mike's 18 Nov review: the action beside "will go unused".
  @usage.pools
  Scenario: A login whose week will go unused offers Find work for it, which opens a thread on it
    When I click the honey pot in the activity bar
    Then in the "Claude" card, "alex@example.com"'s line starts "About"
    And in the "Claude" card, "alex@example.com" offers Find work for it
    And in the "Claude" card, "alex+4@example.com" doesn't offer Find work for it
    When I press Find work for it on "claude-main"
    Then the open thread is "Ideas for alex@example.com's spare week"
    When I press Find work for it on "claude-main"
    Then the open thread is "Ideas for alex@example.com's spare week"
    And there is one thread called "Ideas for alex@example.com's spare week"

  @settings.general
  Scenario: The spare week nudge can be turned off in Settings
    When I open Settings
    Then Settings says spare week nudges are on
    When I press "Start a thread with ideas a day before" in Settings
    Then Settings says spare week nudges are off

  @rail.honeypot
  Scenario: A pinned thread fills the honey pot from only its own login
    When a usage thread "Pinned allowance" uses "claude-main" in pool ""
    And I open the thread "Pinned allowance"
    Then the honey pot is 78% full, for "claude-main"
    And the honey pot's tooltip says "Claude: 78% left"
    When "claude-main" is down to 40% of its week
    Then the honey pot is 40% full, for "claude-main"
    And the honey pot's tooltip says "Claude: 40% left"
    When "claude-main"'s week resets
    Then the honey pot is 100% full, for "claude-main"

  @rail.honeypot
  Scenario: Switching threads follows the provider average in its pool
    When a usage thread "Pool allowance" uses "claude-4" in pool "claude"
    And I open the thread "Pool allowance"
    Then the honey pot is 30% full, for "claude-4"
    And a line of the honey pot's tooltip starts "Claude: 30% left (2 of 3 ready, next back "
    When a usage thread "Work allowance" uses "claude-2" in pool "work"
    And I open the thread "Work allowance"
    Then the honey pot is 95% full, for "claude-2"
    And the honey pot's tooltip says "Claude: 95% left"
    When I open the thread "Pool allowance"
    And "claude-main" is down to 5% of its week
    Then the honey pot is 6% full, for "claude-4"
    And a line of the honey pot's tooltip starts "Claude: 6% left (2 of 3 ready, next back "

  @rail.honeypot
  Scenario: Main honey excludes backups and the tooltip explains a short block
    When the usage example has three Claude logins, blocked Gemini and backup Grok and OpenCode
    And I open the thread "Main allowance"
    Then the honey pot is 5% full, for "claude-main"
    And a line of the honey pot's tooltip starts "Claude: 5% left (1 of 3 ready, next back "
    And a line of the honey pot's tooltip starts "Gemini: 0% now, back "
    And the honey pot's tooltip says "Grok (backup): 87% left"
    And the honey pot's tooltip says "OpenCode (backup): pay as you go"
    When I open Settings on "pools"
    And I press the backup checkbox for Grok in Main
    Then Grok in Main is a main login
    When I press the backup checkbox for Grok in Main
    Then Grok in Main is a backup login

  # From Claude Code 2.1.325 a sign-in ends 28 days after it was made, and
  # claude-1's ended unnoticed on 14 Nov 2026. The frozen Swift app has none of it.
  @usage.sign-in
  Scenario: A login that's signed out, or whose sign-in ends in days, says so with a dot on the honey pot
    Then the honey pot has no dot
    When "claude-3"'s sign-in ends in 50 hours
    And I click the honey pot in the activity bar
    Then in the "Claude" card, "alex+3@example.com" warns its sign-in ends
    And the honey pot has a dot
    And a line of the honey pot's tooltip starts "claude-3 (alex+3@example.com): sign-in ends"
    When "claude-4" is signed out
    Then in the "Claude" card, "alex+4@example.com" says "Signed out"
    And the honey pot's tooltip says "claude-4 (alex+4@example.com) is signed out"
    When "claude-4" is signed in again
    Then confetti was thrown for "claude-4" signing back in

  # A Claude sign-in lasts 28 days; `claude setup-token` makes a token that
  # lasts a year. Mike, 17 Nov 2026: let each login opt in. The frozen Swift
  # app has none of it.
  @usage.sign-in
  Scenario: Each Claude login offers a year-long token, and one on a token says until when
    When I click the honey pot in the activity bar
    Then in the "Claude" card, "alex+3@example.com" offers a year-long token
    When "claude-3" runs on a year-long token made today
    Then in the "Claude" card, "alex+3@example.com" says it has a year-long token
    And confetti was thrown from "claude-3"'s Usage row
    And the honey pot has no dot

  # claude-main's cancelled Max ran out on 16 Nov 2026 while its row still
  # offered Sign in… and a weekly reset. The frozen Swift app has none of it.
  @usage.sign-in
  Scenario: A login whose paid plan has ended says so, with no sign-in warning
    When "claude-3"'s sign-in ends in 50 hours
    And "claude-3"'s plan has ended
    And I click the honey pot in the activity bar
    Then in the "Claude" card, "alex+3@example.com" says "Plan ended"
    And the honey pot has no dot


  # Mike, 26 Nov 2026: his gmail Codex login sat at 0% on every machine for
  # days with 2 resets unused, and only a stopped thread's limit box would
  # have offered one. The runner works out the hint (runner/src/reset-hint.ts);
  # the app draws it where he looks anyway, quietly: no notification, no
  # thread. The frozen Swift app has none of it.
  @usage.resets
  Scenario: A login out of room with resets left says so in Usage, on the honey pot and in the login list, and Use a reset lifts it
    Then the honey pot has no dot
    When "codex-main" is out of room with 2 resets left
    And I click the honey pot in the activity bar
    Then in the "Codex" card, "alex@example.com" offers a reset, saying "2 resets left, the next expires"
    And the honey pot has a dot
    And a line of the honey pot's tooltip starts "codex-main (alex@example.com): out of room, 2 resets left"
    When a usage thread "Codex work" uses "codex-main" in pool "codex"
    And I open the thread "Codex work"
    Then the "model" menu has a line ending "[2 resets left: Use a reset]"
    When I use a reset on "codex-main" in the Usage panel
    Then in the "Codex" card, "alex@example.com" offers no reset
    And the honey pot has no dot
    And the "model" menu has no line ending "[2 resets left: Use a reset]"

  @usage.resets
  Scenario: A Claude reset opens Claude Usage for confirmation
    When "claude-main" is out of room with 2 resets left
    And I click the honey pot in the activity bar
    Then in the "Claude" card, "alex@example.com" offers "Open Claude Usage"
    When a usage thread "Claude work" uses "claude-main" in pool "claude"
    And I open the thread "Claude work"
    Then the "model" menu has a line ending "[2 resets left: Open Claude Usage]"
    When I open Claude Usage for "alex@example.com"
    Then "https://claude.ai/settings/usage" was opened through the app
    And in the "Claude" card, "alex@example.com" offers "Open Claude Usage"

  @usage.resets
  Scenario: A reset about to expire on a login that has used its week says so, and one with room to spare doesn't
    When "codex-main" has a reset expiring in 2 days
    And I click the honey pot in the activity bar
    Then in the "Codex" card, "alex@example.com" offers a reset, saying "1 reset left, one expires"
    And a line of the honey pot's tooltip starts "codex-main (alex@example.com): a reset expires"
    When "codex-main"'s reset hint goes
    Then in the "Codex" card, "alex@example.com" offers no reset
    And the honey pot has no dot
