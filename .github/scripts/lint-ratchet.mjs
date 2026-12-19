// The lint baseline may only shrink. ESLint's bulk suppressions
// (eslint-suppressions.json) hide existing errors, and `--max-warnings` hides
// existing warnings; without this check, regenerating either one is a one-command
// way to turn CI green. This compares three things with the base branch's:
//   1. eslint-suppressions.json, per file and per rule: a count may not rise,
//      an entry may not be new, and an entry for a missing file or with a
//      count that is not a whole number above zero is invalid,
//   2. the `--max-warnings` ceiling on the root `lint` script, which must be
//      exactly `eslint . --max-warnings <N>`,
//   3. the files under apps/api/src that import the database client, derived
//      from the source itself, not from the lint config's allowlist.
// Any rise fails. A base with no `lint` script is the branch that introduces
// lint: there is nothing to ratchet against, so the comparison is skipped, but
// the form of the lint script is still checked.
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';

const baseRef = process.env.BASE_REF || 'master';
const baseSpec = `origin/${baseRef}`;

const SUPPRESSIONS = 'eslint-suppressions.json';
const PACKAGE_JSON = 'package.json';

const showAtBase = (path) => {
  try {
    return execFileSync('git', ['show', `${baseSpec}:${path}`], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore']
    });
  } catch {
    return undefined;
  }
};

const ruleTotals = (text) => {
  const totals = {};
  if (text === undefined) return totals;
  for (const rules of Object.values(JSON.parse(text))) {
    for (const [rule, entry] of Object.entries(rules)) {
      totals[rule] = (totals[rule] ?? 0) + (Number.isInteger(entry?.count) ? entry.count : 0);
    }
  }
  return totals;
};

// The lint script has to be exactly this. Anything else on that line can
// loosen the gate in a way this script cannot count: no flag at all means no
// ceiling, a repeated flag or extra space hides the real number, a narrower
// path or `--suppressions-location` moves what is checked, and `|| true`
// discards the result. A change to the command therefore has to change this
// pattern too, where a reviewer sees it.
const LINT_SCRIPT = /^eslint \. --max-warnings (\d+)$/;

const lintScript = (packageJsonText) => JSON.parse(packageJsonText).scripts?.lint;

// `eslint . --max-warnings 12` -> 12; any other script -> undefined.
const warningCeiling = (script) => {
  const match = LINT_SCRIPT.exec(script ?? '');
  return match ? Number(match[1]) : undefined;
};

const failures = [];

const fail = () => {
  console.error('lint-ratchet failed:\n');
  for (const failure of failures) console.error(`- ${failure}`);
  console.error('\nAfter fixing code, shrink the baseline with: pnpm exec eslint . --prune-suppressions');
  process.exit(1);
};

// Checked before anything else, so it holds on the branch that introduces
// lint too, where there is no base to compare with.
const headLintScript = lintScript(readFileSync(PACKAGE_JSON, 'utf8'));
const headCeiling = warningCeiling(headLintScript);
if (headCeiling === undefined) {
  failures.push(
    `${PACKAGE_JSON}: the lint script is ${JSON.stringify(headLintScript ?? null)}, but it must be exactly "eslint . --max-warnings <N>". ` +
      'Anything else can raise or remove the warning ceiling, or change what is linted, without this check seeing it. ' +
      'If the command has to change, change the pattern in .github/scripts/lint-ratchet.mjs in the same pull request.'
  );
}

const basePackageJson = showAtBase(PACKAGE_JSON);
if (basePackageJson === undefined) {
  console.error(`lint-ratchet: cannot read ${PACKAGE_JSON} at ${baseSpec}. Fetch it first: git fetch origin ${baseRef}`);
  process.exit(1);
}

const baseLintScript = lintScript(basePackageJson);
if (baseLintScript === undefined) {
  if (failures.length > 0) fail();
  console.log(`lint-ratchet: ${baseSpec} has no "lint" script, so this branch introduces lint; nothing to compare against.`);
  process.exit(0);
}

const headSuppressions = JSON.parse(readFileSync(SUPPRESSIONS, 'utf8'));
const baseSuppressionsText = showAtBase(SUPPRESSIONS);
const baseSuppressions = baseSuppressionsText === undefined ? {} : JSON.parse(baseSuppressionsText);
const headTotals = ruleTotals(JSON.stringify(headSuppressions));

// A file the branch renamed keeps the allowance it had under its old name.
const renamedFrom = {};
for (const line of execFileSync('git', ['diff', '--name-status', '-M', baseSpec], { encoding: 'utf8' }).split('\n')) {
  const [status, from, to] = line.split('\t');
  if (status?.startsWith('R')) renamedFrom[to] = from;
}

// Compared per file and per rule, so a violation fixed in one file cannot pay
// for a new one in another, and a negative count on a made-up path cannot
// cancel a real one.
for (const [file, rules] of Object.entries(headSuppressions)) {
  if (!existsSync(file)) {
    failures.push(`${SUPPRESSIONS}: ${file} does not exist. Remove its entry (pnpm exec eslint . --prune-suppressions).`);
    continue;
  }
  const baseRules = baseSuppressions[file] ?? baseSuppressions[renamedFrom[file]] ?? {};
  for (const [rule, entry] of Object.entries(rules)) {
    const count = entry?.count;
    if (!Number.isInteger(count) || count < 1) {
      failures.push(`${SUPPRESSIONS}: ${file} has count ${JSON.stringify(count)} for ${rule}; a count is a whole number of at least 1.`);
      continue;
    }
    const before = baseRules[rule]?.count ?? 0;
    if (count > before) {
      failures.push(
        `${SUPPRESSIONS}: ${file} has ${count} suppressed ${rule} errors, up from ${before} at ${baseSpec}. ` +
          'The baseline may only shrink, file by file: fix the new error instead of suppressing it.'
      );
    }
  }
}

// A base script this pattern cannot read allows nothing, so it cannot be used
// to justify a higher number here.
const baseCeiling = warningCeiling(baseLintScript) ?? 0;
if (headCeiling !== undefined && headCeiling > baseCeiling) {
  failures.push(
    `${PACKAGE_JSON}: the lint script allows ${headCeiling} warnings (--max-warnings), up from ${baseCeiling} at ${baseSpec}. ` +
      'The warning ceiling may only fall: fix the new warning instead of raising the number.'
  );
}

// The files that import the database client, derived from the source and not
// from the allowlist's text: every non-test file under apps/api/src that names
// the client module in an import, a re-export or a dynamic import. Written with
// POSIX classes because `\s` does not work in `git grep -E` on every platform.
const CLIENT_IMPORT = String.raw`(from|import)[[:space:]]*\(?[[:space:]]*['"](\.{1,2}/)+(db/)?client(\.[a-z]+)?['"]`;
const importers = (flags, args) => {
  let out;
  try {
    out = execFileSync('git', ['grep', ...flags, '-lE', CLIENT_IMPORT, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] });
  } catch {
    return []; // git grep exits 1 when nothing matches
  }
  return out
    .split('\n')
    .filter(Boolean)
    .map((path) => path.replace(/^[^:]*:(?=apps\/)/, ''))
    .filter((path) => !/\.(test|spec)\.ts$/.test(path) && !/^apps\/api\/src\/(test|testing)\//.test(path));
};
const baseImporters = new Set(importers([], [baseSpec, '--', 'apps/api/src']));
const headImporters = importers(['--untracked'], ['--', 'apps/api/src']);
for (const file of headImporters) {
  if (!baseImporters.has(file) && !baseImporters.has(renamedFrom[file])) {
    failures.push(`${file} imports the database client and did not at ${baseSpec}. Reach the database through the module that owns the query.`);
  }
}

if (failures.length > 0) fail();

console.log(
  `lint-ratchet: ok against ${baseSpec} (suppressed errors ${Object.values(headTotals).reduce((a, b) => a + b, 0)}, warning ceiling ${headCeiling}, db client importers ${headImporters.length}).`
);
