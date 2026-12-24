Feature: Tasks across projects
  Background:
    Given the app is connected to a runner with the demo threads

  @projects.tasks @task-workspace @task-ready
  Scenario: Confirmed work can be dismissed without changing the task
    Then the activity bar's "Tasks" button has the accent dot
    When I click "Tasks" in the activity bar
    Then the activity bar's "Tasks" button has no accent dot
    And the thread has 1 task control named "Open the linked thread for task #8"
    When I press the control "Dismiss this suggestion for task #8"
    Then the thread has 0 task controls named "Open the linked thread for task #8"
    And the task "Verify the watcher after Bruce switches hosts" is todo with 1 linked thread

  @projects.tasks @task-workspace @task-ready
  Scenario: An inline suggestion prepares a draft and does not send it
    When I open the thread "Compare SQLite and plain files for the runner"
    And I press the control "Prepare a draft for task #9"
    Then the composer's chips are "task: #9 Message the tea room when on the bus"
    And the task "Message the tea room when on the bus" is todo with 0 linked threads

  @projects.tasks @task-workspace
  Scenario: The Tasks rail opens on open work, the task added last first
    When I click "Tasks" in the activity bar
    Then the sidebar shows the "tasks" view
    And the activity bar's "Tasks" button is lit
    And the task "Compare SQLite and plain files" appears before "Relay keys" in Tasks
    And the task "Relay keys" appears before "Pick a sidebar layout for tasks" in Tasks
    And the whole list has 1 task control named "Low priority"
    And the whole list has 1 task control named "Medium priority"
    And the whole list has 2 task controls named "High priority"
    And the whole list has 0 task controls named "Open task Ship the release notes"
    And the whole list has 0 task controls named "Open task Retry with backoff"
    When I press the control "Show Needs you in Tasks"
    Then the thread has 1 task control named "Open task Pick a sidebar layout for tasks"
    And the thread has 0 task controls named "Open task Relay keys"
    When I press the control "Show in columns"
    Then the thread has 1 task control named "Open task Pick a sidebar layout for tasks"
    And the thread has 0 task controls named "Group tasks"
    When I press the control "Show as a list"
    Then the thread has 1 task control named "Group tasks"

  @projects.tasks @task-workspace
  Scenario: The calendar puts each task on the day it's due, subtasks too
    Given the task "Retry with backoff" is due on another day in the current calendar grid
    # As short as CI's window, so what's below the fold is scrolled to everywhere.
    When the window is 1024 by 640 points
    And I click "Tasks" in the activity bar
    And I press the control "Show on a calendar"
    And I scroll down in Tasks to "Open task Compare SQLite and plain files"
    Then the thread has 1 task control named "Open task Compare SQLite and plain files"
    And the thread has 1 task control named "Open task Retry with backoff"
    And the thread has 0 task controls named "Open task Relay keys"
    When I scroll back to the top of Tasks
    And I press the control "Show tasks with no due date, to drag onto a day"
    Then the thread has 1 task control named "Open task Relay keys"
    When I press the control "Hide tasks with no due date"
    Then the thread has 0 task controls named "Open task Relay keys"
    When I press the control "Next month"
    Then the thread has 1 task control named "Go to this month"
    When I press the control "Go to this month"
    And I scroll down in Tasks to "Open task Compare SQLite and plain files"
    Then the thread has 1 task control named "Open task Compare SQLite and plain files"

  # The badges come from saved views (task #169): the starters give
  # Pressing the amber one and Needs you the blue, each counting the open
  # tasks its view shows; a colour moves to the view it's given.
  @projects.tasks @task-workspace
  Scenario: The Tasks button's badges count views, and either right-click picks which
    Then the activity bar's "Tasks" button's amber badge counts 2
    And the activity bar's "Tasks" button's blue badge counts 2
    And the activity bar's "Tasks" button has no red badge
    When I right-click "Tasks" in the activity bar
    And I choose "Red > Needs you" in the menu
    Then the activity bar's "Tasks" button's red badge counts 2
    And the activity bar's "Tasks" button has no blue badge
    When I click "Tasks" in the activity bar
    And I right-click the view "Pressing" in Tasks and choose "Tasks badge > None"
    Then the activity bar's "Tasks" button has no amber badge
    When I right-click the view "Up next" in Tasks and choose "Tasks badge > Blue"
    Then the activity bar's "Tasks" button's red badge counts 2

  # Mike picked a search over every icon (23 Dec 2026), not a short grid or
  # emoji and colours. Back to automatic shows only on a view with one picked.
  @projects.tasks @task-workspace
  Scenario: A view's icon is picked from its right-click menu
    When I click "Tasks" in the activity bar
    And I right-click the view "Up next" in Tasks and choose "Change icon…"
    Then the thread has 1 task control named "Briefcase"
    And the thread has 0 task controls named "Take the icon from what this view shows"
    When I type "trip" in the icon search
    Then the thread has 1 task control named "Plane"
    And the thread has 0 task controls named "Briefcase"
    When I press Return in the icon search
    Then the thread has 0 task controls named "Plane"
    And the view "Up next" was saved with the icon "plane"
    When I right-click the view "Up next" in Tasks and choose "Change icon…"
    And I press the control "Take the icon from what this view shows"
    Then the thread has 0 task controls named "Briefcase"
    And the view "Up next" was saved with no icon
    When I right-click the view "Up next" in Tasks and choose "Change icon…"
    And I close the menu
    Then the thread has 0 task controls named "Briefcase"

  # Deleting the view a badge counts would take the badge with it.
  @projects.tasks @task-workspace
  Scenario: Deleting a view that holds a badge asks first
    When I click "Tasks" in the activity bar
    And I right-click the view "Needs you" in Tasks and choose "Delete"
    Then a dialog offers "Delete | Cancel"
    When I press "Cancel" in the dialog
    Then the thread has 1 task control named "Show Needs you in Tasks"
    And the activity bar's "Tasks" button's blue badge counts 2
    When I right-click the view "Needs you" in Tasks and choose "Delete"
    And I press "Delete" in the dialog
    Then the thread has 0 task controls named "Show Needs you in Tasks"
    And the activity bar's "Tasks" button has no blue badge
    And the activity bar's "Tasks" button's amber badge counts 2

  @projects.tasks @task-workspace
  Scenario: Sort, group and widen the list of tasks from the buttons above it
    # As short as CI's window, so what's below the fold is scrolled to everywhere.
    When the window is 1024 by 640 points
    And I click "Tasks" in the activity bar
    And I press the control "Sort tasks"
    And I choose "Oldest added" in the menu
    Then the task "Pick a sidebar layout for tasks" appears before "Relay keys" in Tasks
    When I press the control "Group tasks"
    And I choose "Status" in the menu
    # In progress (Waiting with it) comes before To do, whatever was added first.
    Then the task "Make uploads resume after a crash" appears before "Relay keys" in Tasks
    And the thread has 1 task control named "Hide In progress tasks"
    And the thread has 0 task controls named "Hide Waiting tasks"
    When I scroll down in Tasks to "Open task Pick a sidebar layout for tasks"
    Then the task "Relay keys" appears before "Pick a sidebar layout for tasks" in Tasks
    And the thread has 1 task control named "Hide To do tasks"
    When I scroll back to the top of Tasks
    And I press the control "Choose which tasks show"
    And I choose "Subtasks as their own rows" in the menu
    And I scroll down in Tasks to "Open task Retry with backoff"
    Then the thread has 1 task control named "Open task Retry with backoff"
    When I scroll back to the top of Tasks
    And I press the control "Group tasks"
    And I choose "No grouping" in the menu
    And I press the control "Sort tasks"
    And I choose "Newest added" in the menu
    Then the thread has 0 task controls named "Open task Ship the release notes"
    When I press the control "Choose which tasks show"
    And I choose "Done and dropped" in the menu
    Then the task "Ship the release notes" appears before "Compare SQLite and plain files" in Tasks

  @projects.tasks @task-workspace
  Scenario: A new task can be saved, planned and drafted without sending anything
    When I click "Tasks" in the activity bar
    And I press the control "New task from anywhere"
    And I type "Try out the new mailbox" where the cursor is
    And I press Return
    Then the New task dialog has closed
    When I press the control "Show No project in Tasks"
    Then the thread has 1 task control named "Open task Try out the new mailbox"
    When I press the control "Open task Try out the new mailbox"
    And I press the control "Change task status"
    And I choose "Up next" in the menu
    And I press the control "Show Up next in Tasks"
    Then the thread has 1 task control named "Open task Try out the new mailbox"
    When I press the control "Draft a thread for #1"
    Then the composer's chips are "task: #1 Try out the new mailbox"
    And the task "Try out the new mailbox" is todo with 0 linked threads
    When I press Return
    Then the task "Try out the new mailbox" is doing with 1 linked thread

  @projects.tasks @task-workspace
  Scenario: Start works on a task in the background, and its panel asks and closes it
    When I click "Tasks" in the activity bar
    And I press the control "New task from anywhere"
    And I type "Try out the new mailbox" where the cursor is
    And I press Return
    Then the New task dialog has closed
    When I press the control "Show No project in Tasks"
    Then the thread has 1 task control named "Open task Try out the new mailbox"
    When I press the control "Open task Try out the new mailbox"
    And I press the control "Start work on #1 and stay here"
    Then the task "Try out the new mailbox" is doing with 1 linked thread
    And the thread has 1 task control named "Close task details (Esc)"
    And the thread has 0 task controls named "Start work on #1 and stay here"
    When the agent on the task "Try out the new mailbox" asks "Keep the old mailbox too?" offering "Keep it | Drop it"
    Then the thread has 1 task control named "Answer “Keep it”"
    When I press the control "Answer “Keep it”"
    Then the agent on the task "Try out the new mailbox" was told "Keep it"
    And the thread has 1 task control named "Close task details (Esc)"
    When the agent on the task "Try out the new mailbox" finishes it
    Then the thread has 1 task control named "Mark this task complete"
    And the thread has 0 task controls named "Answer “Keep it”"
    When I press the control "Mark this task complete"
    Then the task "Try out the new mailbox" is done with 1 linked thread

  @projects.tasks
  Scenario: Project tasks alone leave the global Tasks rail hidden
    When I open the project "Threadbear"
    Then the project's Tasks say 5 open
    And the activity bar has no Tasks button

  @projects.tasks @task-workspace
  Scenario: A mistaken thread link can be removed
    When I click "Tasks" in the activity bar
    And I press the control "Show Backlog in Tasks"
    And I press the control "Open task Compare SQLite and plain files"
    # Nobody has started it: a thread that only filed it isn't on its card.
    Then the thread has 1 task control named "Start work on #6 and stay here"
    When I press the control "This task’s threads"
    And I choose "Compare SQLite and plain files for the runner > Unlink from this task" in the menu
    Then the thread has 0 task controls named "This task’s threads"
    And the task "Compare SQLite and plain files" is todo with 0 linked threads

  @projects.tasks @task-workspace
  Scenario: One tagged task appears in two projects and once in All tasks
    When I click "Tasks" in the activity bar
    And I press the control "New task from anywhere"
    And I type "Decide on an offline format" where the cursor is
    And I press the control "Choose projects for this task"
    And I press the control "Toggle Threadbear"
    And I press the control "Choose projects for this task"
    And I press the control "Toggle Photo sync"
    And I press the control "Add tags"
    And I type "Offline" where the cursor is
    And I press Return
    And I type "Design" where the cursor is
    And I press Return
    And I press the control "Add tags"
    And I press Return
    Then the task "Decide on an offline format" is todo with 0 linked threads
    And the thread has 1 task control named "Tags: Offline, Design"
    And the thread has 1 task control named "Projects: Threadbear + Photo sync"
    When I press the control "Show Threadbear in Tasks"
    Then the thread has 1 task control named "Open task Decide on an offline format"
    When I press the control "Show Photo sync in Tasks"
    Then the thread has 1 task control named "Open task Decide on an offline format"
    When I press the control "Show All tasks in Tasks"
    Then the thread has 1 task control named "Open task Decide on an offline format"

  # Picking another of the Tasks page's lists wasn't a step, so Back went
  # straight past the page to wherever was before it (19 Dec).
  @projects.tasks @task-workspace @nav.history @nav.sidebuttons
  Scenario: The mouse's back and forward buttons step through the Tasks page's lists
    Given I open the thread "Morning brief"
    When I click "Tasks" in the activity bar
    And I press the control "Show Needs you in Tasks"
    Then the thread has 0 task controls named "Open task Relay keys"
    When I press the mouse's "back" button
    Then the sidebar shows the "tasks" view
    And the thread has 1 task control named "Open task Relay keys"
    When I press the mouse's "back" button
    Then the sidebar shows the "inbox" view
    And the open thread is "Morning brief"
    When I press the mouse's "forward" button
    Then the sidebar shows the "tasks" view
    And the thread has 1 task control named "Open task Relay keys"
    When I press the mouse's "forward" button
    Then the thread has 0 task controls named "Open task Relay keys"

  @projects.tasks @task-workspace
  Scenario: Order and narrow the list of projects without changing the selected task view
    When I click "Tasks" in the activity bar
    And I press the control "Sort projects in Tasks"
    And I choose "Name" in the menu
    Then the project "Photo sync" appears before "Threadbear" in the Tasks sidebar
    When I press the control "Filter projects in Tasks"
    And I choose "With open tasks" in the menu
    Then the thread has 0 task controls named "Show Photo sync in Tasks"
    And the thread has 1 task control named "Show Threadbear in Tasks"
    When I press the control "Filter projects in Tasks"
    And I choose "All projects" in the menu
    Then the thread has 1 task control named "Show Photo sync in Tasks"

  # Saved views (docs/protocol/task-workspace.md, "Saved views (desktop)"):
  # the mock reads a few fixed sentences (mock-runner/server.mjs, parseView).
  # Every change saves at once, and Undo puts back the one before.
  @projects.tasks @task-workspace
  Scenario: Say what a view shows and it's made at once, and Undo takes it away
    When I click "Tasks" in the activity bar
    And I press the control "Make a view by saying what it shows"
    And I type "high priority with no due date" where the cursor is
    And I press Return
    Then the thread has 1 task control named "Show High, no date in Tasks"
    And the thread has 1 task control named "Rename this view"
    And the thread has 1 task control named "Open task Make uploads resume after a crash"
    And the thread has 0 task controls named "Open task Relay keys"
    When I press the control "Put the views back as they were before that change"
    Then the thread has 0 task controls named "Show High, no date in Tasks"
    And the thread has 1 task control named "Open task Relay keys"
    And the thread has 1 task control named "The green bear ticking a checklist on a clipboard with a big pencil"

  @projects.tasks @task-workspace
  Scenario: A sentence it can't read keeps the box up and says why, or I pick filters by hand
    When I click "Tasks" in the activity bar
    And I press the control "Make a view by saying what it shows"
    And I type "the ones that feel heavy" where the cursor is
    And I press Return
    Then the thread has 1 task control named "Nothing in that could be read as a filter."
    And the thread has 0 task controls named "Show New view in Tasks"
    When I press the control "Make the view by picking its filters yourself"
    Then the thread has 1 task control named "Show New view in Tasks"
    And the thread has 1 task control named "Type a name and press Return"
    When I type "Heavy ones" where the cursor is
    And I press Return
    Then the thread has 1 task control named "Show Heavy ones in Tasks"
    And the thread has 1 task control named "Add a condition"

  @projects.tasks @task-workspace
  Scenario: An example sentence makes a view
    When I click "Tasks" in the activity bar
    And I press the control "Make a view by saying what it shows"
    And I press the control "Make a view from “high priority with no due date”"
    Then the thread has 1 task control named "Show High, no date in Tasks"
    And the thread has 1 task control named "Open task Make uploads resume after a crash"
    And the thread has 0 task controls named "Save this view"

  @projects.tasks @task-workspace
  Scenario: Change an open view's chips and every change is kept
    When I click "Tasks" in the activity bar
    And I press the control "Make a view by saying what it shows"
    And I type "high priority with no due date" where the cursor is
    And I press Return
    Then the thread has 1 task control named "Open task Make uploads resume after a crash"
    And the thread has 1 task control named "Priority is: choose how it compares"
    When I press the control "Priority is: choose how it compares"
    Then the menu lists "[x] Is | Is not | Is empty | Is not empty"
    When I choose "Is not" in the menu
    Then the thread has 0 task controls named "Open task Make uploads resume after a crash"
    And the thread has 1 task control named "Open task Relay keys"
    And the thread has 0 task controls named "Open task Compare SQLite and plain files"
    When I press the control "Remove Due date is empty"
    Then the thread has 1 task control named "Open task Compare SQLite and plain files"
    When I press the control "Choose which priority it shows"
    And I choose "Urgent" in the menu
    Then the menu lists "[x] High | [x] Urgent"
    When I choose "Urgent" in the menu
    Then the menu lists "[x] High | Urgent"
    When I press the control "Show All tasks in Tasks"
    And I press the control "Show High, no date in Tasks"
    Then the thread has 1 task control named "Open task Relay keys"
    And the thread has 0 task controls named "Open task Make uploads resume after a crash"

  @projects.tasks @task-workspace
  Scenario: A chip change on a view saves at once and Undo puts it back
    When I click "Tasks" in the activity bar
    And I press the control "Show Backlog in Tasks"
    Then the thread has 0 task controls named "Open task Relay keys"
    And the thread has 0 task controls named "Put the views back as they were before that change"
    When I press the control "Remove Status is To do (all)"
    Then the thread has 1 task control named "Open task Relay keys"
    When I press the control "Show All tasks in Tasks"
    And I press the control "Show Backlog in Tasks"
    Then the thread has 1 task control named "Open task Relay keys"
    And the thread has 0 task controls named "Put the views back as they were before that change"
    When I press the control "Remove List is Backlog"
    Then the thread has 1 task control named "Open task Make uploads resume after a crash"
    When I press the control "Put the views back as they were before that change"
    Then the thread has 1 task control named "Remove List is Backlog"
    And the thread has 0 task controls named "Open task Make uploads resume after a crash"
    And the thread has 0 task controls named "Put the views back as they were before that change"

  @projects.tasks @task-workspace
  Scenario: Conditions joined by "or" show tasks matching either, and a plain chip narrows them
    When I click "Tasks" in the activity bar
    And I press the control "Make a view by saying what it shows"
    And I type "in the backlog or due today" where the cursor is
    And I press Return
    Then the thread has 1 task control named "Show In the backlog or due today in Tasks"
    And the thread has 1 task control named "A group joins the other way to the line: a task shows when any of these holds"
    And the thread has 1 task control named "Remove List is Backlog"
    And the thread has 1 task control named "Remove Due date is Today"
    And the thread has 1 task control named "Open task Relay keys"
    And the thread has 1 task control named "Open task Compare SQLite and plain files"
    And the thread has 0 task controls named "Open task Retry with backoff"
    When I press the control "Add a condition"
    And I choose "Priority" in the menu
    And I choose "Low" in the menu
    Then the thread has 1 task control named "A group joins the other way to the line: a task shows when any of these holds"
    And the thread has 1 task control named "Every condition must hold. Click to switch to or"
    And the thread has 0 task controls named "Open task Relay keys"
    And the thread has 1 task control named "Open task Compare SQLite and plain files"

  # A chip's op is a menu of its field's ops (Notion's): Is and Is not keep
  # the values, Is empty and Is not empty have none, and Is from an empty
  # op waits for a value before it's saved.
  @projects.tasks @task-workspace
  Scenario: A chip's op menu picks is not, is empty, and is again once a value is ticked
    When I click "Tasks" in the activity bar
    And I press the control "Show Backlog in Tasks"
    Then the thread has 1 task control named "Open task Compare SQLite and plain files"
    When I press the control "List is: choose how it compares"
    And I choose "Is not" in the menu
    Then the thread has 1 task control named "Remove List is not Backlog"
    And the thread has 0 task controls named "Open task Compare SQLite and plain files"
    When I press the control "List is not: choose how it compares"
    And I choose "Is empty" in the menu
    Then the thread has 1 task control named "Remove List is empty"
    And the thread has 0 task controls named "Open task Compare SQLite and plain files"
    When I press the control "List is empty: choose how it compares"
    And I choose "Is" in the menu
    Then the menu lists "Milestone 1"
    And the thread has 1 task control named "List is: choose how it compares"
    And the thread has 1 task control named "Remove List is empty"
    And the thread has 0 task controls named "Open task Compare SQLite and plain files"
    When I close the menu
    Then the thread has 1 task control named "List is empty: choose how it compares"
    When I press the control "List is empty: choose how it compares"
    And I choose "Is" in the menu
    And I choose "Milestone 1" in the menu
    Then the thread has 1 task control named "Remove List is Milestone 1"
    And the thread has 1 task control named "Open task Pick a sidebar layout for tasks"
    And the thread has 0 task controls named "Open task Compare SQLite and plain files"

  # Statuses come in three groups, as Notion's do: a group's line ticks all
  # of it, so a view doesn't list In progress and Waiting one by one.
  @projects.tasks @task-workspace
  Scenario: Ticking a status group in a view's filter takes every status in it
    When I click "Tasks" in the activity bar
    And I press the control "Show Backlog in Tasks"
    And I press the control "Remove List is Backlog"
    And I press the control "Choose which status it shows"
    Then the menu lists "[x] To do | [x] Up next | [x] Backlog | In progress | Waiting | Complete | Done | Dropped"
    When I choose "Backlog" in the menu
    Then the thread has 1 task control named "Remove Status is Up next, To do"
    And the thread has 0 task controls named "Open task Compare SQLite and plain files"
    When I choose "In progress" in the menu
    Then the thread has 1 task control named "Remove Status is Up next, To do, In progress (all)"
    And the thread has 1 task control named "Open task Relay keys"
    And the thread has 1 task control named "Open task Make uploads resume after a crash"

  @projects.tasks @task-workspace
  Scenario: Needs you is a yes or no of its own, whatever a task's status
    When I click "Tasks" in the activity bar
    # One in progress and one to do.
    Then the whole list has 2 task controls named "This one is waiting on you"
    When I press the control "Show Needs you in Tasks"
    Then the thread has 1 task control named "Remove Needs you yes"
    And the thread has 1 task control named "Open task Make uploads resume after a crash"
    And the thread has 1 task control named "Open task Pick a sidebar layout for tasks"
    When I press the control "Needs you: choose yes or no"
    And I choose "No" in the menu
    Then the thread has 1 task control named "Remove Needs you no"
    And the thread has 0 task controls named "Open task Make uploads resume after a crash"
    And the thread has 1 task control named "Open task Relay keys"

  @projects.tasks @task-workspace
  Scenario: A task's status menu moves it to the Backlog and back out
    When I click "Tasks" in the activity bar
    And I right-click the task "Relay keys" in Tasks and choose "Status > Up next"
    And I press the control "Show Up next in Tasks"
    Then the thread has 1 task control named "Open task Relay keys"
    When I right-click the task "Relay keys" in Tasks and choose "Status > Waiting"
    Then the thread has 0 task controls named "Open task Relay keys"
    And the task "Relay keys" is waiting with 0 linked threads

  # Due compares with days of your own too (Notion's): the op opens a month
  # calendar where the values would be, and the day picked saves at once.
  @projects.tasks @task-workspace
  Scenario: A Due chip is before a day I pick from the calendar
    When I click "Tasks" in the activity bar
    And I press the control "Show Backlog in Tasks"
    And I press the control "Add a condition"
    And I choose "Due date" in the menu
    And I choose "Today" in the menu
    And I press the control "Due date is: choose how it compares"
    Then the menu lists "[x] Is | Is not | Is on | Is before | Is after | Is on or before | Is on or after | Is between | Is empty | Is not empty"
    When I choose "Is before" in the menu
    Then the thread has 1 task control named "Pick the date for tomorrow"
    And the thread has 1 task control named "Due date is before: choose how it compares"
    And the thread has 1 task control named "Remove Due date is Today"
    When I pick "tomorrow" in the calendar
    Then the view has the condition "Due date is before <tomorrow>"
    And the thread has 0 task controls named "Pick the date for tomorrow"
    And the thread has 1 task control named "Open task Compare SQLite and plain files"
    When I press the control "Pick the day it compares with"
    And I press the control "Pick the date for today"
    Then the view has the condition "Due date is before <today>"
    And the thread has 0 task controls named "Open task Compare SQLite and plain files"
    When I press the control "Due date is before: choose how it compares"
    And I choose "Is on or before" in the menu
    Then the view has the condition "Due date is on or before <today>"
    And the thread has 0 task controls named "Pick the date for tomorrow"
    And the thread has 1 task control named "Open task Compare SQLite and plain files"
    When I press the control "Put the views back as they were before that change"
    Then the view has the condition "Due date is before <today>"

  # Between takes two clicks, in either order; a first day alone isn't saved.
  @projects.tasks @task-workspace
  Scenario: A new Due chip is between two days, picked last day first
    When I click "Tasks" in the activity bar
    And I press the control "Show Backlog in Tasks"
    And I press the control "Add a condition"
    And I choose "Due date" in the menu
    And I press the control "Due date is: choose how it compares"
    And I choose "Is between" in the menu
    Then the thread has 1 task control named "Pick the first day"
    When I pick "tomorrow" in the calendar
    Then the thread has 1 task control named "Pick the last day"
    And the thread has 1 task control named "Drop this due date condition"
    And the thread has 0 task controls named "Put the views back as they were before that change"
    When I pick "today" in the calendar
    Then the view has the condition "Due date is between <today> – <tomorrow>"
    And the thread has 0 task controls named "Pick the last day"
    And the thread has 1 task control named "Open task Compare SQLite and plain files"
    When I press the control "Due date is between: choose how it compares"
    And I choose "Is after" in the menu
    Then the view has the condition "Due date is after <today>"
    And the thread has 0 task controls named "Open task Compare SQLite and plain files"

  @projects.tasks @task-workspace
  Scenario: Closing the calendar without picking leaves the chip as it was
    When I click "Tasks" in the activity bar
    And I press the control "Show Backlog in Tasks"
    And I press the control "Add a condition"
    And I choose "Due date" in the menu
    And I press the control "Due date is: choose how it compares"
    And I choose "Is on" in the menu
    Then the thread has 1 task control named "Drop this due date condition"
    When I close the menu
    Then the thread has 0 task controls named "Pick the date for tomorrow"
    And the thread has 0 task controls named "Drop this due date condition"
    And the thread has 0 task controls named "Put the views back as they were before that change"
    When I press the control "Add a condition"
    And I choose "Due date" in the menu
    And I press the control "Due date is: choose how it compares"
    And I choose "Is on" in the menu
    And I press the control "Pick the date for today"
    And I press the control "Due date is on: choose how it compares"
    And I choose "Is between" in the menu
    Then the thread has 1 task control named "Pick the last day"
    And the thread has 1 task control named "Due date is between: choose how it compares"
    # A press on the chip's own days closes it too, and doesn't open it again.
    When I press the control "Pick its first and last day"
    Then the thread has 0 task controls named "Pick the last day"
    And the thread has 0 task controls named "Pick the first day"
    And the thread has 1 task control named "Due date is on: choose how it compares"
    And the view has the condition "Due date is on <today>"
    # So does a press that's dragged off what it was on.
    When I press the control "Due date is on: choose how it compares"
    And I choose "Is between" in the menu
    And I press the control "Due date is between: choose how it compares" and let go above it
    Then the thread has 0 task controls named "Pick the last day"
    And the thread has 1 task control named "Due date is on: choose how it compares"
    # Taking another chip away drops a new one still waiting for its day.
    When I press the control "Add a condition"
    And I choose "Due date" in the menu
    And I press the control "Due date is: choose how it compares"
    And I choose "Is before" in the menu
    And I press the control "Remove Status is To do (all)"
    Then the thread has 0 task controls named "Drop this due date condition"
    And the thread has 0 task controls named "Remove Status is To do (all)"
    # Undo is hit where it was pressed, though the chip gets shorter as it goes.
    When I press the control "Due date is on: choose how it compares"
    And I choose "Is between" in the menu
    And I press the control "Put the views back as they were before that change"
    Then the thread has 1 task control named "Remove Status is To do (all)"
    And the thread has 0 task controls named "Pick the last day"
    And the thread has 1 task control named "Due date is on: choose how it compares"

  @projects.tasks @task-workspace
  Scenario: A Due chip goes from a day back to Is once a value is ticked
    When I click "Tasks" in the activity bar
    And I press the control "Show Backlog in Tasks"
    And I press the control "Add a condition"
    And I choose "Due date" in the menu
    And I press the control "Due date is: choose how it compares"
    And I choose "Is after" in the menu
    And I press the control "Pick the date for today"
    Then the thread has 0 task controls named "Open task Compare SQLite and plain files"
    When I press the control "Due date is after: choose how it compares"
    And I choose "Is" in the menu
    Then the menu lists "Overdue | Today | Tomorrow | This week | Next 7 days | This month"
    And the view has the condition "Due date is after <today>"
    When I choose "Today" in the menu
    Then the thread has 1 task control named "Remove Due date is Today"
    And the thread has 1 task control named "Open task Compare SQLite and plain files"

  # ＋ puts a dashed chip on the line with its values open; it's saved once
  # a value is ticked, and goes if its menu closes with none.
  @projects.tasks @task-workspace
  Scenario: A condition added stays dashed until a value is ticked, and goes if none is
    When I click "Tasks" in the activity bar
    And I press the control "Show Backlog in Tasks"
    And I press the control "Add a condition"
    And I choose "Priority" in the menu
    Then the thread has 1 task control named "Drop this priority condition"
    And the menu lists "Urgent | High | Medium | Low"
    And the thread has 0 task controls named "Put the views back as they were before that change"
    When I close the menu
    Then the thread has 0 task controls named "Drop this priority condition"
    And the thread has 0 task controls named "Put the views back as they were before that change"
    When I press the control "Add a condition"
    And I choose "Priority" in the menu
    And I press the control "Status is: choose how it compares"
    Then the thread has 0 task controls named "Drop this priority condition"
    When I close the menu
    And I press the control "Add a condition"
    And I choose "Priority" in the menu
    And I choose "Medium" in the menu
    Then the thread has 1 task control named "Remove Priority is Medium"
    And the thread has 0 task controls named "Drop this priority condition"
    And the menu lists "[x] Medium"
    And the thread has 0 task controls named "Open task Compare SQLite and plain files"
    And the thread has 1 task control named "Put the views back as they were before that change"

  @projects.tasks @task-workspace
  Scenario: The word between conditions switches the whole line to or
    When I click "Tasks" in the activity bar
    And I press the control "Show Backlog in Tasks"
    Then the thread has 0 task controls named "Open task Relay keys"
    When I press the control "Every condition must hold. Click to switch to or"
    And I choose "And" in the menu
    Then the thread has 0 task controls named "Put the views back as they were before that change"
    When I press the control "Every condition must hold. Click to switch to or"
    Then the menu lists "[x] And | Or"
    When I choose "Or" in the menu
    Then the thread has 1 task control named "Any one condition is enough. Click to switch to and"
    And the thread has 1 task control named "Open task Relay keys"
    And the thread has 1 task control named "Open task Compare SQLite and plain files"
    When I press the control "Put the views back as they were before that change"
    Then the thread has 0 task controls named "Open task Relay keys"
    And the thread has 1 task control named "Every condition must hold. Click to switch to or"

  # ＋'s Group is a box joined the other way to the line, with a ＋ of its
  # own: only saved once it holds two conditions.
  @projects.tasks @task-workspace
  Scenario: A group on the line is saved once it holds two conditions
    When I click "Tasks" in the activity bar
    And I press the control "Show Backlog in Tasks"
    And I press the control "Add a condition"
    And I choose "Group" in the menu
    Then the thread has 1 task control named "Add a condition to this group"
    When I choose "Priority" in the menu
    And I choose "Medium" in the menu
    And the menu lists "[x] Medium"
    And I close the menu
    Then the thread has 1 task control named "Remove Priority is Medium"
    And the thread has 0 task controls named "Put the views back as they were before that change"
    And the thread has 1 task control named "Open task Compare SQLite and plain files"
    When I press the control "Add a condition to this group"
    And I choose "Priority" in the menu
    And I choose "Low" in the menu
    Then the thread has 1 task control named "A group joins the other way to the line: a task shows when any of these holds"
    And the thread has 1 task control named "Remove Priority is Low"
    And the thread has 1 task control named "Put the views back as they were before that change"
    And the thread has 1 task control named "Open task Compare SQLite and plain files"
    # Low's menu is still up, and in a window 1,000 or so wide (GitHub's
    # Windows) it covers the chip's ×.
    When I close the menu
    And I press the control "Remove Priority is Low"
    Then the thread has 0 task controls named "A group joins the other way to the line: a task shows when any of these holds"
    And the thread has 0 task controls named "Open task Compare SQLite and plain files"

  # The word between conditions is a menu once two are saved: a pending
  # chip or group doesn't count.
  @projects.tasks @task-workspace
  Scenario: With one condition saved the word beside a new one isn't a menu yet
    When I click "Tasks" in the activity bar
    And I press the control "Show Backlog in Tasks"
    And I press the control "Remove Status is To do (all)"
    And I press the control "Add a condition"
    And I choose "Priority" in the menu
    Then the thread has 1 task control named "With two conditions saved you can switch this to or"
    And the thread has 0 task controls named "Every condition must hold. Click to switch to or"
    When I close the menu
    Then the thread has 0 task controls named "With two conditions saved you can switch this to or"

  @projects.tasks @task-workspace
  Scenario: Removing the only chip of a new group takes the group and its unfinished chip
    When I click "Tasks" in the activity bar
    And I press the control "Show Backlog in Tasks"
    And I press the control "Add a condition"
    And I choose "Group" in the menu
    And I choose "Priority" in the menu
    And I choose "Medium" in the menu
    And I close the menu
    And I press the control "Add a condition to this group"
    And I choose "Due date" in the menu
    Then the thread has 1 task control named "Drop this due date condition"
    When I press the control "Remove Priority is Medium"
    Then the thread has 0 task controls named "Drop this due date condition"
    And the thread has 0 task controls named "Add a condition to this group"
    And the thread has 0 task controls named "Put the views back as they were before that change"

  # A chip's Or… (And… on an or line) starts each field with its empty ops.
  @projects.tasks @task-workspace
  Scenario: A chip's Or… offers each field's empty ops first
    When I click "Tasks" in the activity bar
    And I press the control "Show Backlog in Tasks"
    And I press the control "Choose which list it shows"
    Then the menu lists "[x] Backlog | Or…"
    When I choose "Or… > Due date > Is not empty" in the menu
    Then the thread has 1 task control named "Remove Due date is not empty"
    And the thread has 1 task control named "A group joins the other way to the line: a task shows when any of these holds"

  # Edit: the dialog again, to say what to change in the open view. The
  # runner gets the view with the sentence (`current`) and answers with the
  # whole view after it, `changed: true`.
  @projects.tasks @task-workspace
  Scenario: Say what to change in an open view, and Undo puts it back
    When I click "Tasks" in the activity bar
    And I press the control "Show Backlog in Tasks"
    Then the thread has 1 task control named "Open task Compare SQLite and plain files"
    When I press the control "Say what to change"
    Then the thread has 1 task control named "Now: Status is To do (all) and List is Backlog"
    When I type "only ones with no due date by friday" where the cursor is
    And I press Return
    Then the thread has 1 task control named "Remove Due date is empty"
    And the thread has 0 task controls named "Open task Compare SQLite and plain files"
    And the thread has 1 task control named "Couldn't use: by friday"
    And the runner was asked to change the view "Backlog"
    When I press the control "Put the views back as they were before that change"
    Then the thread has 0 task controls named "Remove Due date is empty"
    And the thread has 1 task control named "Open task Compare SQLite and plain files"
    And the thread has 0 task controls named "Couldn't use: by friday"

  @projects.tasks @task-workspace
  Scenario: A change that can't be read keeps the dialog up with the reason
    When I click "Tasks" in the activity bar
    And I right-click the view "Backlog" in Tasks and choose "Edit…"
    And I type "make it feel lighter" where the cursor is
    And I press Return
    Then the thread has 1 task control named "Nothing in that could be read as a change."
    And the thread has 1 task control named "Change this view"
    And the thread has 0 task controls named "Make the view by picking its filters yourself"
    When I press the control "Leave the view as it is"
    Then the thread has 1 task control named "Open task Compare SQLite and plain files"
    And the thread has 0 task controls named "Put the views back as they were before that change"

  # A runner from before changes in words reads the sentence as a new view
  # and leaves out `changed`: that answer isn't used.
  @projects.tasks @task-workspace
  Scenario: A runner that doesn't say it changed the view isn't believed
    When I click "Tasks" in the activity bar
    And I press the control "Show Backlog in Tasks"
    And I press the control "Say what to change"
    And I type "old runner" where the cursor is
    And I press Return
    Then the thread has 1 task control named "The runner needs updating to change this view in words."
    When I press the control "Leave the view as it is"
    Then the thread has 1 task control named "Show Backlog in Tasks"
    And the thread has 0 task controls named "Show High, no date in Tasks"
    And the thread has 1 task control named "Open task Compare SQLite and plain files"
    And the thread has 0 task controls named "Remove Priority is High"

  @projects.tasks @task-workspace
  Scenario: A runner too old for a view's dates says it needs updating
    When I click "Tasks" in the activity bar
    And I press the control "Show Backlog in Tasks"
    And I press the control "Say what to change"
    And I type "runner from before dates" where the cursor is
    And I press Return
    Then the thread has 1 task control named "The runner needs updating to change this view in words."
    When I press the control "Leave the view as it is"
    Then the thread has 1 task control named "Open task Compare SQLite and plain files"

  @projects.tasks @task-workspace
  Scenario: Each view keeps its own layout, and All tasks keeps the app's
    When I click "Tasks" in the activity bar
    And I press the control "Show Backlog in Tasks"
    And I press the control "Show in columns"
    Then the thread has 0 task controls named "Group tasks"
    When I press the control "Show All tasks in Tasks"
    Then the thread has 1 task control named "Group tasks"
    When I press the control "Show Backlog in Tasks"
    Then the thread has 0 task controls named "Group tasks"
    When the app is quit and opened again
    And I click "Tasks" in the activity bar
    And I press the control "Show Backlog in Tasks"
    Then the thread has 0 task controls named "Group tasks"
    When I press the control "Show Up next in Tasks"
    Then the thread has 1 task control named "Group tasks"

  # The top of the page: the bear for All tasks; a compact one for the rest,
  # with chips on every view (Pressing is an ordinary one).
  @projects.tasks @task-workspace
  Scenario: All tasks shows the bear, a view its chips, a project neither
    When I click "Tasks" in the activity bar
    Then the thread has 1 task control named "The green bear ticking a checklist on a clipboard with a big pencil"
    And the thread has 0 task controls named "Add a condition"
    When I press the control "Show Backlog in Tasks"
    Then the thread has 0 task controls named "The green bear ticking a checklist on a clipboard with a big pencil"
    And the thread has 1 task control named "Add a condition"
    And the thread has 1 task control named "Say what to change"
    When I press the control "Show Pressing in Tasks"
    Then the thread has 1 task control named "Add a condition"
    And the thread has 1 task control named "Say what to change"
    And the thread has 1 task control named "Rename this view"
    When I press the control "Show Threadbear in Tasks"
    Then the thread has 0 task controls named "The green bear ticking a checklist on a clipboard with a big pencil"
    And the thread has 0 task controls named "Add a condition"
    And the thread has 1 task control named "Sort tasks"

  @projects.tasks @task-workspace
  Scenario: A starter view I delete stays deleted after a restart
    When I click "Tasks" in the activity bar
    Then the thread has 1 task control named "Show Up next in Tasks"
    When I right-click the view "Up next" in Tasks and choose "Delete"
    Then the thread has 0 task controls named "Show Up next in Tasks"
    When the app is quit and opened again
    And I click "Tasks" in the activity bar
    Then the thread has 1 task control named "Show Backlog in Tasks"
    And the thread has 0 task controls named "Show Up next in Tasks"

  # Saved views follow the user through the synced preferences
  # (userPrefs.taskViews): a newer list from another device replaces this
  # Mac's, and the view that was open has gone, so All tasks shows.
  @projects.tasks @task-workspace
  Scenario: Views saved on another device replace mine
    When I click "Tasks" in the activity bar
    And I press the control "Show Backlog in Tasks"
    Then the thread has 0 task controls named "Open task Make uploads resume after a crash"
    When another device saves the views "Bugs or urgent, Later"
    Then the thread has 1 task control named "Show Bugs or urgent in Tasks"
    And the thread has 1 task control named "Show Later in Tasks"
    And the thread has 0 task controls named "Show Backlog in Tasks"
    And the thread has 1 task control named "Open task Make uploads resume after a crash"
    # They were saved with a layout this version doesn't know: the list it is.
    When I press the control "Show Later in Tasks"
    Then the thread has 1 task control named "Group tasks"
    When the app is quit and opened again
    And I click "Tasks" in the activity bar
    Then the thread has 1 task control named "Show Bugs or urgent in Tasks"
    And the thread has 0 task controls named "Show Up next in Tasks"

  @projects.tasks @task-workspace
  Scenario: A view keeps its own sort
    When I click "Tasks" in the activity bar
    And I press the control "Show Pressing in Tasks"
    Then the task "Compare SQLite and plain files" appears before "Retry with backoff" in Tasks
    When I press the control "Sort tasks"
    And I choose "Oldest added" in the menu
    Then the task "Retry with backoff" appears before "Compare SQLite and plain files" in Tasks
    When I press the control "Show All tasks in Tasks"
    Then the task "Compare SQLite and plain files" appears before "Relay keys" in Tasks
    When I press the control "Show Pressing in Tasks"
    Then the task "Retry with backoff" appears before "Compare SQLite and plain files" in Tasks

  @projects.tasks @task-workspace
  Scenario: Save a suggested follow-up without sending or starting it
    When I open the thread "Tidy the imports in the uploader"
    And I open the menu of follow-up 1 on the card
    Then the follow-up's menu offers "Add to my next message | Start it in a new thread | Save as a task | Ask what this means"
    When I choose "Save as a task" in the follow-up's menu
    Then the thread has 1 task control named "Choose projects for this task"
    When I click Save task in the New task dialog
    Then the thread has 0 task controls named "Choose projects for this task"
    And the card in the composer says "Done"
    And the task "Turn on the lint rule that sorts imports" is todo with 0 linked threads
    When I click "Tasks" in the activity bar
    And I press the control "Show Backlog in Tasks"
    Then the thread has 1 task control named "Open task Turn on the lint rule that sorts imports"

  @projects.tasks @task-workspace
  Scenario: An old "Track: " follow-up is an ordinary follow-up I can save as a task
    When I open the thread "Tidy the imports in the uploader"
    And the agent there finishes with the follow-ups "Track: Turn on import sorting in CI" and "Rename the helper file"
    Then the card offers the follow-up "[ ] Track: Turn on import sorting in CI"
    And the thread has 0 task controls named "Add this to your tasks, in Backlog"
    When I open the menu of follow-up 1 on the card
    Then the follow-up's menu offers "Add to my next message | Start it in a new thread | Save as a task | Ask what this means"
    When I choose "Save as a task" in the follow-up's menu
    Then the thread has 1 task control named "Choose projects for this task"

  @projects.tasks @task-workspace
  Scenario: A task of mine the agent finished closes when I tick it on the Done card
    When I open the thread "Tidy the imports in the uploader"
    And the agent there finishes my task "Relay keys"
    Then the card offers the follow-up "[ ] Close #5 Relay keys"
    And the card in the composer says "Done"
    And the task "Relay keys" is waiting with 0 linked threads
    When I press the control "The agent says this is finished. Tick to close the task now"
    Then the card offers the follow-up "[x] Close #5 Relay keys"
    And the task "Relay keys" is done with 0 linked threads
    When I press the control "Closed. Untick to open it again"
    Then the card offers the follow-up "[ ] Close #5 Relay keys"
    And the task "Relay keys" is waiting with 0 linked threads
    When I archive the open thread
    Then the task "Relay keys" is waiting with 0 linked threads

  @projects.tasks @task-workspace
  Scenario: Tasks says an agent finished my task until I close it or set its status
    When I open the thread "Tidy the imports in the uploader"
    And the agent there finishes my task "Relay keys"
    And I archive the open thread
    And I click "Tasks" in the activity bar
    Then the thread has 1 task control named "An agent says this is finished. Mark it done, or set its status if it isn't"
    When I right-click the task "Relay keys" in Tasks and choose "Mark done"
    Then the thread has 0 task controls named "An agent says this is finished. Mark it done, or set its status if it isn't"
    And the task "Relay keys" is done with 0 linked threads

  @projects.tasks @task-workspace
  Scenario: A tick still closes a task if I archive before the runner saves it
    When I open the thread "Tidy the imports in the uploader"
    And the agent there finishes my task "Relay keys"
    Then the card offers the follow-up "[ ] Close #5 Relay keys"
    Given the runner takes a second to save the tick
    When I press the control "The agent says this is finished. Tick to close the task now"
    And I archive the open thread
    Then the task "Relay keys" is done with 0 linked threads

  @projects.tasks @task-workspace
  Scenario: Unfold a task in place, with its quiet subtasks sunk into one line
    Given nobody has touched the task "Retry with backoff" for 20 days
    When I click "Tasks" in the activity bar
    Then the thread has 1 task control named "Show subtasks of Make uploads resume after a crash"
    And the whole list has 0 task controls named "Open task Resume from the last good chunk"
    When I press the control "Show subtasks of Make uploads resume after a crash"
    And I scroll down in Tasks to "Open task Resume from the last good chunk"
    Then the thread has 1 task control named "Open task Resume from the last good chunk"
    And the whole list has 0 task controls named "Open task Retry with backoff"
    When I scroll down in Tasks to "Show 1 quiet subtask of Make uploads resume after a crash"
    And I press the control "Show 1 quiet subtask of Make uploads resume after a crash"
    And I scroll down in Tasks to "Open task Retry with backoff"
    Then the thread has 1 task control named "Open task Retry with backoff"
    When I scroll back to the top of Tasks
    And I press the control "Hide subtasks of Make uploads resume after a crash"
    Then the whole list has 1 task control named "Show subtasks of Make uploads resume after a crash"
    And the whole list has 0 task controls named "Open task Resume from the last good chunk"
    When I scroll down in Tasks to "Open task Pick a sidebar layout for tasks"
    Then the whole list has 0 task controls named "Open task Retry with backoff"

  @projects.tasks @task-workspace
  Scenario: New task shows shortcuts even after Tab and keeps Save centred
    When I click "Tasks" in the activity bar
    And I press the control "New task from anywhere"
    Then New task has even gaps around Save and no shortcut badges
    When I hold ⌘
    Then New task has even gaps around Save and all six shortcut badges
    When I let go of ⌘
    Then New task has even gaps around Save and no shortcut badges
    When I press Tab
    And I hold ⌘
    Then New task has even gaps around Save and all six shortcut badges
    When I let go of ⌘
    Then New task has even gaps around Save and no shortcut badges

  @projects.tasks @task-workspace
  Scenario: Return on an empty title keeps New task open for typing
    When I click "Tasks" in the activity bar
    And I press the control "New task from anywhere"
    And I press Return
    Then the thread has 1 task control named "Choose projects for this task"
    When I type "Check the saved draft" where the cursor is
    And I press the control "Choose projects for this task"
    And I press the control "Toggle Threadbear"
    And I press Return
    Then the task "Check the saved draft" is todo with 0 linked threads
    And the thread has 0 task controls named "Choose projects for this task"

  @projects.tasks @task-workspace
  Scenario: A long dictated task saves at once and gets a short title
    When I click "Tasks" in the activity bar
    And I press the control "New task from anywhere"
    And I type "I need to book the van for the market stall so we can carry the tables on Saturday." where the cursor is
    And I press Return
    Then the thread has 0 task controls named "Choose projects for this task"
    And the task "Book the van for the market stall" was saved to be titled in the background, with "I need to book the van for the market stall so we can carry the tables on Saturday." as its details
    And the task "Book the van for the market stall" was saved with "title list priority projects tags due kind" left on automatic

  @projects.tasks @task-workspace
  Scenario: New task takes a priority and suggests a project from the title's words
    When I click "Tasks" in the activity bar
    And I press the control "New task from anywhere"
    And I type "Resume uploads on flaky wifi" where the cursor is
    Then the thread has 1 task control named "Clear the suggested project"
    When I press the control "Set priority"
    And I press the control "Set priority to Urgent"
    And I press Return
    Then the task "Resume uploads on flaky wifi" was saved as urgent priority in project "p_3b1d9e20"
    And the task "Resume uploads on flaky wifi" was saved with "list projects tags due kind" left on automatic
    And the thread has 1 task control named "Urgent priority"

  @projects.tasks @task-workspace
  Scenario: New task leaves every field it isn't given on automatic, and No priority keeps it empty
    When I click "Tasks" in the activity bar
    And I press the control "New task from anywhere"
    And I type "Water the plants" where the cursor is
    And I press Return
    Then the New task dialog has closed
    And the task "Water the plants" was saved with "list priority projects tags due kind" left on automatic
    When I press the control "New task from anywhere"
    And I type "Sweep the yard" where the cursor is
    And I press the control "Set priority"
    And I press the control "Remove the priority"
    And I press Return
    Then the New task dialog has closed
    And the task "Sweep the yard" was saved with "list projects tags due kind" left on automatic
    When the small model fills in "Water the plants" as high priority, due "2026-12-22"
    And I press the control "Show All tasks in Tasks"
    And I press the control "Open task Water the plants"
    Then the thread has 1 task control named "Change priority. Filled in from what you wrote"
    And the thread has 1 task control named "Change the due date. Filled in from what you wrote"

  @projects.tasks @task-workspace
  Scenario: A task's due date is picked from a calendar and cleared from its chip
    When I click "Tasks" in the activity bar
    And I press the control "New task from anywhere"
    And I type "Pack the picnic blanket" where the cursor is
    And I press Return
    Then the New task dialog has closed
    When I press the control "Show No project in Tasks"
    Then the thread has 1 task control named "Open task Pack the picnic blanket"
    When I press the control "Open task Pack the picnic blanket"
    And I press the control "Set a due date"
    And I press the control "Due tomorrow"
    Then the task "Pack the picnic blanket" was saved due tomorrow
    And the thread has 1 task control named "Change the due date"
    When I press the control "Clear the due date"
    Then the task "Pack the picnic blanket" was saved with no due date
    And the thread has 1 task control named "Set a due date"

  @projects.tasks @task-workspace
  Scenario: A task's right-click menu has every field, and Delete removes it for good after asking
    When I click "Tasks" in the activity bar
    And I right-click the task "Relay keys" in Tasks
    Then the row's menu offers "Open | Start work on it | Draft a thread for it | Mark done | Status | Priority | List | Projects | Owner | Type | Copy title | Copy #5 | Delete…"
    When I right-click the task "Relay keys" in Tasks and choose "Mark done"
    Then the task "Relay keys" is done with 0 linked threads
    When I press the control "Put the task back as it was"
    Then the task "Relay keys" is waiting with 0 linked threads
    When I right-click the task "Relay keys" in Tasks and choose "Delete…"
    Then a dialog offers "Delete | Cancel"
    When I press "Delete" in the dialog
    Then the runner has no task "Relay keys"
    And the thread has 0 task controls named "Open task Relay keys"
