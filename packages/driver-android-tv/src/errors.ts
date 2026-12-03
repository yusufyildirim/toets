import { ToetsError, packageDocsLink } from '@toets/core';

/** Error codes thrown by the Android TV driver. Stable: agents and users branch on them. */
export type AndroidTvErrorCode =
  | 'ANDROID_SDK_NOT_FOUND'
  | 'ANDROID_NO_DEVICE'
  | 'ANDROID_DEVICE_NOT_READY'
  | 'ANDROID_NOT_A_TV'
  | 'ANDROID_COMMAND_FAILED'
  | 'ANDROID_COMMAND_TIMEOUT'
  | 'ANDROID_APP_CONFIG'
  | 'ANDROID_APP_NOT_INSTALLED'
  | 'ANDROID_LAUNCH_FAILED'
  /** The local Appium server exited or did not answer `/status` within `startTimeoutMs`. */
  | 'ANDROID_APPIUM_START_FAILED'
  | 'ANDROID_SESSION_FAILED'
  | 'ANDROID_NOT_STARTED'
  | 'ANDROID_ELEMENT_DETACHED'
  | 'ANDROID_KEY_UNSUPPORTED'
  | 'ANDROID_SYSTEM_IMAGE_MISSING'
  | 'ANDROID_AVD_FAILED'
  | 'ANDROID_EMULATOR_FAILED'
  | 'ANDROID_RECORDING_FAILED'
  /** System text entry found no focused field (`fill`, `app.keyboard` on a system field). */
  | 'ANDROID_NO_TEXT_FIELD';

/**
 * Docs pages of this package. Slug `driver-android-tv/<page>` is shipped as
 * `node_modules/@toets/driver-android-tv/docs/<page>.md`.
 */
export const DOCS = {
  setup: packageDocsLink('driver-android-tv', 'setup'),
  devices: packageDocsLink('driver-android-tv', 'devices'),
  keys: packageDocsLink('driver-android-tv', 'keys'),
  capabilities: packageDocsLink('driver-android-tv', 'capabilities'),
  traps: packageDocsLink('driver-android-tv', 'traps'),
} as const;

export function androidError(
  code: AndroidTvErrorCode,
  message: string,
  opts: { hint?: string; docs?: string; cause?: unknown } = {},
): ToetsError {
  return new ToetsError(code, message, opts);
}
