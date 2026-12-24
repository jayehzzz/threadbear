Feature: A project's own tasks and open questions
  As someone keeping a body of work moving across threads
  I want each project's tasks and open questions on its page and beside its threads
  So I can see what needs me, tick things off and add what comes up

  # The projectTasks experiment, which the mock has on, with 7 canned tasks on
  # the Threadbear project. GPUI only: the Swift app is frozen.

  Background:
    Given the app is connected to a runner with the demo threads

  @projects.tasks
  Scenario: The project page groups its tasks by how far they are, with what needs me marked and the closed ones folded
    When I open the project "Threadbear"
    Then the project's Tasks say 5 open
    And the first Tasks group is "In progress"
    And the Tasks group "In progress" lists "Relay keys"
    And the Tasks group "To do" lists "Pick a sidebar layout for tasks"
    # One started, one not: needing me is apart from the status.
    And the tasks that need me are "Make uploads resume after a crash | Pick a sidebar layout for tasks"
    And the Tasks group "Complete" is folded with 1
    # Complete is below the fold on Mac CI's small screen, and so isn't drawn.
    When I scroll the project page down 300 points
    And I press the control "Show the closed ones"
    Then the Tasks group "Complete" lists "Ship the release notes"

  @projects.tasks
  Scenario: Ticking a task's circle moves it to Complete at once
    When I open the project "Threadbear"
    And I tick the task "Relay keys"
    Then the Tasks group "Complete" is folded with 2
    And the Tasks group "In progress" doesn't list "Relay keys"
    And the project's Tasks say 4 open

  @projects.tasks
  Scenario: A task typed in New task is added to To do
    When I open the project "Threadbear"
    And I add the task "Write the tasks spec"
    Then the Tasks group "To do" lists "Write the tasks spec"
    And the project's Tasks say 6 open

  @projects.tasks @highlights.projects
  Scenario: Highlights shows project questions and tasks, and All opens the project’s Tasks view
    When I open the thread "Rename the Settings tabs"
    Then the project brief for "Threadbear" lists the question "Pick a sidebar layout for tasks" first
    And the project brief for "Threadbear" lists the task "Relay keys"
    And the project brief for "Threadbear" counts 5 open tasks
    When I press the control "Open Threadbear's tasks"
    Then the project page "Threadbear" is open
    And the project's subview is "tasks"
    And the project's Tasks say 5 open

  @projects.tasks @highlights.projects
  Scenario: Resolving a standalone open question inline in Highlights removes it and Undo puts it back
    When I open the thread "Rename the Settings tabs"
    And I expand the project brief item "Pick a sidebar layout for tasks"
    And I resolve the expanded question with "Use Option A"
    Then the project brief for "Threadbear" does not list "Pick a sidebar layout for tasks"
    And the project brief for "Threadbear" counts 4 open tasks
    When I press the control "Put the task back as it was"
    Then the project brief for "Threadbear" lists the question "Pick a sidebar layout for tasks" first
    And the project brief for "Threadbear" counts 5 open tasks

  @projects.tasks @highlights.projects
  Scenario: Dropping a standalone open question inline in Highlights removes it
    When I open the thread "Rename the Settings tabs"
    And I expand the project brief item "Pick a sidebar layout for tasks"
    And I press the control "Drop this question without resolving it"
    Then the project brief for "Threadbear" does not list "Pick a sidebar layout for tasks"
    And the project brief for "Threadbear" counts 4 open tasks

  @projects.tasks @project-tasks-off
  Scenario: With the experiment off, the project page has no Tasks
    When I open the project "Threadbear"
    Then the project page "Threadbear" is open
    And the project page has no Tasks

  @projects.tasks
  Scenario: Filtering tasks by list pill narrows the table and switching to Board shows columns
    When I open the project "Threadbear"
    And I press the control "Filter to list Milestone 1"
    Then the project's Tasks say 3 open
    And the Tasks group "In progress" lists "Make uploads resume after a crash"
    And the Tasks group "In progress" doesn't list "Relay keys"
    # Backlog is a status, not a list to filter by.
    And the thread has 0 task controls named "Filter to list Backlog"
    When I press the control "Show tasks from every list"
    Then the project's Tasks say 5 open
    When I press the control "Show tasks as columns"
    Then the project's Tasks view mode is "board"
    When I press the control "Show tasks as a table"
    Then the project's Tasks view mode is "list"

  @projects.tasks
  Scenario: Clicking a task opens the slide-over detail drawer to inspect and add a subtask
    When I open the project "Threadbear"
    And I open the task drawer for "Relay keys"
    Then the selected task in Tasks is "Relay keys"
    When I add the subtask "Rotate backup key" in the task drawer
    Then the project's Tasks say 6 open
    When I press the control "Close task details (Esc)"
    Then no task is selected in Tasks

  @projects.tasks
  Scenario: Expanding a project in the sidebar opens Threads, Pull Requests and task lists, and Watch Tower tracks active work
    When I show the Projects page
    Then Watch Tower is in "watchTower" mode
    And Watch Tower shows "Make uploads resume after a crash" under "needsYou"
    When I press the control "Show Watch Tower as a list"
    Then Watch Tower view is "list"
    When I press the control "Show Watch Tower as columns"
    Then Watch Tower view is "board"
    When I press the control "Show Threadbear's threads"
    And I press the control "Open Threadbear's Milestone 1 tasks"
    Then the project page "Threadbear" is open
    And the project's subview is "tasks"
    And the project's Tasks say 3 open
    When I press the control "Open Threadbear's Pull Requests"
    Then the project's subview is "pullRequests"
    And the project's Pull Requests list "Fewer approvals when a fork brings in a release"
    When I press the control "Open Watch Tower across all projects"
    Then no project page is open
    And Watch Tower is in "watchTower" mode

  @nav.history @projects.tasks
  Scenario: Back steps cleanly through project subviews, Watch Tower and back out to the previous thread
    When I open the thread "Make uploads resume after a crash"
    And I show the Projects page
    And I press the control "Open Threadbear"
    Then the project page "Threadbear" is open
    And the project's subview is "home"
    When I press the control "Open Threadbear's Milestone 1 tasks"
    Then the project's subview is "tasks"
    When I press the control "Open Threadbear's Pull Requests"
    Then the project's subview is "pullRequests"
    When I press the mouse's "back" button
    Then the project's subview is "tasks"
    When I press the mouse's "back" button
    Then the project's subview is "home"
    When I press the mouse's "back" button
    Then no project page is open
    And Watch Tower is in "watchTower" mode
    When I press the mouse's "back" button
    Then no project page is open
    And the open thread is "Make uploads resume after a crash"
