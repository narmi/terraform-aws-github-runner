import { Octokit } from '@octokit/rest';
import { Endpoints } from '@octokit/types';
import { RequestError } from '@octokit/request-error';
import { createChildLogger } from '@aws-github-runner/aws-powertools-util';
import moment from 'moment';

import { createGithubAppAuth, createGithubInstallationAuth, createOctokitClient } from '../github/auth';
import { bootTimeExceeded, listEC2Runners, tag, untag, terminateRunner } from './../aws/runners';
import { RunnerInfo, RunnerList } from './../aws/runners.d';
import { GhRunners, githubCache } from './cache';
import { ScalingDownConfig, getEvictionStrategy, getIdleRunnerCount } from './scale-down-config';
import { metricGitHubAppRateLimit } from '../github/rate-limit';
import { getGitHubEnterpriseApiUrl } from './scale-up';

const logger = createChildLogger('scale-down');

type OrgRunnerList = Endpoints['GET /orgs/{org}/actions/runners']['response']['data']['runners'];
type RepoRunnerList = Endpoints['GET /repos/{owner}/{repo}/actions/runners']['response']['data']['runners'];
type RunnerState = OrgRunnerList[number] | RepoRunnerList[number];

async function getOrCreateOctokit(runner: RunnerInfo): Promise<Octokit> {
  const key = runner.owner;
  const cachedOctokit = githubCache.clients.get(key);

  if (cachedOctokit) {
    logger.debug(`[createGitHubClientForRunner] Cache hit for ${key}`);
    return cachedOctokit;
  }

  logger.debug(`[createGitHubClientForRunner] Cache miss for ${key}`);
  const { ghesApiUrl } = getGitHubEnterpriseApiUrl();
  const ghAuthPre = await createGithubAppAuth(undefined, ghesApiUrl);
  const githubClientPre = await createOctokitClient(ghAuthPre.token, ghesApiUrl);

  const installationId =
    runner.type === 'Org'
      ? (
          await githubClientPre.apps.getOrgInstallation({
            org: runner.owner,
          })
        ).data.id
      : (
          await githubClientPre.apps.getRepoInstallation({
            owner: runner.owner.split('/')[0],
            repo: runner.owner.split('/')[1],
          })
        ).data.id;
  const ghAuth = await createGithubInstallationAuth(installationId, ghesApiUrl);
  const octokit = await createOctokitClient(ghAuth.token, ghesApiUrl);
  githubCache.clients.set(key, octokit);

  return octokit;
}

async function getGitHubSelfHostedRunnerState(
  client: Octokit,
  ec2runner: RunnerInfo,
  runnerId: number,
): Promise<RunnerState | null> {
  try {
    const state =
      ec2runner.type === 'Org'
        ? await client.actions.getSelfHostedRunnerForOrg({
            runner_id: runnerId,
            org: ec2runner.owner,
          })
        : await client.actions.getSelfHostedRunnerForRepo({
            runner_id: runnerId,
            owner: ec2runner.owner.split('/')[0],
            repo: ec2runner.owner.split('/')[1],
          });
    metricGitHubAppRateLimit(state.headers);

    return state.data;
  } catch (error) {
    if (error instanceof RequestError && error.status === 404) {
      logger.info(`Runner '${ec2runner.instanceId}' with GitHub Runner ID '${runnerId}' not found on GitHub (404)`);
      return null;
    }
    throw error;
  }
}

async function getGitHubRunnerBusyState(client: Octokit, ec2runner: RunnerInfo, runnerId: number): Promise<boolean> {
  const state = await getGitHubSelfHostedRunnerState(client, ec2runner, runnerId);
  if (state === null) {
    logger.info(
      `Runner '${ec2runner.instanceId}' - GitHub Runner ID '${runnerId}' - Not found on GitHub, treating as not busy`,
    );
    return false;
  }
  logger.info(`Runner '${ec2runner.instanceId}' - GitHub Runner ID '${runnerId}' - Busy: ${state.busy}`);
  return state.busy;
}

async function listGitHubRunners(runner: RunnerInfo): Promise<GhRunners> {
  const key = runner.owner as string;
  const cachedRunners = githubCache.runners.get(key);
  if (cachedRunners) {
    logger.debug(`[listGithubRunners] Cache hit for ${key}`);
    return cachedRunners;
  }

  logger.debug(`[listGithubRunners] Cache miss for ${key}`);
  const client = await getOrCreateOctokit(runner);
  let runners;
  if (runner.type === 'Org') {
    runners = await client.paginate(client.actions.listSelfHostedRunnersForOrg, {
      org: runner.owner,
      per_page: 100,
    });
  } else {
    const [owner, repo] = runner.owner.split('/');
    runners = await client.paginate(client.actions.listSelfHostedRunnersForRepo, {
      owner,
      repo,
      per_page: 100,
    });
  }
  githubCache.runners.set(key, runners);
  logger.debug(`[listGithubRunners] Cache set for ${key}`);
  logger.debug(`[listGithubRunners] Runners: ${JSON.stringify(runners)}`);
  return runners;
}

function runnerMinimumTimeExceeded(runner: RunnerInfo): boolean {
  const minimumRunningTimeInMinutes = process.env.MINIMUM_RUNNING_TIME_IN_MINUTES;
  const launchTimePlusMinimum = moment(runner.launchTime).utc().add(minimumRunningTimeInMinutes, 'minutes');
  const now = moment(new Date()).utc();
  return launchTimePlusMinimum < now;
}

async function deleteGitHubRunner(
  githubInstallationClient: Octokit,
  ec2runner: RunnerInfo,
  ghRunnerId: number,
): Promise<{ ghRunnerId: number; status: number; success: boolean }> {
  try {
    let response;
    if (ec2runner.type === 'Org') {
      response = await githubInstallationClient.actions.deleteSelfHostedRunnerFromOrg({
        runner_id: ghRunnerId,
        org: ec2runner.owner,
      });
    } else {
      const [owner, repo] = ec2runner.owner.split('/');
      response = await githubInstallationClient.actions.deleteSelfHostedRunnerFromRepo({
        runner_id: ghRunnerId,
        owner,
        repo,
      });
    }
    return { ghRunnerId, status: response.status, success: response.status === 204 };
  } catch (error) {
    // [narmi] Already gone from GitHub: it can't take a job, so it is safe to terminate.
    if (error instanceof RequestError && error.status === 404) {
      logger.info(`GitHub runner ${ghRunnerId} for instance '${ec2runner.instanceId}' is already de-registered.`);
      return { ghRunnerId, status: 404, success: true };
    }
    logger.error(
      `Failed to de-register GitHub runner ${ghRunnerId} for instance '${ec2runner.instanceId}'. ` +
        `Error: ${error instanceof Error ? error.message : String(error)}`,
      { error },
    );
    return { ghRunnerId, status: 0, success: false };
  }
}

// [narmi] Drain before delete.
//
// GitHub can hand a queued job to an idle runner in the moment between our
// busy check and the delete. The runner has not acquired the job yet, so it
// still reads as not busy, the delete wins, and GitHub fails the job with "The
// job was not acquired by Runner of type self-hosted even after multiple
// attempts". With hundreds of idle runners reaped after a burst, this loses
// jobs.
//
// So a runner is drained first: its custom labels are removed, so GitHub stops
// routing jobs to it. After a short wait, any job handed to it just before the
// drain has been acquired and shows as busy. Only a runner that is still idle
// is then removed. One that picked up a job gets its labels back and is left
// to finish. Runners are handled in batches so the wait is paid once per
// batch, not once per runner.
//
// The wait is 7 seconds. Across 5,128 banking jobs on 2026-12-14..18, a runner
// started a job at most 6 seconds after GitHub assigned it, 4 seconds or less
// for 99.9% of them.
//
// The busy read after the wait is best effort. GitHub has been seen reporting a
// runner as idle, and accepting its delete, 4.5 minutes into a job (upstream
// issue #5085). Neither the drain nor the wait helps when that happens.
//
// A runner that is still idle is terminated before its GitHub registration is
// deleted. It has no labels, so no job can reach it in between, and the
// instance stops without waiting behind the throttled delete calls. If the
// delete then fails, GitHub is left with an offline runner without labels,
// which it removes on its own after 14 days.
//
// Read-only labels (self-hosted, OS, architecture) cannot be removed, so a
// runner that keeps them can still be handed a job that asks only for those.
// The drain closes the race only for runners registered with
// runner_disable_default_labels = true.
//
// A runner left without labels (its removal was aborted and the labels could
// not be restored, or the invocation ran out of time mid-batch) gets no jobs.
// It is never kept as idle capacity, so the next run removes it.
const DRAIN_BATCH_SIZE = 25;
const DEFAULT_DRAIN_SECONDS = 7;
// @octokit/plugin-throttling spaces write calls at least a second apart, and
// each GitHub registration costs two writes: the label removal and the delete.
// The delete comes after the instance is terminated, but still has to fit.
const WRITE_SPACING_MS = 1_000;
// Headroom per batch for busy reads, termination and API latency.
const DRAIN_BATCH_RESERVE_MS = 15_000;

let getRemainingTimeInMillis: (() => number) | undefined;

interface GhRunnerRef {
  id: number;
  customLabels: string[];
  readOnlyLabels: string[];
}

interface RemovalCandidate {
  ec2Runner: RunnerInfo;
  ghRunners: GhRunnerRef[];
}

function drainWaitSeconds(): number {
  const value = Number(process.env.SCALE_DOWN_DRAIN_SECONDS ?? DEFAULT_DRAIN_SECONDS);
  return Number.isFinite(value) && value >= 0 ? value : DEFAULT_DRAIN_SECONDS;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

type LabelledRunner = { labels?: { name: string; type?: string }[] };

function labelsOf(runner: LabelledRunner, type: 'custom' | 'read-only'): string[] {
  return (runner.labels ?? []).filter((label) => label.type === type).map((label) => label.name);
}

// A runner GitHub lists with no labels at all was drained: no job can reach it.
function isDrained(ghRunners: LabelledRunner[]): boolean {
  return ghRunners.every((runner) => Array.isArray(runner.labels) && runner.labels.length === 0);
}

async function removeGitHubRunnerLabels(client: Octokit, ec2runner: RunnerInfo, ghRunnerId: number): Promise<void> {
  try {
    if (ec2runner.type === 'Org') {
      await client.actions.removeAllCustomLabelsFromSelfHostedRunnerForOrg({
        runner_id: ghRunnerId,
        org: ec2runner.owner,
      });
    } else {
      const [owner, repo] = ec2runner.owner.split('/');
      await client.actions.removeAllCustomLabelsFromSelfHostedRunnerForRepo({ runner_id: ghRunnerId, owner, repo });
    }
  } catch (error) {
    // Gone from GitHub already: nothing can be routed to it.
    if (error instanceof RequestError && error.status === 404) {
      return;
    }
    throw error;
  }
}

async function restoreGitHubRunnerLabels(client: Octokit, ec2runner: RunnerInfo, ghRunner: GhRunnerRef): Promise<void> {
  if (ghRunner.customLabels.length === 0) {
    return;
  }
  try {
    if (ec2runner.type === 'Org') {
      await client.actions.setCustomLabelsForSelfHostedRunnerForOrg({
        runner_id: ghRunner.id,
        org: ec2runner.owner,
        labels: ghRunner.customLabels,
      });
    } else {
      const [owner, repo] = ec2runner.owner.split('/');
      await client.actions.setCustomLabelsForSelfHostedRunnerForRepo({
        runner_id: ghRunner.id,
        owner,
        repo,
        labels: ghRunner.customLabels,
      });
    }
  } catch (error) {
    // Without its labels the runner gets no new jobs and is removed by a later
    // scale-down run once its current job ends.
    logger.warn(
      `Failed to restore labels on GitHub runner ${ghRunner.id} for instance '${ec2runner.instanceId}'. ` +
        `Error: ${error instanceof Error ? error.message : String(error)}`,
      { error },
    );
  }
}

async function anyGitHubRunnerBusy(client: Octokit, ec2runner: RunnerInfo, ghRunners: GhRunnerRef[]): Promise<boolean> {
  const states = await Promise.all(
    // Get busy state instead of using the output of listGitHubRunners(...) to minimize the race condition.
    ghRunners.map((ghRunner) => getGitHubRunnerBusyState(client, ec2runner, ghRunner.id)),
  );
  return states.some((busy) => busy);
}

async function drainRunner(candidate: RemovalCandidate): Promise<RemovalCandidate | null> {
  const { ec2Runner, ghRunners } = candidate;
  try {
    const runnerList = ec2Runner as unknown as RunnerList;
    if (runnerList.bypassRemoval) {
      logger.info(
        `Runner '${ec2Runner.instanceId}' has bypass-removal tag set, skipping removal. Remove the tag to allow scale-down.`,
      );
      return null;
    }

    // No busy read here: the runner list showed it idle, and one that took a job
    // since then is caught by the read after the drain wait and gets its labels
    // back. Losing its labels does not affect a job that is already running.
    const client = await getOrCreateOctokit(ec2Runner);

    const readOnlyLabels = [...new Set(ghRunners.flatMap((ghRunner) => ghRunner.readOnlyLabels))];
    if (readOnlyLabels.length > 0) {
      logger.warn(
        `Runner '${ec2Runner.instanceId}' keeps read-only labels (${readOnlyLabels.join(', ')}) that cannot be removed; ` +
          `a job asking only for those can still reach it while it drains. Set runner_disable_default_labels to avoid this.`,
      );
    }
    // Let every call settle: one can fail after another has already removed labels.
    const drains = await Promise.allSettled(
      ghRunners.map((ghRunner) => removeGitHubRunnerLabels(client, ec2Runner, ghRunner.id)),
    );
    const failed = drains.filter((result): result is PromiseRejectedResult => result.status === 'rejected');
    if (failed.length > 0) {
      logger.error(
        `Runner '${ec2Runner.instanceId}' cannot be drained; restoring its labels. ` +
          `Error: ${failed[0].reason instanceof Error ? failed[0].reason.message : String(failed[0].reason)}`,
        { error: failed[0].reason },
      );
      await restoreAllLabels(client, ec2Runner, ghRunners);
      return null;
    }
    logger.info(`Runner '${ec2Runner.instanceId}' drained: custom labels removed.`);
    return candidate;
  } catch (e) {
    logger.error(
      `Runner '${ec2Runner.instanceId}' cannot be drained. Error: ${e instanceof Error ? e.message : String(e)}`,
      { error: e },
    );
    return null;
  }
}

async function restoreAllLabels(client: Octokit, ec2runner: RunnerInfo, ghRunners: GhRunnerRef[]): Promise<void> {
  await Promise.all(ghRunners.map((ghRunner) => restoreGitHubRunnerLabels(client, ec2runner, ghRunner)));
}

async function removeDrainedRunner(candidate: RemovalCandidate): Promise<void> {
  const { ec2Runner: ec2runner, ghRunners } = candidate;
  let githubInstallationClient: Octokit | undefined;
  let terminated = false;
  try {
    githubInstallationClient = await getOrCreateOctokit(ec2runner);

    if (await anyGitHubRunnerBusy(githubInstallationClient, ec2runner, ghRunners)) {
      logger.info(
        `Runner '${ec2runner.instanceId}' picked up a job while draining; restoring its labels and leaving it to finish.`,
      );
      await restoreAllLabels(githubInstallationClient, ec2runner, ghRunners);
      return;
    }

    // Drained and still idle: nothing can reach it, so stop paying for it now.
    await terminateRunner(ec2runner.instanceId);
    terminated = true;

    const results = await Promise.all(
      ghRunners.map((ghRunner) => deleteGitHubRunner(githubInstallationClient as Octokit, ec2runner, ghRunner.id)),
    );
    const failedRunners = results.filter((r) => !r.success);

    if (failedRunners.length === 0) {
      logger.info(`AWS runner instance '${ec2runner.instanceId}' is terminated and GitHub runner is de-registered.`);
    } else {
      // The instance is gone and the registration has no labels, so no job can
      // be routed to it. GitHub removes offline runners after 14 days.
      logger.warn(
        `AWS runner instance '${ec2runner.instanceId}' is terminated, but ${failedRunners.length} GitHub runner(s) ` +
          `could not be de-registered and stay offline without labels until GitHub removes them. ` +
          `Runner IDs: ${failedRunners.map((r) => r.ghRunnerId).join(', ')}`,
      );
    }
  } catch (e) {
    logger.error(
      `Runner '${ec2runner.instanceId}' cannot be removed. Error: ${e instanceof Error ? e.message : String(e)}`,
      { error: e },
    );
    if (githubInstallationClient && !terminated) {
      await restoreAllLabels(githubInstallationClient, ec2runner, ghRunners);
    }
  }
}

// How many candidates from `start` fit in the remaining invocation time, at
// most DRAIN_BATCH_SIZE. Without a time source (tests, local runs), a full batch.
function batchEnd(candidates: RemovalCandidate[], start: number, waitMs: number): number {
  const limit = Math.min(start + DRAIN_BATCH_SIZE, candidates.length);
  const remainingMs = getRemainingTimeInMillis?.();
  if (remainingMs === undefined) {
    return limit;
  }
  let end = start;
  let writes = 0;
  while (end < limit) {
    const nextWrites = writes + 2 * candidates[end].ghRunners.length;
    if (nextWrites * WRITE_SPACING_MS + waitMs + DRAIN_BATCH_RESERVE_MS > remainingMs) {
      break;
    }
    writes = nextWrites;
    end++;
  }
  return end;
}

async function removeRunners(candidates: RemovalCandidate[]): Promise<void> {
  const waitMs = drainWaitSeconds() * 1000;
  let start = 0;
  while (start < candidates.length) {
    const end = batchEnd(candidates, start, waitMs);
    if (end === start) {
      logger.warn(
        `Leaving ${candidates.length - start} runner(s) for the next scale-down run: ` +
          `${Math.round((getRemainingTimeInMillis?.() ?? 0) / 1000)}s of invocation time left.`,
      );
      return;
    }
    const batch = candidates.slice(start, end);
    start = end;
    const drained = (await Promise.all(batch.map(drainRunner))).filter(
      (candidate): candidate is RemovalCandidate => candidate !== null,
    );
    if (drained.length === 0) {
      continue;
    }
    if (waitMs > 0) {
      logger.info(`Waiting ${waitMs / 1000}s for ${drained.length} drained runner(s) before removal.`);
      await sleep(waitMs);
    }
    await Promise.all(drained.map(removeDrainedRunner));
  }
}

async function evaluateAndRemoveRunners(
  ec2Runners: RunnerInfo[],
  scaleDownConfigs: ScalingDownConfig[],
): Promise<void> {
  let idleCounter = getIdleRunnerCount(scaleDownConfigs);
  const evictionStrategy = getEvictionStrategy(scaleDownConfigs);
  const ownerTags = new Set(ec2Runners.map((runner) => runner.owner));

  for (const ownerTag of ownerTags) {
    const ec2RunnersFiltered = ec2Runners
      .filter((runner) => runner.owner === ownerTag)
      .sort(evictionStrategy === 'oldest_first' ? oldestFirstStrategy : newestFirstStrategy);
    logger.debug(`Found: '${ec2RunnersFiltered.length}' active GitHub runners with owner tag: '${ownerTag}'`);
    logger.debug(`Active GitHub runners with owner tag: '${ownerTag}': ${JSON.stringify(ec2RunnersFiltered)}`);
    const removalCandidates: RemovalCandidate[] = [];
    for (const ec2Runner of ec2RunnersFiltered) {
      if ((ec2Runner as unknown as RunnerList).bypassRemoval) {
        logger.debug(`Runner '${ec2Runner.instanceId}' has bypass-removal tag set, skipping evaluation.`);
        continue;
      }
      const ghRunners = await listGitHubRunners(ec2Runner);
      const ghRunnersFiltered = ghRunners.filter((runner: { name: string }) =>
        runner.name.endsWith(ec2Runner.instanceId),
      );
      logger.debug(
        `Found: '${ghRunnersFiltered.length}' GitHub runners for AWS runner instance: '${ec2Runner.instanceId}'`,
      );
      logger.debug(
        `GitHub runners for AWS runner instance: '${ec2Runner.instanceId}': ${JSON.stringify(ghRunnersFiltered)}`,
      );
      if (ghRunnersFiltered.length) {
        if (runnerMinimumTimeExceeded(ec2Runner)) {
          if (idleCounter > 0 && !isDrained(ghRunnersFiltered)) {
            idleCounter--;
            logger.info(`Runner '${ec2Runner.instanceId}' will be kept idle.`);
          } else if (ghRunnersFiltered.some((runner: { busy?: boolean }) => runner.busy)) {
            // [narmi] Busy when the runners were listed: skip it without another
            // API call. The next scale-down run looks at it again.
            logger.info(`Runner '${ec2Runner.instanceId}' is busy, skipping removal this run.`);
          } else {
            logger.info(`Runner '${ec2Runner.instanceId}' will be removed if not busy.`);
            removalCandidates.push({
              ec2Runner,
              ghRunners: ghRunnersFiltered.map((runner) => ({
                id: runner.id,
                customLabels: labelsOf(runner, 'custom'),
                readOnlyLabels: labelsOf(runner, 'read-only'),
              })),
            });
          }
        }
      } else if (bootTimeExceeded(ec2Runner)) {
        await markOrphan(ec2Runner.instanceId);
      } else {
        logger.debug(`Runner ${ec2Runner.instanceId} has not yet booted.`);
      }
    }
    await removeRunners(removalCandidates);
  }
}

async function markOrphan(instanceId: string): Promise<void> {
  try {
    await tag(instanceId, [{ Key: 'ghr:orphan', Value: 'true' }]);
    logger.info(`Runner '${instanceId}' tagged as orphan.`);
  } catch (e) {
    logger.error(`Failed to tag runner '${instanceId}' as orphan.`, { error: e });
  }
}

async function unMarkOrphan(instanceId: string): Promise<void> {
  try {
    await untag(instanceId, [{ Key: 'ghr:orphan', Value: 'true' }]);
    logger.info(`Runner '${instanceId}' untagged as orphan.`);
  } catch (e) {
    logger.error(`Failed to un-tag runner '${instanceId}' as orphan.`, { error: e });
  }
}

async function lastChanceCheckOrphanRunner(runner: RunnerList): Promise<boolean> {
  const client = await getOrCreateOctokit(runner as RunnerInfo);
  const runnerId = parseInt(runner.runnerId || '0');
  const ec2Instance = runner as RunnerInfo;
  const state = await getGitHubSelfHostedRunnerState(client, ec2Instance, runnerId);
  let isOrphan = false;

  if (state === null) {
    logger.debug(`Runner '${runner.instanceId}' not found on GitHub, treating as orphaned.`);
    isOrphan = true;
  } else {
    logger.debug(
      `Runner '${runner.instanceId}' is '${state.status}' and is currently '${state.busy ? 'busy' : 'idle'}'.`,
    );
    const isOfflineAndBusy = state.status === 'offline' && state.busy;
    if (isOfflineAndBusy) {
      isOrphan = true;
    }
  }
  logger.info(`Runner '${runner.instanceId}' is judged to ${isOrphan ? 'be' : 'not be'} orphaned.`);
  return isOrphan;
}

async function terminateOrphan(environment: string): Promise<void> {
  try {
    const orphanRunners = await listEC2Runners({ environment, orphan: true });

    for (const runner of orphanRunners) {
      if (runner.bypassRemoval) {
        logger.info(`Orphan runner '${runner.instanceId}' has bypass-removal tag set, skipping termination.`);
        continue;
      }
      if (runner.runnerId) {
        const isOrphan = await lastChanceCheckOrphanRunner(runner);
        if (isOrphan) {
          await terminateRunner(runner.instanceId);
        } else {
          await unMarkOrphan(runner.instanceId);
        }
      } else {
        logger.info(`Terminating orphan runner '${runner.instanceId}'`);
        await terminateRunner(runner.instanceId).catch((e) => {
          logger.error(`Failed to terminate orphan runner '${runner.instanceId}'`, { error: e });
        });
      }
    }
  } catch (e) {
    logger.warn(`Failure during orphan termination processing.`, { error: e });
  }
}

export function oldestFirstStrategy(a: RunnerInfo, b: RunnerInfo): number {
  if (a.launchTime === undefined) return 1;
  if (b.launchTime === undefined) return 1;
  if (a.launchTime < b.launchTime) return 1;
  if (a.launchTime > b.launchTime) return -1;
  return 0;
}

export function newestFirstStrategy(a: RunnerInfo, b: RunnerInfo): number {
  return oldestFirstStrategy(a, b) * -1;
}

async function listRunners(environment: string) {
  return await listEC2Runners({
    environment,
  });
}

function filterRunners(ec2runners: RunnerList[]): RunnerInfo[] {
  return ec2runners.filter((ec2Runner) => ec2Runner.type && !ec2Runner.orphan) as RunnerInfo[];
}

export async function scaleDown(remainingTimeInMillis?: () => number): Promise<void> {
  githubCache.reset();
  getRemainingTimeInMillis = remainingTimeInMillis;
  const environment = process.env.ENVIRONMENT;
  const scaleDownConfigs = JSON.parse(process.env.SCALE_DOWN_CONFIG) as [ScalingDownConfig];

  // first runners marked to be orphan.
  await terminateOrphan(environment);

  // next scale down idle runners with respect to config and mark potential orphans
  const ec2Runners = await listRunners(environment);
  const activeEc2RunnersCount = ec2Runners.length;
  logger.info(`Found: '${activeEc2RunnersCount}' active GitHub EC2 runner instances before clean-up.`);
  logger.debug(`Active GitHub EC2 runner instances: ${JSON.stringify(ec2Runners)}`);

  if (activeEc2RunnersCount === 0) {
    logger.debug(`No active runners found for environment: '${environment}'`);
    return;
  }

  const runners = filterRunners(ec2Runners);
  await evaluateAndRemoveRunners(runners, scaleDownConfigs);

  const activeEc2RunnersCountAfter = (await listRunners(environment)).length;
  logger.info(`Found: '${activeEc2RunnersCountAfter}' active GitHub EC2 runners instances after clean-up.`);
}
