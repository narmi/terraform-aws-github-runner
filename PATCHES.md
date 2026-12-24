# Narmi fork patches

This is a fork of
[`github-aws-runners/terraform-aws-github-runner`](https://github.com/github-aws-runners/terraform-aws-github-runner).

The `narmi` branch = an upstream release tag + the minimal set of local patches
below. We tag our own releases as `<upstream-tag>-narmi.N`
(e.g. `v6.7.3-narmi.1`).

## Workflow

- `origin`   -> `narmi/terraform-aws-github-runner` (this fork)
- `upstream` -> `github-aws-runners/terraform-aws-github-runner`

To adopt a new upstream release, rebase the patches onto the new tag:

```bash
git fetch upstream --tags
git rebase --onto <new-tag> <old-base-tag> narmi
# resolve conflicts per-patch
git tag <new-tag>-narmi.1
```

Deployment repos must pin an immutable `?ref=<tag>-narmi.N`, never a branch.

## Carried patches

### 1. Add `sts:TagSession` to the runner instance trust policy

- **File:** `modules/runners/policies/instance-role-trust-policy.json`
- **Change:** `"Action": "sts:AssumeRole"` -> `["sts:AssumeRole", "sts:TagSession"]`
- **Why:** Runner workloads assume downstream roles (e.g.
  `GitHubActionsBankingDeployer`) using session tags; the runner instance role's
  trust policy must allow `sts:TagSession` in addition to `sts:AssumeRole`.
- **Externalizable?** No. Upstream exposes no variable to inject additional
  trust-policy statements, so this must be a source patch.
- **Removal criteria:** Remove if upstream adds a variable to append trust-policy
  statements (e.g. `runner_role_additional_trust_policy_statements`), then set it
  from the deployment repo instead.
- **Upstream PR:** none filed yet.

### 2. Fewer GitHub API calls in scale-up and scale-down

- **Files:** `scale-up.ts` and `scale-down.ts` in
  `lambdas/functions/control-plane/src/scale-runners/` (+ tests)
- **Change:**
  - Scale-up reuses an organization or repository registration token across
    invocations of a warm Lambda until 15 minutes before it expires. Upstream
    requests one for every group of runners it launches. Ephemeral runners with
    JIT config do not use these tokens and are unaffected.
  - Scale-down skips runners that the runner list, read at the start of the
    same run, already shows as busy. Upstream asks GitHub about each one again.
    Idle runners are still re-checked just before they are deleted. A skipped
    busy runner still counts towards `idle_config`, as before.
- **Why:** all pools share one GitHub App and its hourly request limit. When
  the limit runs out, queued jobs wait for the next reset.
- **Trade-off:** a runner that goes idle during a scale-down run is looked at
  in the next run instead.
- **Deploy note:** this is a Lambda patch, so deployments cannot use the
  upstream release zips; `runners.zip` must be built from this tag.
- **Externalizable?** No. It changes Lambda code.
- **Removal criteria:** remove each half if upstream does the same.
- **Upstream PR:** none filed yet.

### 3. Scale-down drains a runner before deleting it

- **Files:** `lambdas/functions/control-plane/src/scale-runners/scale-down.ts` (+ tests)
- **Change:** a runner picked for removal has its custom labels removed first,
  so GitHub stops routing jobs to it. After `SCALE_DOWN_DRAIN_SECONDS`
  (default 7s, once per batch of 25 runners) its busy state is read. If
  it is still idle, the instance is terminated and then its GitHub
  registration is deleted; if it picked up a job, or the removal is aborted
  before termination, its labels are restored. Terminating first stops the
  instance without waiting behind the throttled delete calls; if a delete
  then fails, GitHub keeps an offline runner without labels, which no job can
  match and GitHub removes after 14 days. Runners the runner list already
  shows as busy are skipped without another read and looked at again on the
  next run. A runner GitHub lists with no
  labels (drained, restore failed) is never kept as `idle_config` capacity, so
  the next run removes it. A runner already gone from GitHub (404 on delete)
  counts as de-registered. `scaleDown` takes the Lambda's remaining time, and
  each batch holds only the runners whose throttled writes (two per GitHub
  registration, at least 1s apart under `@octokit/plugin-throttling`), plus
  the drain wait and 15s of headroom, fit in it. A short timeout such as
  upstream's 60s default defers runners to the next run instead of stranding
  them. If any label removal for an instance fails, its labels are restored
  and it is skipped.
- **Wait:** 7s comes from 5,128 banking jobs on 2026-12-14..18: a runner
  started its job at most 6s after GitHub assigned it, 4s or less for 99.9%.
- **Safety trade-off:** upstream deleted the registration first, and GitHub
  refuses to delete a runner that is running a job, so a runner that picked one
  up after the busy check survived. With termination first, the busy read just
  before termination is the guard, and it is best effort. A job can still be
  lost if it was assigned before the labels came off and the runner took more
  than 7s to pick it up, or if GitHub wrongly reports a runner that is running
  a job as idle. The second case was
  [reported upstream](https://github.com/github-aws-runners/terraform-aws-github-runner/issues/5085#issuecomment-5439185376):
  4.5 minutes into a job, GitHub returned `busy: false` and then accepted the
  delete. Upstream's order does not protect against it either.
- **Cost:** each removed runner costs one more write (label removal). The busy
  read moves from before the drain to after it, so there is still one per
  runner. Writes are serialized at 1/s, so clearing 140 idle runners takes
  about 6 minutes instead of about 2.5; with our 540s timeout and a 5-minute
  schedule, a burst spans two runs. Modelled on the 2026-12-18 peak hour, a
  reaped runner lives about 36s longer than upstream (53s with a 10s wait and
  the delete before termination), roughly $6–10 a weekday across Narmi's pools.
- **Serialized:** `modules/runners/scale-down.tf` sets
  `reserved_concurrent_executions = 1` on the scale-down Lambda. Overlapping
  runs could drain the same runner, and one could restore its labels while
  the other deletes it. A scheduled run that arrives during another is
  throttled and retried by Lambda's async queue; deployments with a timeout
  longer than the schedule should cap `maximum_event_age_in_seconds` so stale
  runs are dropped.
- **Limit:** read-only labels (`self-hosted`, OS, architecture) can't be
  removed, so the race stays open for jobs that ask only for those. It is
  closed only for runners registered with `runner_disable_default_labels = true`,
  which every Narmi pool sets. Scale-down logs a warning for runners that keep
  read-only labels.
- **Why:** upstream reads `busy`, then deletes at once. GitHub can hand a
  queued job to an idle runner in between; the runner has not acquired it, so
  it still reads idle, the delete wins, and GitHub fails the job with "The job
  was not acquired by Runner of type self-hosted even after multiple
  attempts". Seen on 2026-12-18 when scale-down reaped ~140 idle Spot runners
  in two minutes after a burst (INF-1746). Across 2026-12-14..18 at least 96
  banking Linux jobs failed this way, in 85 workflow runs.
- **Deploy note:** this is a Lambda patch, so deployments cannot use the
  upstream release zips. `runners.zip` is built from this tag and mirrored with
  the other four upstream zips (see the deployment repo's
  `upload-lambdas-to-s3.sh`).
- **Externalizable?** No. It changes Lambda code.
- **Removal criteria:** remove if upstream drains runners (or otherwise closes
  the assign-before-delete window) before de-registering them. Upstream's
  `scale_down_idle_confirmation_seconds` (v8, #5397) does not: it confirms
  idleness across two readings but still deletes straight after the last one.
- **Upstream PR:** none filed yet.

## Explicitly NOT carried (dropped during migration)

These existed in the previous hard-fork and were intentionally dropped; the
functionality is either handled upstream, externalized in the deployment repo,
or removed as dead/buggy code.

- **ECR / S3-cache / assume-role+Bedrock permissions** — externalized in the
  deployment repo as customer-managed IAM policies attached via
  `runner_iam_role_managed_policy_arns`.
- **InstanceId self-tagging + SSM-condition removal** — dropped. Upstream already
  scopes each runner to its own SSM token parameter (the scale-up lambda tags the
  parameter with `InstanceId` and the policy condition matches it). The previous
  edit removed that condition and weakened isolation; clean upstream restores it.
- **`lambda-publish-sqs-policy.json` quoting** — dropped. It was a latent bug
  (invalid JSON when `job_retry` is enabled); upstream is correct.
- **`modules/ecr`** — dropped. Dead code; never referenced or applied.
- **GuardDuty / Inspector exclusion tags** — not a module change; lives in the
  deployment repo via `runner_ec2_tags`.
