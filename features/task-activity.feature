Feature: Task activity inside a thread
  A task a reply names (#6) is a pill in its words: its status, its number and
  the first few words of its title. One the reply changed without naming has
  its pill on a line under the reply. The thread title lists work still open
  now. In progress pills show the same turning arc as working thread links.
  A completed task has a green checkmark in the reply, the task list and the
  details drawer.
  In the header menu, a long title shortens to fit beside its status.
  The whole title and status remain available to screen readers.
  The drawer shows the task's history on a timeline. Each entry says who did
  it (the model, for an agent) and what they did, has a mark on the rail and
  a relative time; hovering shows the local date and time. A change and the
  comment written with it are one entry, the comment underneath.

  Background:
    Given the app is connected to a runner with the demo threads

  @projects.tasks @task-workspace
  Scenario: Open work is reachable from the thread title
    When I open the thread "Compare SQLite and plain files for the runner"
    Then the thread has 1 task control named "Show open tasks in this thread"
    When I press the control "Show open tasks in this thread"
    Then exactly one context menu offers "#6  Compare SQLite and plain files  ·  Backlog"
    When I choose "#6  Compare SQLite and plain files" in the menu
    Then the thread has 1 task control named "Close task details (Esc)"

  @projects.tasks @task-workspace
  Scenario: A task a reply changed without naming it opens from the line under it
    When I open the thread "Compare SQLite and plain files for the runner"
    Then the thread has 1 task control named "Open #6 Compare SQLite and plain files · Backlog"
    When I press the control "Open #6 Compare SQLite and plain files · Backlog"
    Then the thread has 1 task control named "Close task details (Esc)"
    # Return posts, as in the message box; Shift-Return starts a new line.
    When I comment "Keep the files" then "readable" on a new line in the task drawer, posting with Return
    Then the comparison task has one comment from me saying "Keep the files" then "readable" on a new line
    # Creation, a minor edit, two status changes, and the reopen with the
    # comment written with it, as one entry.
    And the task drawer has 5 timeline entries linking to their thread
    And the thread has 0 task controls named "Show Everything for this task"

  @projects.tasks @task-workspace
  Scenario: A task named in a reply is a pill in its words, and a pull request's number is not
    When I open the thread "Compare SQLite and plain files for the runner"
    And I send "Carry on with #6, not PR #6"
    Then the reply streams in and the thread goes back to idle
    When I scroll to the first reply
    Then the thread has 2 task controls named "Open #6 Compare SQLite and plain files · Backlog"
    # Both the inline pill and the one under the first reply follow the thread.
    When the thread "demo_sqlite_vs_files" starts working
    Then the thread has 2 task controls named "Open #6 Compare SQLite and plain files · In progress"
    When the thread "demo_sqlite_vs_files" finishes, saying it's done
    Then the thread has 2 task controls named "Open #6 Compare SQLite and plain files · Backlog"

  @projects.tasks
  Scenario: Project tasks alone do not add a badge or inline changes
    When I open the thread "Compare SQLite and plain files for the runner"
    Then the thread has 0 task controls named "Open #6 Compare SQLite and plain files · Backlog"
    And the thread has 0 task controls named "Show open tasks in this thread"

  @composer.threadpicker @task-workspace
  Scenario: Drag a task pill from a reply into a draft
    When I open the thread "Compare SQLite and plain files for the runner"
    Then the thread has 1 task control named "Open #6 Compare SQLite and plain files · Backlog"
    When I drag the task pill "Open #6 Compare SQLite and plain files · Backlog" into the composer
    Then the composer's chips are "task: #6 Compare SQLite and plain files"
    And the thread has 0 task controls named "Close task details (Esc)"

  @composer.threadpicker @task-workspace
  Scenario: Drag a task from inside a sentence without losing the draft
    When I open the thread "Compare SQLite and plain files for the runner"
    And I send "Carry on with #6, not PR #6"
    Then the reply streams in and the thread goes back to idle
    When I type "we are done with " in the composer
    And I scroll to the task in the latest reply
    And I drag the task pill "Open #6 Compare SQLite and plain files · Backlog" into the composer
    Then the composer says "we are done with [#6 Compare SQLite and plain files](task:t_demo0006) "
    And the thread has 0 task controls named "Close task details (Esc)"

  @composer.threadpicker @task-workspace
  Scenario: Pick a task by title or number without turning an issue into a task
    When I open the thread "Compare SQLite and plain files for the runner"
    Then the thread has 1 task control named "Open #6 Compare SQLite and plain files · Backlog"
    When I type "see #sqlite" in the composer
    Then the thread picker lists "#6  Compare SQLite and plain files"
    When I press Tab
    Then the composer's chips are "task: #6 Compare SQLite and plain files"
    And the composer says "see [#6 Compare SQLite and plain files](task:t_demo0006) "
    When I type "issue #6" in the composer, replacing what's there
    Then the thread picker is closed
    When I type "see #6" in the composer, replacing what's there
    And I press Tab
    Then the composer's chips are "task: #6 Compare SQLite and plain files"
    When I press Return
    Then my message "see" shows the chips "task: #6 Compare SQLite and plain files"

  @composer.threadpicker @task-workspace
  Scenario: Tasks and threads share the same menu
    When I open the thread "Compare SQLite and plain files for the runner"
    Then the thread has 1 task control named "Open #6 Compare SQLite and plain files · Backlog"
    When I type "see #upload" in the composer
    Then the thread picker lists "#2  Make uploads resume after a crash"
    And the thread picker lists "Make uploads resume after a crash"

  @composer.threadpicker @task-workspace
  Scenario: Return puts in the highlighted task instead of sending
    When I open the thread "Compare SQLite and plain files for the runner"
    Then the thread has 1 task control named "Open #6 Compare SQLite and plain files · Backlog"
    When I type "see #6" in the composer
    Then the thread picker's pick is "#6  Compare SQLite and plain files"
    When I press Return
    Then the thread picker is closed
    And the composer says "see [#6 Compare SQLite and plain files](task:t_demo0006) "

  @composer.threadpicker @task-workspace
  Scenario: The arrows move the highlight and Return takes the one they land on
    When I open the thread "Compare SQLite and plain files for the runner"
    Then the thread has 1 task control named "Open #6 Compare SQLite and plain files · Backlog"
    When I type "see #upload" in the composer
    Then the thread picker's pick is "#2  Make uploads resume after a crash"
    When I press the down arrow
    Then the thread picker's pick isn't "#2  Make uploads resume after a crash"
    When I press the up arrow
    Then the thread picker's pick is "#2  Make uploads resume after a crash"
    When I press Return
    Then the composer's chips are "task: #2 Make uploads resume after a crash"

  @composer.threadpicker @task-workspace
  Scenario: Esc then Return sends a plain number
    When I open the thread "Compare SQLite and plain files for the runner"
    Then the thread has 1 task control named "Open #6 Compare SQLite and plain files · Backlog"
    When I type "see #6" in the composer
    Then the thread picker lists "#6  Compare SQLite and plain files"
    When I press Escape
    Then the thread picker is closed
    When I press Return
    Then the transcript shows my message "see #6"
