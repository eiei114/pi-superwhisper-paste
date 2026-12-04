/**
 * Helpers for suites that stub `execFile` and start a clipboard session.
 *
 * The clipboard path now runs one capability probe (`powershell.exe -NoProfile
 * -Command "exit 0"`) before the first clipboard read. A suite whose stub
 * answers every spawn with clipboard JSON would answer the probe with clipboard
 * JSON too, so these suites would see one extra, unexpected read. They use
 * `isPowerShellProbeArgs` to answer the probe separately and keep their own
 * response sequence exactly as it was.
 */

/** True when `execFile` args are the PowerShell availability probe. */
export function isPowerShellProbeArgs(args) {
  return (
    Array.isArray(args) &&
    args.length >= 3 &&
    args[0] === "-NoProfile" &&
    args[1] === "-Command" &&
    args[2] === "exit 0"
  );
}
