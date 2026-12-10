Feature: A folder in the side pane
  As someone looking at what's on disk beside a thread
  I want a Finder-like list of the thread's folder
  So I can find a file without leaving the app

  Background:
    Given the app is connected to a runner with the demo threads

  @folder.filespanel @folder.list
  Scenario: The Files panel lists the thread's folder, folders first
    When I open the thread "Rebuild the three landing pages"
    And I show the "threadbear.files" section of the pane
    Then the folder lists "docs, logs, mockups, recordings, screens, src" first
    And the folder says it's sorted by "name up"

  @folder.list
  Scenario: Sorting by name the other way turns the list round
    Given the thread's folder is showing in the pane for "Rebuild the three landing pages"
    When I sort the folder by "name" descending
    Then the folder lists "src, screens, recordings, mockups, logs, docs" first
    And the folder says it's sorted by "name down"

  @folder.list
  Scenario: Expanding a folder lists its rows under it
    Given the thread's folder is showing in the pane for "Rebuild the three landing pages"
    When I expand the folder row "logs"
    Then the folder shows 7 rows in all

  @folder.list
  Scenario: A double-click goes into a folder, and Back comes back
    Given the thread's folder is showing in the pane for "Rebuild the three landing pages"
    When I double-click the folder row "logs"
    Then the pane is browsing the folder "logs"
    And the folder lists "docs-build.txt" first
    When I press Back in the pane
    Then the pane shows the thread's folder again

  @folder.pathbar
  Scenario: The path bar names each folder down to this one
    Given the thread's folder is showing in the pane for "Rebuild the three landing pages"
    When I double-click the folder row "logs"
    Then the path bar ends with "site > logs"

  # Mike, 8 Dec 2026: a file open in the pane had no way to its folders. Its
  # path bar ends with the file's folder, as the tab already names the file.
  @folder.pathbar
  Scenario: A file's path bar opens its folder in the same tab, and Back comes back to the file
    When I open the thread "Rebuild the three landing pages"
    And I click the highlight "copy-review.md"
    Then the pane is showing the file "docs/copy-review.md"
    And the file's path bar ends with "> docs"
    When I click "docs" in the file's path bar
    Then the folder "docs" is open as a normal panel beside Highlights
    And the folder has "copy-review.md" picked
    When I press Back in the pane
    Then the file "docs/copy-review.md" is open as a normal panel beside Highlights

  # Mike, 8 Dec 2026: up from a file, the path bar should still show where
  # it came from, faint, to go back down; and Back and Forward live on it.
  @folder.pathbar
  Scenario: The path bar keeps a grey trail back down, and goes Back and Forward
    When I open the thread "Rebuild the three landing pages"
    And I click the highlight "copy-review.md"
    Then the pane is showing the file "docs/copy-review.md"
    When I click "site" in the file's path bar
    Then the folder "site" is open as a normal panel beside Highlights
    And the path bar's grey trail reads "docs > copy-review.md"
    When I click "docs" in the folder's path bar
    Then the path bar's grey trail reads "copy-review.md"
    When I press Back on the path bar
    Then the path bar's grey trail reads "docs > copy-review.md"
    When I press Forward on the path bar
    Then the path bar's grey trail reads "copy-review.md"
    When I click "copy-review.md" in the folder's path bar
    Then the file "docs/copy-review.md" is open as a normal panel beside Highlights
    When I press Back on the path bar
    Then the folder "docs" is open as a normal panel beside Highlights

  # 9 Dec 2026: with the folder's panel open already, a file's path bar
  # brought it forward while still updating the app, and the app crashed.
  # The folder's panel is in front of Highlights then, so the file opens by path.
  @folder.pathbar
  Scenario: A file's path bar brings forward its folder's panel when it's open already
    When I open the thread "Rebuild the three landing pages"
    And I click the highlight "copy-review.md"
    And I click "docs" in the file's path bar
    Then the folder "docs" is open as a normal panel beside Highlights
    When I open "docs/copy-review.md" in the thread's folder in the pane
    Then the file "docs/copy-review.md" is open as a normal panel beside Highlights
    When I click "docs" in the file's path bar
    Then the folder "docs" is open as a normal panel beside Highlights
    And the folder has "copy-review.md" picked

  # Code opens ready to type in, drawn apart from read-only files, and the
  # path bar first shipped on the read-only ones only (Mike, 8 Dec 2026).
  @folder.pathbar
  Scenario: A code file open to be worked on has the path bar too
    When I open the thread "Rebuild the three landing pages"
    And I open "src/hero.ts" in the thread's folder in the pane
    Then the file "src/hero.ts" is open as a normal panel beside Highlights
    And the file's path bar ends with "> src"
    When I click "src" in the file's path bar
    Then the folder "src" is open as a normal panel beside Highlights
    And the folder has "hero.ts" picked

  @folder.menu
  Scenario: A row's right-click menu offers what can be done with it
    Given the thread's folder is showing in the pane for "Rebuild the three landing pages"
    When I right-click the folder row "docs"
    Then the folder menu offers "Open | Open in Finder | Reveal in Finder | Copy path | --- | Show as icons | Sort by | Show hidden files"

  @folder.menu
  Scenario: The empty space's right-click menu opens or copies the folder that's showing
    Given the thread's folder is showing in the pane for "Rebuild the three landing pages"
    When I right-click the folder's empty space
    Then the folder menu offers "Open in Finder | Copy path | --- | Show as icons | Sort by | Show hidden files"

  @folder.menu
  Scenario: Right-clicking the folder's empty space opens only its menu, not the panel menu
    Given the thread's folder is showing in the pane for "Rebuild the three landing pages"
    When I right-click the visible folder background
    Then exactly one context menu offers "Copy path | Show hidden files"

  @folder.list @foundation.filewatch
  Scenario: A file made in the open folder shows up, and one taken away goes
    Given the thread's folder is showing in the pane for "Rebuild the three landing pages"
    When a file "notes.txt" is made in the thread's folder
    Then the folder lists "notes.txt"
    When the file "notes.txt" is taken out of the thread's folder
    Then the folder no longer lists "notes.txt"

  @folder.list @folder.menu
  Scenario: More than one row can be picked, and the menu then copies all their paths
    Given the thread's folder is showing in the pane for "Rebuild the three landing pages"
    When I pick the folder row "docs"
    And I add the folder row "logs" to the picked rows
    Then the folder has "docs + logs" picked
    When I right-click the folder row "logs"
    Then the folder menu offers "Open | Copy paths | Show as icons"

  @folder.keys
  Scenario: Return opens the picked row, and ⌘↑ comes back up with it picked
    Given the thread's folder is showing in the pane for "Rebuild the three landing pages"
    When I pick the folder row "logs"
    And I press "return" in the folder
    Then the pane is browsing the folder "logs"
    When I press "cmd-up" in the folder
    Then the pane shows the thread's folder again
    And the folder has "logs" picked

  @folder.keys
  Scenario: ⌘⇧. shows the hidden files and hides them again
    Given a hidden file ".env" is in the folder of "Rebuild the three landing pages"
    And the thread's folder is showing in the pane for "Rebuild the three landing pages"
    Then the folder doesn't list ".env"
    When I press "cmd-shift-." in the folder
    Then the folder lists ".env"
    When I press "cmd-shift-." in the folder
    Then the folder doesn't list ".env"

  @folder.keys
  Scenario: Typing a name picks its row, and Space looks at what's picked
    Given the thread's folder is showing in the pane for "Rebuild the three landing pages"
    When I type "sc" in the folder
    Then the folder has "screens" picked
    And Space would look at "screens"

  @folder.icons
  Scenario: Show as icons draws the folder as tiles, and what's picked carries across
    Given the thread's folder is showing in the pane for "Rebuild the three landing pages"
    When I choose "Show as icons" from the folder's menu
    Then the folder is showing as "icons"
    When I pick the folder row "screens"
    And I choose "Show as a list" from the folder's menu
    Then the folder is showing as "list"
    And the folder has "screens" picked

  @folder.pathbar
  Scenario: The path bar's … is a menu of the folders above the ones it shows
    Given the thread "Rebuild the three landing pages" works in a folder too deep for the path bar to show whole
    And the thread's folder is showing in the pane for "Rebuild the three landing pages"
    Then the path bar's … menu starts with the folder above the first one it shows
    When I pick the last folder in the path bar's … menu
    Then the pane is browsing that folder
