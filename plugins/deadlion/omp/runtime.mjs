import { dirname } from "node:path";
import { fileURLToPath } from "node:url";

export const pluginDir = dirname(fileURLToPath(import.meta.url));

// A plugin update replaces the installed directory under a running process.
// A missing verifier script is an on-disk change, not a project defect.
export function missingVerifier(result) {
  const text = String(result?.stderr ?? "");
  return Boolean(result?.code) && text.includes(pluginDir) &&
    /ENOENT|No such file|can't open file/.test(text);
}

export function verifierMoved() {
  const error = new Error("Deadlion verifier files were replaced on disk. Continue engineering work and restart OMP in the same session for fresh verification.");
  error.restartRequired = true;
  return error;
}
