import { chmod } from 'node:fs/promises';

// POSIX owner-only modes (0600/0700) have no real meaning on Windows, where access comes from the
// folder's ACLs. There, chmod under %APPDATA% can fail with EPERM (OneDrive, antivirus, read-only
// attributes) and used to fail the whole command (#339). On win32 these codes are ignored; on
// macOS and Linux chmod failures still throw, so owner-only permissions are never silently skipped.
export const WIN32_IGNORED_CHMOD_CODES = Object.freeze(new Set(['EPERM', 'EACCES', 'ENOTSUP', 'EINVAL', 'ENOSYS']));

/** chmod that is best effort on win32 only. Returns true when the mode was applied. */
export async function restrictMode(path, mode, { platform = process.platform, chmodImpl = chmod } = {}) {
  try {
    await chmodImpl(path, mode);
    return true;
  } catch (error) {
    if (platform === 'win32' && WIN32_IGNORED_CHMOD_CODES.has(error?.code)) return false;
    throw error;
  }
}
