import { execFile } from "node:child_process";
import { readFile } from "node:fs/promises";
import { relative } from "node:path";
import { pipeline } from "node:stream/promises";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { regular } from "./diagnostics.mjs";
import { execute } from "./process.mjs";

// Python uses match as an ordinary identifier and as a regex/pytest method
// or argument. Only a state-bearing match statement or a state mutation
// establishes this signal. Neither needs an unrelated Rust enum to qualify.
const pythonState = /^\s*match[\t ]+[^\n:]*(?:\b|_)(?:state|phase|stage|status)(?:\b|_)[^\n:]*:\s*$/m;
const pythonStateMutation = /\bself\.(?:state|phase)\s*=(?!=)/;

const pytestModule = /(?:^|\/)tests?\/(?:[^/]+\/)*test_[^/]+\.py$/;
const pythonLossSignal = /\blost\b|\boverflow\b|(?:==|!=)\s*["']max_overflow["']/;

const riskClasses = [
  { name: "state machine", obligations: ["terminal_state_absorption"],
    trigger: /\bmatch\b|\bloop\s*\{|\bwhile\s+let\b|\brecv\s*\(|\bself\.(?:state|phase)\s*=(?!=)/,
    parts: [/\benum\s+\w+/] },
  { name: "queue occupancy", obligations: ["queue_occupancy"],
    trigger: /(?:\.push\(|\.enqueue\(|\btry_send\s*\(|\.pop\(|\.dequeue\(|\btry_recv\s*\(|\bfn\s+(?:pushed|popped|enqueue|dequeue)\b)/,
    parts: [/(?:high_water|occupancy|\.len\(\))/] },
  { name: "loss handling", obligations: ["loss_resync"],
    // Pool capacity in Python options and log fields is not a loss event.
    pythonLabels: /(?:[{,]\s*["']max_overflow["']\s*:|\bmax_overflow\s*=(?!=))/g,
    trigger: /(?:dropped|lost|overflow)/,
    parts: [/(?:try_send|try_recv|enqueue|dequeue|queue|resync|recover|restore)/] },
  { name: "retry consistency", obligations: ["retry_phase_index_consistency"],
    trigger: /\bfn\s+(?:retry|recover|cancel_pending)\b/,
    parts: [/(?:phase|cell_index|origin_us)/] },
  { name: "persistence continuity", obligations: ["persistence_revision_continuity"],
    trigger: /(?:\.save\(|\.load\(|write_all\(|\.write\(|\bfn\s+(?:save|persist|load)\b)/,
    parts: [/(?:undo|restore)/] },
];

// Bounded Rust call summaries: the state definition, queue bound or persistence
// pair may live in another changed file, so a same-file regex under-reports risk.
async function rustSummaries(task, paths, options) {
  const rust = paths.filter(path => path.endsWith(".rs"));
  if (!rust.length) return undefined;
  const helper = fileURLToPath(new URL("../skills/performance/scripts/call_paths.py", import.meta.url));
  try {
    const result = await execute(["python3", helper, "--summaries", ".", ...rust],
      { cwd:task.root, timeout:5000, ...options });
    if (result.code) return undefined;
    return JSON.parse(result.stdout);
  } catch {
    return undefined;
  }
}

const proseInventory = fileURLToPath(new URL("./invariant_comments.py", import.meta.url));
const capture = promisify(execFile);
const inventoryBytes = 8 * 1024 * 1024;

async function pythonProseSpans(candidates, options) {
  const args = ["-I", "-S", proseInventory];
  const { signal, timeout } = options;
  let bytesLeft = inventoryBytes;
  for (const file of candidates) {
    bytesLeft -= Buffer.byteLength(file.text);
    if (bytesLeft < 0) return undefined;
  }
  try {
    const result = capture("/usr/bin/python3", args, {signal, timeout:Math.min(timeout, 5000),
      maxBuffer:inventoryBytes, env:{PATH:"/usr/bin:/bin"}});
    const input = JSON.stringify(candidates.map(file => file.text));
    const [output] = await Promise.all([result, pipeline([input], result.child.stdin)]);
    return JSON.parse(output.stdout);
  } catch {
    signal?.throwIfAborted();
    return undefined; // No inventory is not evidence that a raw match is harmless.
  }
}

function withoutProse(text, spans) {
  const lines = text.split(/\r\n?|\n/);
  for (const [first, begin, last, end] of spans) {
    const prefix = lines[first].slice(0, begin) + " ";
    const suffix = lines[last].slice(end);
    if (first === last) {
      lines[first] = prefix + suffix;
    } else {
      lines[first] = prefix;
      lines.fill("", first + 1, last);
      lines[last] = suffix;
    }
  }
  return lines.join("\n");
}

function triggered(item, path, text) {
  if (!item.trigger.test(text)) return false;
  if (!item.pythonLabels || !path.endsWith(".py") || !text.includes("max_overflow")) return true;
  return item.trigger.test(text.replace(item.pythonLabels, " "));
}

function scanInvariantText(entries, rows) {
  const risk = [];
  const supported = riskClasses.filter(item => item.parts.every(pattern => entries.some(file => pattern.test(file.text))));
  const pushes = new Set(rows.filter(row => row.pushes.length).map(row => row.file));
  for (const {path, text} of entries) {
    const python = path.endsWith(".py");
    const classes = riskClasses.filter(item => {
      if (python && item.name === "state machine")
        return pythonState.test(text) || pythonStateMutation.test(text);
      if (python && item.name === "persistence continuity")
        return triggered(item,path,text) && item.parts.every(pattern=>pattern.test(text));
      if (python && item.name === "loss handling" &&
          !item.parts.every(pattern=>pattern.test(text)) && !pythonLossSignal.test(text))
        return false;
      return supported.includes(item) &&
        (triggered(item, path, text) || item.name === "queue occupancy" && pushes.has(path));
    });
    if (!classes.length) continue;
    const local = classes.every(item => python && item.name === "state machine" ||
      item.parts.every(pattern => pattern.test(text)));
    risk.push({ path, classes: classes.map(item => item.name),
      obligations: [...new Set(classes.flatMap(item => item.obligations))],
      evidence: local ? "heuristic" : "cross-file" });
  }
  return risk;
}

async function excludePythonProse(entries, options, remaining) {
  const candidates = entries.filter(file => file.path.endsWith(".py") && /[#'"]/.test(file.text));
  if (!candidates.length) return false;
  const spans = await pythonProseSpans(candidates, {...options, timeout:remaining()});
  remaining();
  if (!spans?.some(locations => locations.length)) return false;
  for (const [i, locations] of spans.entries()) {
    if (locations.length) candidates[i].text = withoutProse(candidates[i].text, locations);
  }
  return true;
}

// Stateful and loss-sensitive changes need targeted invariant evidence, not just
// positive-path unit tests. Detection stays heuristic; the gate only requests the evidence.
export async function invariantRisk(task, paths, options = {}, { declarationsOnly = false } = {}) {
  const until = Date.now() + (options.timeout ?? Infinity);
  const remaining = () => {
    options.signal?.throwIfAborted();
    const timeout = until - Date.now();
    if (timeout <= 0) throw new Error("analysis budget exhausted");
    return timeout;
  };
  remaining();
  const entries = [];
  // A pytest oracle exercises runtime behavior. Its own fixture words do not
  // establish a runtime state obligation; executable test utilities still count.
  const files = await regular(task.root, paths.filter(p =>
    /\.(rs|py|go|ts|js|kt|java)$/.test(p) && !pytestModule.test(p)));
  for (const absolute of new Set(files)) {
    remaining();
    const path = relative(task.root, absolute);
    const text = await readFile(absolute, {encoding:"utf8", signal:options.signal}).catch(() => "");
    if (text) entries.push({path, text});
  }
  const budget = remaining();
  if (!entries.length) return [];
  const summaries = declarationsOnly ? undefined : await rustSummaries(task, paths,
    options.timeout === undefined ? options : {...options, timeout:budget});
  const rows = summaries?.summaries ?? [];
  const raw = scanInvariantText(entries, rows);
  remaining();
  if (!raw.length) return raw;
  if (!await excludePythonProse(entries, options, remaining)) return raw;
  const risk = scanInvariantText(entries, rows);
  remaining();
  return risk;
}
