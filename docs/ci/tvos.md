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
        run: xcrun simctl list runtimes | grep -q tvOS || xcodebuild -downloadPlatform tvOS

      - name: Build for the simulator
        run: |
          xcodebuild -workspace ios/Example.xcworkspace -scheme Example-tvOS \
            -sdk appletvsimulator -configuration Debug -derivedDataPath build/xcode
          cp -R build/xcode/Build/Products/Debug-appletvsimulator/Example.app build/

      - run: npm ci
      # Traces (`trace: 'on-first-retry'`, ...) show the device through Playwright's Chromium.
      - run: npx playwright install chromium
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
- **Managed mode** creates and boots Apple TV simulators and shuts each down when its worker is done: on CI (`CI` set) the reuse policy is `never`, so no run inherits a warm simulator. On 3-4 vCPU Apple Silicon runners, 1 worker per job sharded across jobs (`--shard=1/3`) avoids CPU contention.
- **Build once, for the runner's architecture.** Compile only `arm64` on Apple Silicon runners (`ARCHS=arm64 ONLY_ACTIVE_ARCH=YES`) to cut build time, and pass the `.app` bundle (as a tar archive to preserve symlinks and permissions) as an artifact to E2E jobs.
- **Traces need Playwright's Chromium.** A native trace shows the device on a page in Playwright's headless Chromium ([native traces](../reference/test/docs/reporting.md#native-traces-the-mirror-page)). Without it the tests still run, and their traces have steps and attachments only, with a `warning` annotation. Drop the install step if you never record traces.
- **Cache** WebDriverAgent and Appium drivers; see [Caching](./caching.md).

## Traps

- **The first run builds WebDriverAgent**, which takes minutes. Without a cache, every run pays it.
- **Device builds do not run on simulators.** The `.app` must come from `-sdk appletvsimulator`.
- **macOS minutes are expensive.** Run the fast web project first and gate the tvOS job on it.
