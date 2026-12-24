Feature: Looking at a picture in the transcript
  As someone reading what an agent found or made
  I want a click on a picture to show it, with the rest of its message a step away
  So I can look without leaving the thread

  Background:
    Given the app is connected to a runner with the demo threads

  @transcript.images
  Scenario: A picture in the reply opens on its own
    When I open the thread "Make uploads resume after a crash"
    And a reply with two separate screenshots streams in
    And I click the second screenshot in the reply
    Then the viewer shows picture 1 of 1 "upload-times.png"
    When I press Escape in the viewer
    Then the viewer is closed

  @transcript.images
  Scenario: Pictures on back-to-back lines each show full size
    When I open the thread "Make uploads resume after a crash"
    And a reply with two screenshots on back-to-back lines streams in
    And I click the second screenshot in the reply
    Then the viewer shows picture 1 of 1 "upload-times.png"

  @transcript.images
  Scenario: A click on a picture shows it, among the rest of its message's pictures
    When I open the thread "Make uploads resume after a crash"
    And I open the line saying "Worked for 21s"
    And I click picture 2 of the row of 2 pictures
    Then the viewer shows picture 2 of 2 "upload-times.png"

  @transcript.images
  Scenario: The arrows go through the message's pictures and Escape closes
    When I open the thread "Make uploads resume after a crash"
    And I open the line saying "Worked for 21s"
    And I click picture 1 of the row of 2 pictures
    Then the viewer shows picture 1 of 2 "progress-after.png"
    When I step the viewer forward
    Then the viewer shows picture 2 of 2 "upload-times.png"
    When I step the viewer forward
    Then the viewer shows picture 1 of 2 "progress-after.png"
    When I press Escape in the viewer
    Then the viewer is closed

  # The viewer was drawn by the side pane, so it only came up with a thread
  # open: a thumbnail clicked in a new thread's box opened it out of sight
  # (Mike, 11 Dec). The click's answer alone didn't show that.
  @composer.chiphover
  Scenario: A picture in a new thread's box opens where it can be seen
    When I start a new thread
    And I paste the picture into the composer
    And the composer holds 1 picture
    Then clicking the thumbnail of picture 1 opens picture 1 of 1
    And the picture viewer is on screen
    When I press Escape in the viewer
    Then the viewer is closed

  @transcript.images
  Scenario: A pinch zooms the picture, a double-click fits it, and the next picture starts fitted
    When I open the thread "Make uploads resume after a crash"
    And I open the line saying "Worked for 21s"
    And I click picture 1 of the row of 2 pictures
    Then the viewer shows picture 1 of 2 "progress-after.png"
    When I pinch in on the viewer's picture
    Then the viewer's picture is zoomed in
    When I double-click the viewer's picture
    Then the viewer's picture is fitted
    When I pinch in on the viewer's picture
    And I step the viewer forward
    Then the viewer shows picture 2 of 2 "upload-times.png"
    And the viewer's picture is fitted

  # Mike, 22 Dec 2026: the picture could be copied from the reply, but not
  # once it was open over the window.
  @transcript.images
  Scenario: Right-clicking the open picture copies it
    When I open the thread "Make uploads resume after a crash"
    And I open the line saying "Worked for 21s"
    And I click picture 2 of the row of 2 pictures
    Then the viewer shows picture 2 of 2 "upload-times.png"
    When I right-click the viewer's picture and choose "Copy image"
    Then the clipboard holds the picture "upload-times.png"
    And the viewer shows picture 2 of 2 "upload-times.png"
    When I press Escape in the viewer
    Then the viewer is closed

  # Mike, 22 Dec 2026: "it doesn't animate up into this lightbox mode and it
  # should." He picked growing from its place over a bounce and a fade.
  @transcript.images
  Scenario: A picture grows out of its place in the reply and shrinks back into it
    When I open the thread "Make uploads resume after a crash"
    And a reply with two separate screenshots streams in
    And I click the second screenshot in the reply
    Then the viewer shows picture 1 of 1 "upload-times.png"
    And the picture grew out of its place in the reply
    When I press Escape in the viewer
    Then the viewer is closed
    And the picture shrank back into its place
