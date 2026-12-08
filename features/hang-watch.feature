Feature: The hang watch
  As someone whose app sometimes freezes
  I want a freeze caught while it's happening, with what the app was stuck doing
  So the cause can be found and fixed, not guessed at from where the logs stop

  Background:
    Given the app is connected to a runner with the demo threads

  # A scripted app watches into a folder beside its automation file and sends
  # nothing; the installed app does the same into ~/Library/Logs/Threadbear/hangs
  # and sends the long ones to Sentry at its next launch.
  @system.hangwatch
  Scenario: A stall of four seconds or more is noted with a sample of the stuck main thread
    When the app's main thread is stuck for 10 seconds
    Then the hang watch has noted a stall of about 10 seconds
    And its sample shows the main thread stuck in the app's scripted control

  # Starting a folder watch waits on the Mac's file events service
  # (FSEventStreamStart), which a big delete elsewhere can keep busy for
  # seconds: on 2 Dec two fuzz rounds caught the app stuck 4 to 18 s at its
  # start in the watch on shortcuts.json's folder. The watch starts on a
  # thread of its own (file_watch.rs), and once it has started the file is
  # read again, for a change made while it was starting.
  @system.hangwatch @foundation.filewatch
  Scenario: A busy file events service doesn't freeze the app while a file's watch starts
    Given the Mac's file events service takes 8 seconds to start a watch
    When I open the thread "Rebuild the three landing pages"
    And I open "logs/docs-build.txt" in the thread's folder in the pane
    Then the pane shows a "text" page with the words "Could not resolve image"
    When "logs/docs-build.txt" in the thread's folder is rewritten as "Build passed in 9.8s."
    Then the pane shows a "text" page with the words "Build passed in 9.8s."
    And the hang watch has noted no stall
    When "logs/docs-build.txt" in the thread's folder is rewritten as "Build failed again."
    Then the pane shows a "text" page with the words "Build failed again."
