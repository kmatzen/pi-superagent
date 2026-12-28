// One rule for every credential path a script accepts from argv (agent-inbox#2151, finding sup-scripts-11):
// a token file readable beyond its owner is refused before it is read — paid-seat-up.mjs checked this,
// measure-mirror-untracked.mjs read any mode it was handed, so the same 0644 habit was refused in one
// script and silently accepted in the other. Code shared by both, so no usage docstring is load-bearing.
import { readFileSync, statSync } from 'node:fs'

/**
 * Read a credential file, refusing one readable beyond its owner; the thrown refusal names the file and
 * its mode and never prints the value, so a caller may print the message.
 *
 * @param {string} path the credential file, expanded/resolved by the caller (the message names this path)
 * @param {string} label whose credential it is, completing the sentence: "it holds <label>"
 * @returns {string} the file's contents, trimmed
 * @throws {Error} when any group or other permission bit is set (`statSync(path).mode & 0o077`)
 */
export const readSecretFile = (path, label) => {
  const mode = statSync(path).mode & 0o777
  if (mode & 0o077) {
    throw new Error(`${path} is readable beyond its owner (mode ${mode.toString(8)}); chmod 600 it — it holds ${label}`)
  }
  return readFileSync(path, 'utf8').trim()
}
