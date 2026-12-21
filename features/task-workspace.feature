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
    And the thread has 1 task control named "Low priority"
    And the thread has 1 task control named "Medium priority"
    And the thread has 2 task controls named "High priority"
    And the thread has 0 task controls named "Open task Ship the release notes"
    And the thread has 0 task controls named "Open task Retry with backoff"
    When I press the control "Show Needs you in Tasks"
    Then the thread has 1 task control named "Open task Pick a sidebar layout for tasks"
    And the thread has 0 task controls named "Open task Relay keys"
    When I press the control "Lay tasks out as a list, columns or a calendar"
    And I choose "Columns" in the menu
    Then the thread has 1 task control named "Open task Pick a sidebar layout for tasks"
    And the thread has 0 task controls named "Group tasks"
    When I press the control "Lay tasks out as a list, columns or a calendar"
    And I choose "List" in the menu
    Then the thread has 1 task control named "Group tasks"

  @projects.tasks @task-workspace
  Scenario: The calendar puts each task on the day it's due, subtasks too
    When I click "Tasks" in the activity bar
    And I press the control "Lay tasks out as a list, columns or a calendar"
    And I choose "Calendar" in the menu
    Then the thread has 1 task control named "Open task Compare SQLite and plain files"
    And the thread has 1 task control named "Open task Retry with backoff"
    And the thread has 0 task controls named "Open task Relay keys"
    When I press the control "Show tasks with no due date, to drag onto a day"
    Then the thread has 1 task control named "Open task Relay keys"
    When I press the control "Hide tasks with no due date"
    Then the thread has 0 task controls named "Open task Relay keys"
    When I press the control "Next month"
    Then the thread has 1 task control named "Go to this month"
    When I press the control "Go to this month"
    Then the thread has 1 task control named "Open task Compare SQLite and plain files"

  @projects.tasks @task-workspace
  Scenario: The Tasks button counts what's pressing, and its right-click chooses what counts
    Then the activity bar's "Tasks" button counts 2
    And the activity bar's "Tasks" button's count is red
    When I right-click "Tasks" in the activity bar
    And I press the control "Stop counting overdue tasks"
    Then the activity bar's "Tasks" button counts 1
    And the activity bar's "Tasks" button's count is amber
    When I press the control "Show the tasks the badge counts"
    Then the sidebar shows the "tasks" view
    And the thread has 1 task control named "Open task Compare SQLite and plain files"
    And the thread has 0 task controls named "Open task Relay keys"

  @projects.tasks @task-workspace
  Scenario: Sort, group and widen the list of tasks from the icons beside the add box
    When I click "Tasks" in the activity bar
    And I press the control "Sort tasks"
    And I choose "Oldest added" in the menu
    Then the task "Pick a sidebar layout for tasks" appears before "Relay keys" in Tasks
    When I press the control "Group tasks"
    And I choose "Status" in the menu
    Then the thread has 1 task control named "Hide Backlog tasks"
    And the task "Pick a sidebar layout for tasks" appears before "Make uploads resume after a crash" in Tasks
    When I press the control "Choose which tasks show"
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
    Then the thread has 0 task controls named "Choose projects for this task"
    When I press the control "Show No project in Tasks"
    Then the thread has 1 task control named "Open task Try out the new mailbox"
    When I press the control "Open task Try out the new mailbox"
    And I press the control "Move to Up next without starting a thread"
    And I press the control "Show Up next in Tasks"
    Then the thread has 1 task control named "Open task Try out the new mailbox"
    When I press the control "Draft a thread for #1"
    Then the composer's chips are "task: #1 Try out the new mailbox"
    And the task "Try out the new mailbox" is todo with 0 linked threads
    When I press Return
    Then the task "Try out the new mailbox" is doing with 1 linked thread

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
    Then the thread has 1 task control named "Unlink Compare SQLite and plain files for the runner from this task"
    When I press the control "Unlink Compare SQLite and plain files for the runner from this task"
    Then the thread has 0 task controls named "Unlink Compare SQLite and plain files for the runner from this task"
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
  @projects.tasks @task-workspace
  Scenario: Say what a view shows, save it, and it's in the left bar
    When I click "Tasks" in the activity bar
    And I press the control "Make a view by saying what it shows"
    And I type "high priority with no due date" where the cursor is
    And I press Return
    Then the thread has 1 task control named "Save this view"
    And the thread has 1 task control named "Open task Make uploads resume after a crash"
    And the thread has 0 task controls named "Open task Relay keys"
    When I press the control "Save this view"
    Then the thread has 1 task control named "Show High, no date in Tasks"
    And the thread has 0 task controls named "Save this view"
    And the thread has 1 task control named "Open task Make uploads resume after a crash"
    And the thread has 0 task controls named "Open task Relay keys"

  @projects.tasks @task-workspace
  Scenario: A sentence it can't read keeps the box up and says why
    When I click "Tasks" in the activity bar
    And I press the control "Make a view by saying what it shows"
    And I type "the ones that feel heavy" where the cursor is
    And I press Return
    Then the thread has 1 task control named "Nothing in that could be read as a filter."
    And the thread has 0 task controls named "Add a condition to save it"
    When I press the control "Make the view by picking its filters yourself"
    Then the thread has 1 task control named "Add a condition to save it"
    When I press the control "Don't save this view"
    Then the thread has 1 task control named "Make a view by saying what it shows"

  @projects.tasks @task-workspace
  Scenario: An example sentence makes a view, and it can be said again
    When I click "Tasks" in the activity bar
    And I press the control "Make a view by saying what it shows"
    And I press the control "Make a view from “high priority with no due date”"
    Then the thread has 1 task control named "Save this view"
    And the thread has 1 task control named "Open task Make uploads resume after a crash"
    When I press the control "Change what you said this view shows"
    And I press the control "Don't make this view"
    Then the thread has 1 task control named "Save this view"

  @projects.tasks @task-workspace
  Scenario: Correct a chip before saving a view
    When I click "Tasks" in the activity bar
    And I press the control "Make a view by saying what it shows"
    And I type "high priority with no due date" where the cursor is
    And I press Return
    Then the thread has 1 task control named "Open task Make uploads resume after a crash"
    And the thread has 1 task control named "Priority is: make it is not"
    When I press the control "Priority is: make it is not"
    Then the thread has 0 task controls named "Open task Make uploads resume after a crash"
    And the thread has 1 task control named "Open task Relay keys"
    And the thread has 0 task controls named "Open task Compare SQLite and plain files"
    When I press the control "Remove Due date is No date"
    Then the thread has 1 task control named "Open task Compare SQLite and plain files"
    When I press the control "Choose which priority it shows"
    And I choose "Urgent" in the menu
    Then the menu lists "[x] High | [x] Urgent"
    When I choose "Urgent" in the menu
    Then the menu lists "[x] High | Urgent"
    When I press the control "Save this view"
    And I press the control "Show All tasks in Tasks"
    And I press the control "Show High, no date in Tasks"
    Then the thread has 1 task control named "Open task Relay keys"
    And the thread has 0 task controls named "Open task Make uploads resume after a crash"

  @projects.tasks @task-workspace
  Scenario: Conditions joined by "or" show tasks matching either, and a plain chip narrows them
    When I click "Tasks" in the activity bar
    And I press the control "Make a view by saying what it shows"
    And I type "in the backlog or due today" where the cursor is
    And I press Return
    Then the thread has 1 task control named "A task shows when any of these holds"
    And the thread has 1 task control named "Remove List is Backlog"
    And the thread has 1 task control named "Remove Due date is Today"
    When I press the control "Save this view"
    Then the thread has 1 task control named "Show In the backlog or due today in Tasks"
    And the thread has 1 task control named "Open task Relay keys"
    And the thread has 1 task control named "Open task Compare SQLite and plain files"
    And the thread has 0 task controls named "Open task Retry with backoff"
    When I right-click the view "In the backlog or due today" in Tasks and choose "Change what it shows…"
    And I press the control "Add a condition"
    And I choose "Priority > Low" in the menu
    Then the thread has 1 task control named "A task shows when any of these holds"
    And the thread has 0 task controls named "Open task Relay keys"
    And the thread has 1 task control named "Open task Compare SQLite and plain files"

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
    And I press the control "Save as task: Turn on the lint rule that sorts imports"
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
    And the thread has 1 task control named "Save as task: Track: Turn on import sorting in CI"
    And the thread has 1 task control named "Save as task: Rename the helper file"
    And the thread has 0 task controls named "Add this to your tasks, in Backlog"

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
    And the thread has 0 task controls named "Open task Resume from the last good chunk"
    When I press the control "Show subtasks of Make uploads resume after a crash"
    Then the thread has 1 task control named "Open task Resume from the last good chunk"
    And the thread has 0 task controls named "Open task Retry with backoff"
    When I scroll down in Tasks to "Show 1 quiet subtask of Make uploads resume after a crash"
    And I press the control "Show 1 quiet subtask of Make uploads resume after a crash"
    And I scroll down in Tasks to "Open task Retry with backoff"
    Then the thread has 1 task control named "Open task Retry with backoff"
    When I press the control "Hide subtasks of Make uploads resume after a crash"
    Then the thread has 0 task controls named "Open task Resume from the last good chunk"
    And the thread has 0 task controls named "Open task Retry with backoff"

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
    Then the task "Water the plants" was saved with "list priority projects tags due kind" left on automatic
    When I press the control "New task from anywhere"
    And I type "Sweep the yard" where the cursor is
    And I press the control "Set priority"
    And I press the control "Remove the priority"
    And I press Return
    Then the task "Sweep the yard" was saved with "list projects tags due kind" left on automatic
    When the small model fills in "Water the plants" as high priority, due "2026-12-22"
    And I press the control "Show All tasks in Tasks"
    And I press the control "Open task Water the plants"
    Then the thread has 2 task controls named "Filled in from what you wrote. Change it to make it yours"

  @projects.tasks @task-workspace
  Scenario: A task's due date is picked from a calendar and cleared from its chip
    When I click "Tasks" in the activity bar
    And I press the control "New task from anywhere"
    And I type "Pack the picnic blanket" where the cursor is
    And I press Return
    And I press the control "Show No project in Tasks"
    And I press the control "Open task Pack the picnic blanket"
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
    Then the row's menu offers "Open | Draft a thread for it | Mark done | Status | Priority | List | Projects | Owner | Type | Copy title | Copy #5 | Delete…"
    When I right-click the task "Relay keys" in Tasks and choose "Mark done"
    Then the task "Relay keys" is done with 0 linked threads
    When I press the control "Put the task back as it was"
    Then the task "Relay keys" is waiting with 0 linked threads
    When I right-click the task "Relay keys" in Tasks and choose "Delete…"
    Then a dialog offers "Delete | Cancel"
    When I press "Delete" in the dialog
    Then the runner has no task "Relay keys"
    And the thread has 0 task controls named "Open task Relay keys"
