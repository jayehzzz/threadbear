Feature: Ask the librarian about a task
  The task panel has an Ask librarian button beside Mark complete. It opens a
  small box under the bar: say what to change and it's done, with Undo, or
  ask something and get an answer, with buttons when there's something to
  decide. Nothing is merged or dropped until its button is pressed. The box
  closes with its cross, Esc, its button again, or by itself once it's been
  quiet for a minute, but never with an answer coming, something half typed
  or a button still to press.

  Background:
    Given the app is connected to a runner with the demo threads
    And I click "Tasks" in the activity bar
    And I press the control "Show All tasks in Tasks"
    And I press the control "Open task Relay keys"
    And I press the control "Ask the librarian about this task"

  @projects.tasks @task-workspace @projects.tasklibrarian
  Scenario: Say what to change, and take it back
    When I type "Put this in Ideas" where the cursor is
    And I press Return
    Then the thread has 1 task control named "Put it back as it was"
    And the task "Relay keys" is in the list "Ideas"
    When I press the control "Put it back as it was"
    Then the task "Relay keys" is in the list "Backlog"
    And the thread has 0 task controls named "Put it back as it was"
    # The cursor is still in the box after a press, for the next question.
    When I type "What now?" where the cursor is
    And I press Return
    Then the librarian's box says "You asked: What now? (1 earlier)"

  @projects.tasks @task-workspace @projects.tasklibrarian
  Scenario: A merge waits for its button, and Undo brings the other task back
    When I press the control "Open task Compare SQLite and plain files"
    Then the thread has 0 task controls named "Close this (Esc)"
    When I press the control "Ask the librarian about this task"
    And I type "Is this a duplicate?" where the cursor is
    And I press Return
    Then the thread has 1 task control named "Merge #5 into this"
    And the thread has 1 task control named "Open #5 Relay keys · Waiting"
    And the task "Relay keys" is waiting with 0 linked threads
    When the librarian's box has been quiet for a minute
    Then the thread has 1 task control named "Leave everything as it is"
    When I press the control "Merge #5 into this"
    Then the task "Relay keys" is dropped with 0 linked threads
    When I press the control "Put it back as it was"
    Then the task "Relay keys" is waiting with 0 linked threads

  @projects.tasks @task-workspace @projects.tasklibrarian
  Scenario: Leave it takes the buttons away and changes nothing
    When I press the control "Open task Compare SQLite and plain files"
    And I press the control "Ask the librarian about this task"
    And I type "Is this a duplicate?" where the cursor is
    And I press Return
    And I press the control "Leave everything as it is"
    Then the thread has 0 task controls named "Merge #5 into this"
    And the task "Relay keys" is waiting with 0 linked threads

  @projects.tasks @task-workspace @projects.tasklibrarian
  Scenario: The box closes when I'm done with it, and the task stays open
    When I press Escape in the librarian's box
    Then the thread has 0 task controls named "Close this (Esc)"
    And the thread has 1 task control named "Close task details (Esc)"
    When I press the control "Ask the librarian about this task"
    And I press the control "Close this (Esc)"
    Then the thread has 0 task controls named "Close this (Esc)"
    When I press the control "Ask the librarian about this task"
    And I press the control "Close the librarian's box"
    Then the thread has 0 task controls named "Close this (Esc)"

  @projects.tasks @task-workspace @projects.tasklibrarian
  Scenario: The box closes by itself once it's quiet, but not over something half typed
    When I type "Is this" where the cursor is
    And the librarian's box has been quiet for a minute
    Then the thread has 1 task control named "Close this (Esc)"
    When I type " full? No room" where the cursor is
    And I press Return
    Then the librarian's box says "The librarian has no room right now. Try again in a while."
    When the librarian's box has been quiet for a minute
    Then the thread has 0 task controls named "Close this (Esc)"
    And the thread has 1 task control named "Close task details (Esc)"
