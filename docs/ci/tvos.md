---
description: Run tvOS simulators in CI on macOS runners - selecting Xcode, making sure the tvOS runtime exists, building for the simulator and running the tvos project.
---

# tvOS on macOS

tvOS simulators run only on macOS with Xcode. A CI job selects an Xcode version, makes sure the tvOS simulator runtime is installed, builds the app for the simulator and runs the `tvos` project.

```yaml
jobs:
  tvos:
    runs-on: macos-15
    timeout-minutes: 60
    steps:
      - uses: actions/checkout@v5
      - uses: actions/setup-node@v5
        with:
          node-version: 24
          cache: npm

      - name: Select Xcode
        run: sudo xcode-select -s /Applications/Xcode_16.4.app

      - name: Ensure the tvOS simulator runtime
        run: |
          runtimes=$(xcrun simctl list runtimes)
          grep -q tvOS <<< "$runtimes" || xcodebuild -downloadPlatform tvOS

      - name: Build for the simulator
        run: |
          xcodebuild -workspace ios/Example.xcworkspace -scheme Example-tvOS \
            -sdk appletvsimulator -configuration Debug -derivedDataPath build/xcode
          cp -R build/xcode/Build/Products/Debug-appletvsimulator/Example.app build/

      - run: npm ci
      # Traces (`trace: 'on-first-retry'`, ...) show the device through Playwright's headless Chromium.
      - run: npx playwright install --only-shell chromium
      - run: npx playwright test --project=tvos

      - uses: actions/upload-artifact@v4
        if: ${{ !cancelled() }}
        with:
          name: report-tvos
          path: |
            playwright-report
            test-results
            toets-report
```

## Adapting it

- **Pin Xcode** and the tvOS runtime together; match `osVersion` in your config. Runner images change their default Xcode over time.
- **Managed mode** creates and boots Apple TV simulators and shuts each down when its worker is done: on CI (`CI` set) the reuse policy is `never`, so no run inherits a warm simulator. On 3-4 vCPU Apple Silicon runners, 1 worker per job avoids CPU contention. Each job spends a few minutes on setup and booting its simulator (and WebDriverAgent) before the first test: shard across jobs (`--shard=1/2`) only when the tests take well longer than that.
- **Build once, for the runner's architecture.** Compile only `arm64` on Apple Silicon runners (`ARCHS=arm64 ONLY_ACTIVE_ARCH=YES`) to cut build time. Cache the `.app` keyed by the app's sources and the Xcode build, and build it in the test job when the cache misses; a separate build job passing the `.app` as an artifact (a tar archive, to keep symlinks and permissions) is one more macOS runner to wait for.
- **Traces need Playwright's Chromium.** A native trace shows the device on a page in Playwright's headless Chromium ([native traces](../reference/test/docs/reporting.md#native-traces-the-mirror-page)). Without it the tests still run, and their traces have steps and attachments only, with a `warning` annotation. The headless shell is enough (`--only-shell`). Drop the install step if you never record traces.
- **Cache** WebDriverAgent and Appium drivers; see [Caching](./caching.md).

## Traps

- **The first run builds WebDriverAgent**, which takes minutes. Without a cache, every run pays it.
- **Device builds do not run on simulators.** The `.app` must come from `-sdk appletvsimulator`.
- **macOS minutes are expensive.** Run the fast web project first and gate the tvOS job on it.
- **Hosted macOS runners can be scarce.** A job no runner picks up is cancelled without starting, and fails the run. Every macOS job is another chance of that: prefer a few longer jobs to many short ones.
