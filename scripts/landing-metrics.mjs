#!/usr/bin/env node
// landing-metrics.mjs — what landing a pull request on `main` costs, for a period.
//
//   node scripts/landing-metrics.mjs --since 2026-12-04 [--until 2026-12-11] [--repo byte5ai/idaria] [--json]
//
// For every pull request merged into main in [since, until) (UTC dates, until exclusive, default
// now) it reports:
//   - CI runs: `ci.yml` runs for the pull request (event pull_request), cancelled ones and
//     re-run attempts separately; merge_group runs in the period as a total.
//   - Update rounds: merge commits on the branch (merge from main, GitHub's update-branch) and
//     force pushes (rebase) from the timeline.
//   - Green → merge: from the first successful `ci.yml` run on the pull request to the merge,
//     and from the last one (the run that let it land) to the merge.
//   - Conflicts: every merge commit on the branch is replayed with `git merge-tree`; the files
//     that conflicted, with docs/CHANGELOG.md and docs/adr/README.md counted on their own. A
//     rebase cannot be replayed, so a conflict resolved by rebasing is not seen.
//
// GitHub is read through REST only (`gh api`), never GraphQL: parallel sessions share the
// GraphQL quota (AGENTS.md). Conflict replay needs the pull request heads locally; the script
// fetches `refs/pull/<n>/head` from `origin`. Run it from a clone of the repository.
// Background: ADR-0380 (changelog fragments), ADR-0381 (merge queue, activation deferred until
// this measurement).
import { execFileSync, spawnSync } from 'node:child_process';

const HOT_FILES = ['docs/CHANGELOG.md', 'docs/adr/README.md'];
const WORKFLOW = 'ci.yml';

function parseArgs(argv) {
  const args = { repo: 'byte5ai/idaria', json: false, conflicts: true };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--since') args.since = argv[++i];
    else if (a === '--until') args.until = argv[++i];
    else if (a === '--repo') args.repo = argv[++i];
    else if (a === '--json') args.json = true;
    else if (a === '--no-conflicts') args.conflicts = false;
    else throw new Error(`unknown argument ${a}`);
  }
  if (!args.since) throw new Error('usage: landing-metrics.mjs --since YYYY-MM-DD [--until YYYY-MM-DD] [--repo o/r] [--json] [--no-conflicts]');
  args.sinceIso = new Date(args.since).toISOString();
  args.untilIso = args.until ? new Date(args.until).toISOString() : new Date().toISOString();
  return args;
}

function gh(path) {
  for (let attempt = 1; ; attempt++) {
    try {
      return JSON.parse(execFileSync('gh', ['api', path], { encoding: 'utf8', maxBuffer: 64 << 20 }));
    } catch (err) {
      if (attempt >= 4) throw new Error(`gh api ${path} failed: ${err.stderr || err.message}`);
      spawnSync('sleep', [String(10 * attempt)]);
    }
  }
}

/** Pages through a list endpoint; `stop(item)` true ends the walk (results are newest first). */
function ghPages(path, pick = (x) => x, stop = () => false) {
  const out = [];
  for (let page = 1; page < 100; page++) {
    const sep = path.includes('?') ? '&' : '?';
    const items = pick(gh(`${path}${sep}per_page=100&page=${page}`));
    for (const item of items) {
      if (stop(item)) return out;
      out.push(item);
    }
    if (items.length < 100) return out;
  }
  return out;
}

function mergedPulls({ repo, sinceIso, untilIso }) {
  const closed = ghPages(`repos/${repo}/pulls?state=closed&base=main&sort=updated&direction=desc`,
    (x) => x, (pr) => pr.updated_at < sinceIso);
  return closed
    .filter((pr) => pr.merged_at && pr.merged_at >= sinceIso && pr.merged_at < untilIso)
    .sort((a, b) => a.merged_at.localeCompare(b.merged_at));
}

function ciRuns(repo, event, createdFrom, untilIso) {
  const created = encodeURIComponent(`${createdFrom.slice(0, 10)}..${untilIso.slice(0, 10)}`);
  return ghPages(`repos/${repo}/actions/workflows/${WORKFLOW}/runs?event=${event}&created=${created}`,
    (x) => x.workflow_runs);
}

function runsOfPull(runs, pr) {
  const headRepo = pr.head.repo?.full_name;
  return runs
    .filter((r) => r.head_branch === pr.head.ref && r.head_repository?.full_name === headRepo
      && r.created_at >= pr.created_at && r.created_at <= pr.merged_at)
    .sort((a, b) => a.created_at.localeCompare(b.created_at));
}

function minutes(fromIso, toIso) {
  return fromIso ? Math.round((Date.parse(toIso) - Date.parse(fromIso)) / 60000) : null;
}

/** Files that conflict when the merge commit's parents are merged again; [] when clean. */
function conflictedFiles(parents) {
  const r = spawnSync('git', ['merge-tree', '--write-tree', '--name-only', '--no-messages', ...parents],
    { encoding: 'utf8' });
  if (r.status === 0) return [];
  if (r.status !== 1) return null; // objects missing or not a two-parent merge
  return r.stdout.split('\n').slice(1).filter(Boolean);
}

function fetchHeads(numbers) {
  for (let i = 0; i < numbers.length; i += 40) {
    const refs = numbers.slice(i, i + 40).map((n) => `refs/pull/${n}/head`);
    spawnSync('git', ['fetch', '--quiet', '--no-tags', 'origin', ...refs], { stdio: 'inherit' });
  }
}

function measurePull(repo, pr, runs, withConflicts) {
  const own = runsOfPull(runs, pr);
  const success = own.filter((r) => r.conclusion === 'success');
  const commits = ghPages(`repos/${repo}/pulls/${pr.number}/commits`);
  const merges = commits.filter((c) => c.parents.length > 1);
  const timeline = ghPages(`repos/${repo}/issues/${pr.number}/timeline`);
  const forcePushes = timeline.filter((e) => e.event === 'head_ref_force_pushed').length;
  const conflicts = [];
  let unreplayable = 0;
  if (withConflicts) {
    for (const m of merges) {
      const files = conflictedFiles(m.parents.map((p) => p.sha));
      if (files === null) unreplayable++;
      else if (files.length) conflicts.push({ sha: m.sha.slice(0, 9), files });
    }
  }
  return {
    number: pr.number,
    title: pr.title,
    mergedAt: pr.merged_at,
    runs: own.length,
    cancelled: own.filter((r) => r.conclusion === 'cancelled').length,
    reruns: own.reduce((s, r) => s + Math.max(0, (r.run_attempt ?? 1) - 1), 0),
    runMinutes: own.reduce((s, r) => s + (minutes(r.run_started_at ?? r.created_at, r.updated_at) ?? 0), 0),
    mergeCommits: merges.length,
    forcePushes,
    firstGreenToMerge: minutes(success[0]?.updated_at, pr.merged_at),
    lastGreenToMerge: minutes(success.at(-1)?.updated_at, pr.merged_at),
    conflicts,
    unreplayable,
  };
}

function median(xs) {
  const s = xs.filter((x) => x !== null).sort((a, b) => a - b);
  if (!s.length) return null;
  const m = Math.floor(s.length / 2);
  return s.length % 2 ? s[m] : Math.round((s[m - 1] + s[m]) / 2);
}

function p90(xs) {
  const s = xs.filter((x) => x !== null).sort((a, b) => a - b);
  return s.length ? s[Math.min(s.length - 1, Math.ceil(0.9 * s.length) - 1)] : null;
}

function summarize(rows, mergeGroupRuns) {
  const n = rows.length;
  const sum = (k) => rows.reduce((s, r) => s + r[k], 0);
  const conflictFiles = rows.flatMap((r) => r.conflicts.flatMap((c) => c.files));
  const hot = Object.fromEntries(HOT_FILES.map((f) => [f, rows.filter((r) => r.conflicts.some((c) => c.files.includes(f))).length]));
  return {
    pulls: n,
    ciRuns: sum('runs'),
    ciRunsPerPull: n ? +(sum('runs') / n).toFixed(2) : null,
    pullsWithMoreThanOneRun: rows.filter((r) => r.runs > 1).length,
    cancelledRuns: sum('cancelled'),
    rerunAttempts: sum('reruns'),
    runWallMinutes: sum('runMinutes'),
    mergeGroupRuns,
    updateRounds: sum('mergeCommits') + sum('forcePushes'),
    mergeCommits: sum('mergeCommits'),
    forcePushes: sum('forcePushes'),
    pullsWithUpdateRound: rows.filter((r) => r.mergeCommits + r.forcePushes > 0).length,
    firstGreenToMergeMin: { median: median(rows.map((r) => r.firstGreenToMerge)), p90: p90(rows.map((r) => r.firstGreenToMerge)) },
    lastGreenToMergeMin: { median: median(rows.map((r) => r.lastGreenToMerge)), p90: p90(rows.map((r) => r.lastGreenToMerge)) },
    pullsWithConflict: rows.filter((r) => r.conflicts.length).length,
    pullsWithConflictIn: hot,
    pullsWithOtherConflict: rows.filter((r) => r.conflicts.some((c) => c.files.some((f) => !HOT_FILES.includes(f)))).length,
    conflictedFiles: [...new Set(conflictFiles)].sort(),
    unreplayableMerges: sum('unreplayable'),
  };
}

function printMarkdown(args, rows, s) {
  const fmt = (v) => (v === null ? '–' : String(v));
  console.log(`# Landing metrics ${args.repo}, ${args.sinceIso.slice(0, 16)}Z – ${args.untilIso.slice(0, 16)}Z\n`);
  console.log('| Metric | Value |\n|---|---|');
  const lines = [
    ['Merged pull requests', s.pulls],
    ['CI runs (ci.yml, pull_request)', `${s.ciRuns} (${fmt(s.ciRunsPerPull)} per PR; ${s.cancelledRuns} cancelled; ${s.rerunAttempts} re-run attempts)`],
    ['PRs with more than one run', s.pullsWithMoreThanOneRun],
    ['CI wall minutes', s.runWallMinutes],
    ['merge_group runs', s.mergeGroupRuns],
    ['Update rounds', `${s.updateRounds} (${s.mergeCommits} merge commits, ${s.forcePushes} force pushes) in ${s.pullsWithUpdateRound} PRs`],
    ['First green → merge (min)', `median ${fmt(s.firstGreenToMergeMin.median)}, p90 ${fmt(s.firstGreenToMergeMin.p90)}`],
    ['Last green → merge (min)', `median ${fmt(s.lastGreenToMergeMin.median)}, p90 ${fmt(s.lastGreenToMergeMin.p90)}`],
    ['PRs with a merge conflict', s.pullsWithConflict],
    ...HOT_FILES.map((f) => [`… in ${f}`, s.pullsWithConflictIn[f]]),
    ['… in other files', s.pullsWithOtherConflict],
    ['Conflicted files', s.conflictedFiles.join(', ') || '–'],
    ['Merges not replayable', s.unreplayableMerges],
  ];
  for (const [k, v] of lines) console.log(`| ${k} | ${v} |`);
  console.log('\n| PR | Runs | Merges | Force | First green→merge | Last green→merge | Conflicts |\n|---|---|---|---|---|---|---|');
  for (const r of rows) {
    const c = r.conflicts.map((x) => x.files.join(' ')).join('; ') || '–';
    console.log(`| #${r.number} | ${r.runs} | ${r.mergeCommits} | ${r.forcePushes} | ${fmt(r.firstGreenToMerge)} | ${fmt(r.lastGreenToMerge)} | ${c} |`);
  }
}

function main() {
  const args = parseArgs(process.argv.slice(2));
  const pulls = mergedPulls(args);
  if (!pulls.length) {
    console.log(args.json ? '{"pulls":0}' : 'No pull requests merged into main in this period.');
    return;
  }
  const earliest = pulls.reduce((m, p) => (p.created_at < m ? p.created_at : m), args.sinceIso);
  const runs = ciRuns(args.repo, 'pull_request', earliest, args.untilIso);
  const mergeGroupRuns = ciRuns(args.repo, 'merge_group', args.sinceIso, args.untilIso)
    .filter((r) => r.created_at >= args.sinceIso && r.created_at < args.untilIso).length;
  if (args.conflicts) fetchHeads(pulls.map((p) => p.number));
  const rows = pulls.map((pr) => measurePull(args.repo, pr, runs, args.conflicts));
  const summary = summarize(rows, mergeGroupRuns);
  if (args.json) console.log(JSON.stringify({ since: args.sinceIso, until: args.untilIso, summary, pulls: rows }, null, 2));
  else printMarkdown(args, rows, summary);
}

main();
