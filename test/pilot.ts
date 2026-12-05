import { copyFileSync, existsSync, symlinkSync } from 'node:fs'

/** The pilot: the engine stand-in at a path named `pi`, exec'd as `PILOT -c <loop>` — so a shell. */
export const installPilot = (dest: string): string => {
  // Linux copies /bin/bash so comm/argv[0]/exe all read `pi`; macOS SIGKILLs that copy (exit 137), so
  // it symlinks, which keeps argv[0] = `pi` and runs the signed shell. macOS has no /proc to name-check.
  if (!existsSync(dest)) {
    if (process.platform === 'darwin') symlinkSync('/bin/bash', dest)
    else copyFileSync('/bin/bash', dest)
  }
  return dest
}
