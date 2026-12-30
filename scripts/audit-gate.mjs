import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const npmBundle = 'node_modules/npm/node_modules/';

/**
 * One allowance per advisory, all on the same bundled package inside the npm CLI.
 */
const bundled = (name, ids, reason) => ids.map((id) => ({ id, name, path: npmBundle, reason }));

/**
 * Advisories that are tolerated only inside the npm CLI bundled with @semantic-release/npm.
 * Bundled dependencies cannot be overridden, and these stay until npm ships patched copies.
 * Every other advisory, at any severity, in any other package or path, fails the check.
 */
export const allowed = [
  ...bundled(
    'glob',
    ['GHSA-3g3m-2fjr-6pw4', 'GHSA-qxr8-q827-836c'],
    'glob 13 bundled in npm 11/12, release tooling only',
  ),
  ...bundled(
    'minimatch',
    ['GHSA-g3hv-75wg-m249', 'GHSA-c859-jr93-m5j4'],
    'minimatch bundled in npm 11/12, release tooling only',
  ),
  ...bundled(
    'tar',
    [
      'GHSA-25mm-r35j-6hgm',
      'GHSA-mhqm-9wj8-w7r4',
      'GHSA-jmj2-9c5q-vw73',
      'GHSA-hqgx-p3r3-2cfg',
      'GHSA-gvrf-jx37-rjv5',
      'GHSA-6wwr-g865-f46r',
      'GHSA-4pf9-5fpx-xmr6',
      'GHSA-3wwj-8j6r-q339',
      'GHSA-98v3-7xjr-fg83',
      'GHSA-wpwg-r92p-fjjh',
      'GHSA-rgjp-p5j7-w36x',
      'GHSA-qv2w-fc3h-pm27',
      'GHSA-p96f-8xj2-g85p',
      'GHSA-mpg7-vg3p-wc3m',
      'GHSA-ffhw-4r4q-5cwv',
      'GHSA-7c32-79xj-j3jp',
      'GHSA-72fp-85cc-g945',
      'GHSA-ph3c-p786-j4rp',
      'GHSA-xm6h-2993-3ch9',
      'GHSA-9hmx-4f52-v64x',
      'GHSA-9239-v992-p74f',
      'GHSA-5qxq-cgm8-6j7r',
      'GHSA-343g-5v7x-x325',
      'GHSA-hjrx-998g-jwmr',
      'GHSA-9pfw-68pj-348w',
      'GHSA-2h56-6pjq-xv8m',
      'GHSA-5vw7-xqq4-x9hg',
      'GHSA-5mp5-f8vr-fwgg',
      'GHSA-qm2x-gh7j-rqqf',
      'GHSA-8282-h5g3-523j',
      'GHSA-844h-fxvq-x544',
      'GHSA-p4w4-63wp-74wq',
      'GHSA-fv35-hr65-fh5c',
      'GHSA-q375-c72j-q2hj',
    ],
    'tar 7 bundled in npm 11/12, no npm release on tar 8 yet, release tooling only',
  ),
  ...bundled(
    'postcss-selector-parser',
    ['GHSA-67xj-gfww-g738'],
    'postcss-selector-parser 7.1.6 bundled in npm 12, release tooling only',
  ),
  ...bundled(
    'promzard',
    ['GHSA-fc4x-77cm-c82f'],
    'promzard 4 bundled in npm 12 for "npm init", no patched version yet, release tooling only',
  ),
];

/**
 * The advisory source the gate trusts. A registry from an .npmrc file or the environment
 * could answer with an incomplete advisory set, so it is pinned on the command line.
 */
export const registry = 'https://registry.npmjs.org/';

/**
 * Command line flags win over every .npmrc file and the environment, so the audit always covers
 * every dependency type (prod, dev, optional and peer) whatever the local configuration omits.
 */
export const auditArgs = (registryUrl = registry) => [
  'audit',
  '--json',
  '--include=prod',
  '--include=dev',
  '--include=optional',
  '--include=peer',
  `--registry=${registryUrl}`,
];

/**
 * Settings inherited from the environment that would narrow the audit or redirect it.
 * The flags above already win over them; they are dropped as well, so the child sees no conflict.
 */
const narrowing =
  /^npm_config_(omit|only|production|include|optional|dev|also|workspaces?|include_workspace_root|registry|userconfig|globalconfig)$/i;

const severities = ['info', 'low', 'moderate', 'high', 'critical'];
const advisoryUrl = 'https://github.com/advisories/';
const root = fileURLToPath(new URL('..', import.meta.url));

const isObject = (value) => typeof value === 'object' && value !== null && !Array.isArray(value);
const isCount = (value) => Number.isSafeInteger(value) && value >= 0;

/**
 * Run npm audit and keep its exit status next to its output.
 * The npm that runs the gate (npm_execpath, set by `npm run`) runs the audit, never an npm
 * installed as a dependency in node_modules/.bin. npm exits with 0 when it finds nothing and
 * 1 when it finds something; the report is on stdout in both cases. Any other outcome (a spawn
 * or buffer error, a signal, another status) is returned as an error: the audit did not complete.
 */
export const runAudit = ({
  cwd = root,
  env = process.env,
  npm = env.npm_execpath,
  registry: registryUrl = registry,
} = {}) => {
  if (!npm) {
    return { error: 'npm_execpath is not set: run the gate with "npm run audit:check"' };
  }

  const result = spawnSync(process.execPath, [npm, ...auditArgs(registryUrl)], {
    cwd,
    encoding: 'utf8',
    env: Object.fromEntries(Object.entries(env).filter(([key]) => !narrowing.test(key))),
    maxBuffer: 64 * 1024 * 1024,
  });

  if (result.error) {
    return { error: `npm audit did not complete: ${result.error.message}` };
  }

  if (result.signal) {
    return { error: `npm audit was terminated by ${result.signal}` };
  }

  if (result.status !== 0 && result.status !== 1) {
    return { error: `npm audit exited with status ${result.status}: ${result.stderr.trim()}` };
  }

  return { status: result.status, stdout: result.stdout };
};

/**
 * Check one npm audit run against the allowlist.
 * Returns the findings that fail the gate (`errors`) and informational lines (`notes`).
 * A report that cannot be fully accounted for always fails: the gate never passes on doubt.
 */
export const evaluate = ({ status, stdout }) => {
  const errors = [];
  const notes = [];
  const result = () => ({ errors, notes });
  const stop = (message) => {
    errors.push(message);

    return result();
  };

  if (status !== 0 && status !== 1) {
    return stop(`npm audit exited with unexpected status ${status}`);
  }

  let report;

  try {
    report = JSON.parse(stdout);
  } catch (error) {
    return stop(`npm audit returned an unreadable report: ${error.message}`);
  }

  if (!isObject(report)) {
    return stop('npm audit returned an unexpected report shape');
  }

  if (Object.hasOwn(report, 'error')) {
    return stop(`npm audit failed: ${report.error?.summary ?? JSON.stringify(report.error)}`);
  }

  // Only the npm 7+ report format is understood; any other shape is not trusted.
  if (report.auditReportVersion !== 2) {
    return stop(`npm audit report version ${report.auditReportVersion} is not supported`);
  }

  // Never pass on a report we cannot read: a missing section means the audit did not run as expected.
  if (!isObject(report.vulnerabilities) || !isObject(report.metadata?.vulnerabilities)) {
    return stop('npm audit report is missing "vulnerabilities" or "metadata.vulnerabilities"');
  }

  const { vulnerabilities } = report;
  const counts = report.metadata.vulnerabilities;
  const entries = Object.entries(vulnerabilities);

  if (!isCount(counts.total) || severities.some((level) => !isCount(counts[level]))) {
    return stop('npm audit report has missing or invalid severity counts');
  }

  const sum = severities.reduce((acc, level) => acc + counts[level], 0);

  if (sum !== counts.total || counts.total !== entries.length) {
    return stop(
      `npm audit report is inconsistent: severities sum to ${sum}, metadata total ${counts.total}, ${entries.length} entries`,
    );
  }

  // npm signals findings with status 1; a failing run that lists nothing is not a clean run.
  if (status === 1 && entries.length === 0) {
    return stop('npm audit exited with status 1 but reported no findings');
  }

  const used = new Set();
  const has = (name) => Object.hasOwn(vulnerabilities, name) && isObject(vulnerabilities[name]);

  /**
   * A transitive entry only points at other entries. npm reports can hold cycles between
   * dependents (semantic-release and @semantic-release/github), so a reference is valid when
   * at least one chain from it reaches a direct advisory object. A dangling reference, or a
   * cycle that never reaches an advisory, fails.
   */
  const reachesAdvisory = (name, seen = new Set()) => {
    if (!has(name) || seen.has(name)) {
      return false;
    }

    seen.add(name);

    const via = Array.isArray(vulnerabilities[name].via) ? vulnerabilities[name].via : [];

    return via.some((source) =>
      typeof source === 'string' ? reachesAdvisory(source, seen) : isObject(source),
    );
  };

  for (const [key, entry] of entries) {
    if (!isObject(entry) || entry.name !== key) {
      errors.push(`${key}: report entry does not match its package name`);

      continue;
    }

    const nodes = Array.isArray(entry.nodes) ? entry.nodes : [];
    const via = Array.isArray(entry.via) ? entry.via : [];

    if (nodes.length === 0 || via.length === 0) {
      errors.push(`${key}: advisory without install paths or source`);

      continue;
    }

    for (const source of via) {
      if (typeof source === 'string') {
        // A transitive entry: its chain must end in a direct advisory, which the loop checks itself.
        if (!reachesAdvisory(source)) {
          errors.push(`${key}: points to ${source}, which does not lead to an advisory`);
        }

        continue;
      }

      if (!isObject(source)) {
        errors.push(`${entry.name}: unreadable advisory source`);

        continue;
      }

      // An allowance applies only to its own advisory, on its own package, at its exact install path.
      const rule = allowed.find(
        (item) =>
          source.url === `${advisoryUrl}${item.id}` &&
          source.name === item.name &&
          entry.name === item.name,
      );
      const outside = nodes.filter((node) => !rule || node !== `${rule.path}${rule.name}`);

      if (outside.length > 0) {
        errors.push(
          `${entry.name} ${source.range} ${source.severity} ${source.url} (${outside.join(', ')})`,
        );
      } else {
        used.add(rule.id);
      }
    }
  }

  for (const rule of allowed) {
    notes.push(
      used.has(rule.id)
        ? `allowed: ${rule.id} ${rule.name} in ${rule.path} (${rule.reason})`
        : `stale allowance: ${rule.id} no longer reported, remove it from scripts/audit-gate.mjs`,
    );
  }

  return result();
};

/**
 * Audit the checked-in lockfile of this repository and print the outcome.
 * Returns the process exit code: 0 only when every finding is an allowed npm bundle advisory.
 */
export const main = () => {
  if (!existsSync(new URL('../package-lock.json', import.meta.url))) {
    console.error('package-lock.json is missing: the audit needs the checked-in lockfile');

    return 1;
  }

  const run = runAudit();

  if (run.error) {
    console.error(run.error);

    return 1;
  }

  const { errors, notes } = evaluate(run);

  notes.forEach((line) => console.warn(line));

  if (errors.length > 0) {
    console.error(`${errors.length} audit finding(s):\n${errors.join('\n')}`);

    return 1;
  }

  console.log('npm audit: no findings outside the allowed npm bundle advisories');

  return 0;
};
