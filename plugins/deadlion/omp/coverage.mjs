import { basename, dirname, isAbsolute, posix, relative, resolve } from "node:path";

export const documentation = path => /\.(md|rst|png|jpg|svg|ico)$/i.test(path) ||
  /^(?:docs\/.*\.txt|(?:README|CHANGELOG|LICENSE|NOTICE)(?:\.txt)?)$/i.test(path);

export const contains = (scope, path) => scope === "." || scope === path || path.startsWith(scope + "/");
export const scopeList = paths => Array.isArray(paths) && paths.length > 0 && paths.every(p =>
  typeof p === "string" && p.length > 0 && !p.includes("\\") && !p.includes("\0") &&
  !p.startsWith("/") && !p.endsWith("/") &&
  p !== ".." && !p.startsWith("../") && posix.normalize(p) === p);

export const componentManifest = /^(Cargo\.toml|package\.json|go\.mod|pyproject\.toml|pom\.xml|build\.gradle(?:\.kts)?|Makefile)$/;
const buildBoundary = /^(?:settings\.gradle(?:\.kts)?|CMakeLists\.txt|meson\.build|Cargo\.lock|go\.sum|package-lock\.json|pnpm-lock\.yaml|uv\.lock|gradle\.properties)$/;
const publicBoundary = /(?:^|\/)(?:contracts|migrations|schemas|include|interfaces)\/|\.(proto|graphqls?|h|hpp)$/i;

export function changedArea(paths, records) {
  const roots = new Set(Object.keys(records).filter(p => componentManifest.test(basename(p))).map(dirname));
  const allRoots = [...roots].sort();
  return paths.map(path => changeScope(path, roots, allRoots));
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
  return /(?:^|\/)\.deadlion(?:\/|$)/i.test(path) ||
    /(?:^|\/)(?:[^/]*[-_.])?(?:receipt|policy|acceptance|verification)(?:[-_.][^/]*)?\.(?:json|jsonl|ya?ml)$/i.test(path) ||
    /(?:^|\/)deadlion-(?:pass|complete|blocker|refactor)(?:[-_.][^/]*)?\.(?:json|jsonl)$/i.test(path);
}

export function coverageFor(area, checks) {
  const claims = checks.flatMap(check => {
    const claim = check.coverage;
    if (check.status !== "PASS" || !claim || !["functional", "oracle", "artifact"].includes(claim.type)) return [];
    return [claim];
  });
  return area.filter(row => !documentation(row.path)).map(row => {
    const applicable = claims.filter(claim =>
      (!cargoLibraryOnly(claim) || row.path.endsWith(".rs") ||
        /^(?:Cargo\.toml|Cargo\.lock)$/.test(basename(row.path))) &&
      (!verificationMetadata(row.path) || claim.type === "artifact"));
    const covered = row.interface
      ? row.affectedComponents.every(component => applicable.some(({ paths, exact }) =>
        !exact && paths?.some(scope => contains(scope, component))))
      : applicable.some(({ paths, exact }) =>
        paths?.some(scope => exact ? scope === row.path : contains(scope, row.path)));
    const excluded = !covered && claims.some(claim => !applicable.includes(claim) &&
      claim.paths?.some(scope => claim.exact ? scope === row.path : contains(scope, row.path)));
    const reason = !covered && verificationMetadata(row.path)
      ? "Verification metadata requires a separately approved executable artifact check."
      : excluded ? "A declared Rust library test scope does not demonstrate this non-Rust artifact." : undefined;
    return { ...row, requirement: "functional", status: covered ? "VERIFIED" : "NOT VERIFIED",
      ...(reason && { reason }) };
  });
}
