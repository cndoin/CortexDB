/**
 * Report the state of the GitHub Actions runs for this repository.
 *
 * WHY THIS IS A SCRIPT AND NOT A CURL. The badge in the README is an image; it goes green or
 * red without saying which step failed. When CI is the gate on a release, "the badge looks
 * fine" is not evidence, and a workflow that has never run looks exactly like one that passes.
 *
 * Reads the token from git's credential helper so no secret is written to disk.
 */
import { spawnSync } from "node:child_process";

const repo = "cndoin/CortexDB";

function credentialToken() {
  const result = spawnSync("git", ["credential", "fill"], {
    input: "protocol=https\nhost=github.com\n\n",
    encoding: "utf8",
  });

  if (result.status !== 0) return null;

  const match = /^password=(.+)$/m.exec(result.stdout);
  return match ? match[1].trim() : null;
}

const token = credentialToken();

const headers = {
  Accept: "application/vnd.github+json",
  "User-Agent": "cortexdb-ci-status",
  ...(token ? { Authorization: `Bearer ${token}` } : {}),
};

const response = await fetch(
  `https://api.github.com/repos/${repo}/actions/runs?per_page=10`,
  { headers }
);

if (!response.ok) {
  console.error(`GitHub API returned ${response.status}: ${await response.text()}`);
  process.exit(1);
}

const data = await response.json();

console.log(`runs for ${repo}: ${data.total_count}`);

if (data.total_count === 0) {
  // This is the distinction that matters: a repository whose workflow has never been executed
  // has no green badge, it has no badge at all. Saying so beats reporting "no failures".
  console.log("\nNO WORKFLOW HAS RUN YET.");
  console.log("The badge URL will render as 'no status' until the workflow file is on the");
  console.log("default branch AND a run has been triggered by a push or workflow_dispatch.");
  process.exit(0);
}

let anyFailure = false;
let anyInProgress = false;

for (const run of data.workflow_runs) {
  const sha = String(run.head_sha).slice(0, 7);
  const state = run.status === "completed" ? run.conclusion : run.status;

  console.log(`\n${run.name ?? "workflow"}  ${sha}  ${run.event}  -> ${state}`);
  console.log(`  ${run.html_url}`);

  if (run.status !== "completed") anyInProgress = true;
  if (run.conclusion !== null && run.conclusion !== "success" && run.conclusion !== "skipped") {
    anyFailure = true;
  }

  if (run.status === "completed" && run.conclusion === "failure") {
    // Name the failing job so the next step is obvious rather than "go read the web UI".
    const jobs = await fetch(`${run.jobs_url}?per_page=20`, { headers }).then((r) => r.json());
    for (const job of jobs.jobs ?? []) {
      if (job.conclusion === "failure") {
        console.log(`  FAILED job: ${job.name}`);
        for (const step of job.steps ?? []) {
          if (step.conclusion === "failure") console.log(`    step: ${step.name}`);
        }
      }
    }
  }
}

console.log("");
if (anyFailure) {
  console.log("RESULT: at least one run failed.");
  process.exit(1);
}
if (anyInProgress) {
  console.log("RESULT: a run is still in progress; re-run this to see the outcome.");
  process.exit(0);
}
console.log("RESULT: every completed run succeeded.");
