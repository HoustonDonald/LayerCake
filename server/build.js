/**
 * Which LayerCake this is, and whether another one is the same (#236).
 *
 * A launch that finds this user's LayerCake already running opens its window on
 * that server rather than starting a second. Before this, it never asked which
 * build that server was, so a newer exe started while an older one ran opened
 * the older one, and nothing said so: an update on the maintainer's machine
 * failed to take twice that way, found only by hashing the installed file.
 *
 * A build is { version, builtAt, source }. The exe's comes from build.mjs
 * (__LAYERCAKE_BUILD__, with the time it was built, since two builds of one
 * version differ: the two above were both 1.1.0). A run from source has the
 * package version and no build time. The running server writes its build into
 * server.json beside its port and key, and serves it in /api/manifest for the
 * page to show. A server older than this writes none, which reads as unknown.
 *
 * No imports and nothing at load, like powershell.js: desktop/main.js, the
 * server and scripts/launch.js all use it, and the exe bundles it.
 */

const VERSION_RE = /^\d{1,5}\.\d{1,5}\.\d{1,5}$/;
const BUILT_AT_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{1,3})?Z$/;

/**
 * A build read from somewhere this process did not write (server.json), or
 * null when it is missing or not one. Only the three fields, each checked.
 */
export function cleanBuild(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  if (typeof value.version !== 'string' || !VERSION_RE.test(value.version)) return null;
  const builtAt = typeof value.builtAt === 'string' && BUILT_AT_RE.test(value.builtAt) ? value.builtAt : null;
  return { version: value.version, builtAt, source: value.source === true };
}

/**
 * The build of a run from source, from package.json's version. The caller
 * passes a function that reads that file, so this module needs no import.meta
 * and no fs: the exe bundles it as CommonJS, where import.meta is empty.
 */
export function sourceBuild(readPackageJson) {
  try {
    const { version } = JSON.parse(readPackageJson());
    return cleanBuild({ version, builtAt: null, source: true }) || { version: 'unknown', builtAt: null, source: true };
  } catch {
    return { version: 'unknown', builtAt: null, source: true };
  }
}

/** True only when both are known and are the same build. */
export function sameBuild(a, b) {
  if (!a || !b) return false;
  return a.version === b.version && a.builtAt === b.builtAt && Boolean(a.source) === Boolean(b.source);
}

/** One line for a person: "1.1.0, built 2026-11-30 19:27 UTC". */
export function describeBuild(build) {
  if (!build) return 'an earlier LayerCake that does not report its version';
  if (build.source) return `${build.version}, run from source`;
  if (!build.builtAt) return build.version;
  return `${build.version}, built ${build.builtAt.slice(0, 16).replace('T', ' ')} UTC`;
}
