# Shared

What more than one app uses, so no app owns it and deleting one app (as the
Swift Mac app's `app/` was on 2 Dec 2026) leaves the others whole. Each app takes it from here; one that can't (a build that needs a real
file in its own folder) keeps a copy, and `runner/test/unit/shared-copies.test.ts`
checks the copy is the same bytes.

- `cases/`: one rule's test cases each, run by every app that has the rule
  (cases/README.md).
- `stories/`: the cross-platform UI state catalog (`catalog.json`) used by
  `scripts/stories/` to capture and compare screenshots across platforms
  (stories/README.md).
- `mock-kit/`: parts for mockups that look like the desktop app, read from its
  source as they're built (mock-kit/README.md).
- `art/`: pictures in the apps: the Home page's Scheduled and Librarian
  pictures (desktop/gpui/src/home_page.rs).
- `rich/`: Pele, the diagram library for `rich` blocks, and its licence.
  The desktop app builds it in (desktop/web/src/mac/rich.rs). The iPhone app (`ios/Threadbear/Rich`) and
  Android (`android-native/app/src/main/assets`) keep copies.
- `icons/threadbear.png`: the bear, 1024 px, the one icon everything uses: the
  Mac bundle, the site's icons, the runner launcher and the mock runner's
  sample project icon are made from it. When it changes, copy it to the
  iPhone's and Android's icons and bump the icon version in
  `runner/launcher/build-launcher.sh`.

Not here: the mock runner (`mock-runner/`, its own package), the real-screen
test tools (`features/tools`), Sentry's package (`ios/SentryBinary`).
