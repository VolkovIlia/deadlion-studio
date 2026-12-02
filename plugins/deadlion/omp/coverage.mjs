import { basename, dirname, isAbsolute, posix, relative, resolve } from "node:path";

export const documentation = path => /\.(md|rst|png|jpg|svg|ico)$/i.test(path) ||
  /^(?:docs\/.*\.txt|(?:README|CHANGELOG|LICENSE|NOTICE)(?:\.txt)?)$/i.test(path);

export const contains = (scope, path) => scope === "." || scope === path || path.startsWith(scope + "/");

// Stable invariant obligations. Detection maps a risk class to one or more of these;
// an approved plan check maps each obligation to the exact executed test identity.
export const OBLIGATIONS = ["terminal_state_absorption", "queue_occupancy", "loss_resync",
  "persistence_revision_continuity", "retry_phase_index_consistency"];
export const scopeList = paths => Array.isArray(paths) && paths.length > 0 && paths.every(p =>
  typeof p === "string" && p.length > 0 && !p.includes("\\") && !p.includes("\0") &&
  !p.startsWith("/") && !p.endsWith("/") &&
  p !== ".." && !p.startsWith("../") && posix.normalize(p) === p);

export const componentManifest = /^(Cargo\.toml|package\.json|go\.mod|pyproject\.toml|pom\.xml|build\.gradle(?:\.kts)?|Makefile)$/;
const buildBoundary = /^(?:settings\.gradle(?:\.kts)?|CMakeLists\.txt|meson\.build|Cargo\.lock|go\.sum|package-lock\.json|pnpm-lock\.yaml|uv\.lock|gradle\.properties)$/;
const publicBoundary = /(?:^|\/)(?:contracts|migrations|schemas|include|interfaces)\/|\.(proto|graphqls?|h|hpp)$/i;

export function changedArea(paths, records) {
  return paths.map(areaClassifier(Object.keys(records)));
}

export function areaClassifier(paths) {
  const roots = new Set(paths.filter(p => componentManifest.test(basename(p))).map(dirname));
  const allRoots = [...roots].sort();
  return path => changeScope(path, roots, allRoots);
}

function changeScope(path, roots, allRoots) {
  let component = dirname(path);
  while (component !== "." && !roots.has(component)) component = dirname(component);
  const name = basename(path);
  const shared = publicBoundary.test(path) || componentManifest.test(name) || buildBoundary.test(name);
  return { path, component, interface: shared ? path : undefined,
    affectedComponents: shared && allRoots.length ? allRoots : [component] };
}

export function contractCoverage(spec, cwd, root, workload) {
  const files = spec?.candidate_files;
  if (!scopeList(files)) return { type: "performance", workloads: [workload].filter(Boolean) };
  const paths = files.map(p => relative(root, resolve(cwd, p)));
  if (!scopeList(paths) || paths.includes(".") || isAbsolute(relative(root, cwd)))
    return { type: "performance", workloads: [workload].filter(Boolean) };
  return { type: "performance", paths, exact: true, workloads: [workload].filter(Boolean) };
}

function cargoLibraryOnly(claim) {
  const argv = claim.argv;
  if (!Array.isArray(argv) || basename(argv[0] ?? "") !== "cargo") return false;
  const args = argv.slice(1, argv.indexOf("--") < 0 ? undefined : argv.indexOf("--"));
  return args.includes("test") && args.includes("--lib");
}

export function verificationMetadata(path) {
  return /(?:^|\/)MANIFEST\.sha256$/i.test(path) || /(?:^|\/)\.deadlion(?:\/|$)/i.test(path) ||
    /(?:^|\/)(?:[^/]*[-_.])?(?:receipt|policy|acceptance|verification)(?:[-_.][^/]*)?\.(?:json|jsonl|ya?ml)$/i.test(path) ||
    /(?:^|\/)deadlion-(?:pass|complete|blocker|refactor)(?:[-_.][^/]*)?\.(?:json|jsonl)$/i.test(path);
}

function validArtifactDeclaration(claim) {
  return claim.exact === true && scopeList(claim.paths) &&
    typeof claim.requirement === "string" && claim.requirement.trim() &&
    Array.isArray(claim.argv) && claim.argv.length > 0 && claim.argv.every(arg => typeof arg === "string" && arg.length > 0) &&
    !metadataPresenceCheck(claim);
}

function metadataPresenceCheck(claim) {
  if (!claim.paths.some(verificationMetadata)) return false;
  const command = basename(claim.argv[0] ?? "");
  const args = claim.argv.slice(1);
  if (["test", "["].includes(command) && args.some(arg => /^-[efds]$/.test(arg))) return true;
  if (["ls", "stat", "file"].includes(command)) return true;
  return ["sh", "bash"].includes(command) &&
    /(?:^|[;&]\s*)test\s+-[efds]\b/.test(args.join(" "));
}

function evidenceLevel(claim) {
  const imported = {
    "imported approved artifact check": "IMPORTED EXECUTABLE ARTIFACT CHECK",
    "imported composed split suite": "IMPORTED COMPOSED EXECUTED TEST SUITES",
    "imported operator attestation": "IMPORTED OPERATOR-ATTESTED SCOPE",
  }[claim.scopeBasis];
  if (imported) return imported;
  if (claim.type === "artifact") return "EXECUTABLE ARTIFACT CHECK";
  if (claim.type === "oracle") return "APPROVED WORKLOAD ORACLE";
  if (claim.scopeBasis === "composed approved split suite") return "COMPOSED EXECUTED TEST SUITES";
  if (claim.type === "functional" && claim.invariants?.length) return "SCOPED EXECUTABLE CHECK";
  return "EXECUTED CHECK; PATH SCOPE OPERATOR-ATTESTED";
}

export const requiresCoverage = row => !documentation(row.path) && !/^\.performance\//.test(row.path);
export const coversPath = (claim, path) => claim.paths?.some(scope => claim.exact ? scope === path : contains(scope, path));

// Preflight considers declarations, never execution. Receipts additionally require successful evidence.
export function applicableScope(row, claims, executed = false) {
  const considered = claims.filter(claim => row.interface
    ? row.affectedComponents.some(component => !claim.exact && coversPath(claim, component))
    : coversPath(claim, row.path));
  const supporting = considered.filter(claim =>
    (!cargoLibraryOnly(claim) || row.path.endsWith(".rs") || /^(?:Cargo\.toml|Cargo\.lock)$/.test(basename(row.path))) &&
    (!verificationMetadata(row.path) || claim.type === "artifact") &&
    (claim.type !== "artifact" || validArtifactDeclaration(claim) && (!executed || claim.execution?.exitCode === 0 &&
      (claim.evidenceCheck.data?.code === 0 || claim.evidenceCheck.borrowed?.receiptHash))));
  const covered = row.interface
    ? row.affectedComponents.every(component => supporting.some(claim => coversPath(claim, component)))
    : supporting.length > 0;
  return { considered, supporting, covered };
}

export function coverageFor(area, checks) {
  const claims = checks.flatMap(check => {
    const claim = check.coverage;
    if (check.status !== "PASS" || !claim || !["functional", "oracle", "artifact"].includes(claim.type)) return [];
    return [{ ...claim, evidenceCheck: check }];
  });
  // Approved contract evidence is policy, not mission code: it is frozen and
  // bound by its own approval hash, so it never needs functional coverage.
  return area.filter(requiresCoverage).map(row => {
    const { considered, supporting, covered } = applicableScope(row, claims, true);
    const excluded = !covered && considered.length > supporting.length;
    const reason = !covered && verificationMetadata(row.path)
      ? "Verification metadata requires a separately approved executable artifact check."
      : excluded ? "A declared Rust library test scope does not demonstrate this non-Rust artifact." : undefined;
    return { ...row, requirement: "functional", status: covered ? "VERIFIED" : "NOT VERIFIED",
      evidenceLevel: covered ? [...new Set(supporting.map(evidenceLevel))].join("; ") : "UNVERIFIED",
      evidence: considered.map(claim => ({
        check: claim.evidenceCheck.name,
        type: claim.type,
        declaredScope: claim.paths ?? [],
        argv: claim.argv ?? [],
        exitCode: claim.evidenceCheck.data?.code ?? claim.execution?.exitCode,
        applicability: supporting.includes(claim) ? "APPLICABLE" : "INSUFFICIENT EVIDENCE TYPE",
        ...(claim.requirement && { requirement: claim.requirement }),
        ...(claim.evidenceCheck.borrowed && { borrowed: claim.evidenceCheck.borrowed }),
      })),
      ...(reason && { reason }) };
  });
}
