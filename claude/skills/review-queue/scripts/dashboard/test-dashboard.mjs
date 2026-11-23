import assert from 'node:assert/strict';
import test from 'node:test';
import {request as httpRequest} from 'node:http';
import {execFile} from 'node:child_process';
import {promisify} from 'node:util';
import {mkdir, readFile, rm, stat, symlink, writeFile} from 'node:fs/promises';
import path from 'node:path';
import {config, privateDirectory, settings} from './config.mjs';
import {GitHub, identity} from './github.mjs';
import {Store, now} from './store.mjs';
import {OpenCodeRunner, lastText, parseVerdict, reviewPermissions} from './opencode.mjs';
import {startServer} from './server.mjs';
import {parseArgs, post, registered} from './cli.mjs';
import {FakeGitHub, FakeRunner, fixture, pr, report, result, temporary, waitFor} from './test-helpers.mjs';

const execute = promisify(execFile);

function dailyClock() {
    const value = new Date(2026, 9, 22, 9);
    return {
        now: () => new Date(value),
        advance: minutes => value.setMinutes(value.getMinutes() + minutes),
        tomorrow: () => value.setDate(value.getDate() + 1),
    };
}

test('settings and CLI arguments validate limits, skill names, and explicit cost controls', () => {
    assert.deepEqual(settings(), {skill: 'review', level: 'medium', repo: '', limit: 6});
    assert.equal(parseArgs(['start', '--no-fetch', '--no-open']).fetch, false);
    assert.equal(parseArgs(['start', '--no-review']).review, false);
    assert.equal(parseArgs(['--review-skill', '/plugin:deep-review', '--limit', '3']).settings.skill, '/plugin:deep-review');
    for (const args of [['--limit', '-1'], ['--limit', '101'], ['--review-skill', 'a;touch'], ['--level', 'extreme'], ['--repo', '../bad'], ['--limit']]) {
        assert.throws(() => parseArgs(args));
    }
});

test('private state rejects Git checkouts, including symlinked paths', async t => {
    const directory = await temporary();
    t.after(() => rm(directory, {recursive: true, force: true}));
    await mkdir(path.join(directory, 'public/.git'), {recursive: true});
    await symlink(path.join(directory, 'public'), path.join(directory, 'alias'));
    await assert.rejects(privateDirectory(path.join(directory, 'public/generated/state')), /outside every Git checkout/);
    await assert.rejects(privateDirectory(path.join(directory, 'alias/generated')), /outside every Git checkout/);
    const privatePath = await privateDirectory(path.join(directory, 'private'));
    assert.equal((await stat(privatePath)).mode & 0o777, 0o700);
});

test('GitHub identities reject other hosts, owners, unsafe repositories, and malformed PR numbers', () => {
    assert.equal(identity(pr(1).url, 'ExampleOrg').key, pr(1).key);
    for (const url of ['https://evil.test/ExampleOrg/ExampleRepo/pull/1', 'https://github.com/Other/ExampleRepo/pull/1',
        'https://github.com/ExampleOrg/ExampleRepo/pull/1?x=y', 'https://github.com/ExampleOrg/ExampleRepo/pull/nope']) {
        assert.throws(() => identity(url, 'ExampleOrg'));
    }
});

test('GitHub adapter includes every bucket and uses the paginated assignment search', async () => {
    const calls = [];
    const github = new GitHub(config({RQ_OWNER: 'ExampleOrg'}), async (...args) => {
        calls.push(args);
        return JSON.stringify({me: 'example-reviewer', captured_at: now(), review: [pr(1)], deferred: [pr(2)],
            skipped: [pr(3, {reason: 'draft'})], errors: [{url: pr(4).url, _error: 'Offline'}]});
    });
    assert.equal((await github.fetch()).prs.length, 4);
    assert.ok(calls[0][1].includes('--include-assigned'));
    assert.equal((await github.fetch(pr(1).url)).prs[3].metadataError, 'Offline');
    assert.ok(calls[1][1].includes('--pr-url'));
});

test('GitHub adapter classifies authorship without losing metadata-error history', async () => {
    const github = new GitHub(config({RQ_OWNER: 'ExampleOrg'}), async () => JSON.stringify({
        me: 'example-reviewer', captured_at: now(), review: [pr(1)], deferred: [],
        skipped: [pr(2, {author: 'EXAMPLE-REVIEWER'})], errors: [{url: pr(3).url, _error: 'Offline'}],
    }));
    const {prs} = await github.fetch();
    assert.equal(prs[0].authoredByMe, false);
    assert.equal(prs[1].authoredByMe, true);
    assert.equal(Object.hasOwn(prs[2], 'authoredByMe'), false, 'An error must preserve any previously known authorship');
});

test('store prevents overlapping jobs, persists history, and allows an explicit same-commit re-review', async t => {
    const directory = await temporary();
    t.after(() => rm(directory, {recursive: true, force: true}));
    let store = new Store(directory);
    const first = store.enqueue(pr(1), settings());
    assert.equal(first.added, true);
    assert.equal(store.enqueue(pr(1), settings(), true).added, false);
    store.save({...first.job, state: 'completed', result});
    assert.equal(store.enqueue(pr(1), settings()).added, false);
    assert.equal(store.enqueue(pr(1), settings(), true).added, true);
    store.close();
    store = new Store(directory);
    assert.equal(store.jobs().length, 2);
    assert.equal((await stat(path.join(directory, 'queue.sqlite'))).mode & 0o777, 0o600);
    store.close();
});

test('all assigned PRs remain visible regardless of draft, HOLD, CI, or metadata errors', async t => {
    const {queue} = await fixture(t, [pr(1), pr(2, {draft: true, reason: 'draft'}),
        pr(3, {hold: true, reason: 'on hold'}), pr(4, {ci: 'FAILING', reason: 'CI failing'}),
        pr(5, {metadataError: 'Could not fetch metadata'})]);
    await queue.refresh(undefined, false);
    assert.equal(queue.snapshot().prs.length, 5);
    assert.equal(queue.snapshot().prs.filter(pr => pr.eligible).length, 1);
    assert.equal(queue.snapshot().prs.find(pr => pr.number === 4).ci, 'FAILING');
});

test('authored PRs get their own section and never consume the review budget', async t => {
    const own = pr(1, {author: 'EXAMPLE-REVIEWER', churn: 0});
    const {queue, runner} = await fixture(t, [own, pr(2), pr(3, {myReview: 'APPROVED', reason: 'you already approved it'})]);
    assert.equal((await queue.refresh({...settings(), limit: 1})).added, 1);
    await waitFor(() => queue.running.size === 0);
    const snapshot = queue.snapshot();
    const authored = snapshot.prs.find(pr => pr.number === 1);
    assert.equal(authored.section, 'authored');
    assert.equal(authored.eligible, false);
    assert.equal(authored.job, null);
    assert.equal(authored.status, 'AUTHORED');
    assert.equal(snapshot.prs.find(pr => pr.number === 2).section, 'reviews');
    assert.equal(snapshot.prs.find(pr => pr.number === 2).status, 'READY_TO_MERGE');
    assert.equal(snapshot.prs.find(pr => pr.number === 3).section, 'reviews');
    assert.equal(snapshot.prs.find(pr => pr.number === 3).myReview, 'APPROVED');
    assert.equal(runner.calls.length, 1);
    await assert.rejects(queue.review(own.key, true), /authored this PR/);
});

test('authored PRs stay in their section when metadata temporarily fails', async t => {
    const {queue, github} = await fixture(t, [pr(1, {author: 'example-reviewer'})]);
    await queue.refresh(undefined, false);
    github.prs = [{key: pr(1).key, url: pr(1).url, repo: pr(1).repo, number: 1, metadataError: 'Offline'}];
    await queue.refresh(undefined, false);
    assert.equal(queue.snapshot().prs[0].section, 'authored');
    assert.equal(queue.snapshot().prs[0].eligible, false);
});

test('a previously queued authored PR is blocked before a paid review starts', async t => {
    const own = pr(1, {author: 'example-reviewer'});
    const {queue, store, github, runner} = await fixture(t, [own]);
    store.sync(await github.fetch());
    const {job} = store.enqueue({...own, authoredByMe: false}, settings(), true);
    queue.pump();
    await waitFor(() => queue.running.size === 0);
    assert.equal(store.job(job.id).state, 'failed');
    assert.match(store.job(job.id).error, /authored this PR/);
    assert.equal(runner.calls.length, 0);
});

test('fetch reviews only ready PRs, respects budget, and does not repeat existing reviews', async t => {
    const {queue, runner} = await fixture(t, [pr(3), pr(2), pr(1), pr(4, {reason: 'draft'})]);
    assert.equal((await queue.refresh({...settings(), limit: 2})).added, 2);
    await waitFor(() => queue.running.size === 0);
    assert.equal(runner.calls.length, 2);
    assert.equal(queue.snapshot().prs.find(pr => pr.number === 3).status, 'DEFERRED');
    assert.equal((await queue.refresh()).added, 1, 'Previously deferred PRs can be picked up on a later fetch');
    await waitFor(() => queue.running.size === 0);
    assert.equal((await queue.refresh()).added, 0);
});

test('refresh reconsiders CI-blocked PRs and newly assigned PRs', async t => {
    const {queue, github, runner} = await fixture(t, [pr(1, {ci: 'FAILING', reason: 'CI failing'})]);
    assert.equal((await queue.refresh()).added, 0);
    github.prs = [pr(1), pr(2)];
    assert.equal((await queue.refresh()).added, 2);
    await waitFor(() => queue.running.size === 0);
    assert.equal(runner.calls.length, 2);
});

test('a failed GitHub refresh preserves saved PRs and findings', async t => {
    const {queue, github} = await fixture(t, [pr(1)]);
    await queue.refresh();
    await waitFor(() => queue.running.size === 0);
    github.error = 'GitHub unavailable';
    await assert.rejects(queue.refresh(), /GitHub unavailable/);
    assert.equal(queue.snapshot().prs.length, 1);
    assert.equal(queue.snapshot().prs[0].report, report);
    assert.equal(queue.snapshot().refreshError, 'GitHub unavailable');
});

test('metadata errors preserve prior PR details, and removed assignments retain review history', async t => {
    const {queue, github, store} = await fixture(t, [pr(1)]);
    await queue.refresh();
    await waitFor(() => queue.running.size === 0);
    github.prs = [{key: pr(1).key, url: pr(1).url, repo: pr(1).repo, number: 1, metadataError: 'Offline'}];
    await queue.refresh(undefined, false);
    assert.equal(queue.snapshot().prs[0].title, pr(1).title);
    assert.equal(queue.snapshot().prs[0].report, report);
    assert.equal(queue.snapshot().prs[0].eligible, false);
    github.prs = [];
    await queue.refresh(undefined, false);
    assert.equal(queue.snapshot().prs.length, 0);
    assert.equal(store.jobs(pr(1).key).length, 1);
    github.prs = [pr(1)];
    assert.equal((await queue.refresh()).added, 0);
    assert.equal(queue.snapshot().prs[0].report, report);
});

test('repository filters affect automatic jobs, never the list of assignments', async t => {
    const {queue} = await fixture(t, [pr(1), pr(2)]);
    assert.equal((await queue.refresh({...settings(), repo: 'OtherRepo'})).added, 0);
    assert.equal(queue.snapshot().prs.length, 2);
});

test('changed head and base commits mark findings stale and reset handled checks', async t => {
    const {queue, github, store} = await fixture(t, [pr(1)]);
    await queue.refresh();
    await waitFor(() => queue.running.size === 0);
    const first = queue.snapshot().prs[0];
    store.handled(first.key, first.id);
    assert.equal(queue.snapshot().prs[0].handled, true);
    await queue.refresh(undefined, false);
    assert.equal(queue.snapshot().prs[0].handled, true);
    github.prs = [pr(1, {base: 'c'.repeat(40)})];
    await queue.refresh(undefined, false);
    assert.equal(queue.snapshot().prs[0].stale, true);
    assert.equal(queue.snapshot().prs[0].handled, false);
    assert.equal(queue.snapshot().prs[0].report, report);
    github.prs = [pr(1, {head: 'd'.repeat(40)})];
    await queue.refresh(undefined, false);
    assert.equal(queue.snapshot().prs[0].stale, true);
    assert.notEqual(queue.snapshot().prs[0].id, first.id);
});

test('manual re-review refreshes metadata, prevents overlaps, and resets handled state', async t => {
    const {queue, runner, store} = await fixture(t, [pr(1)]);
    await queue.refresh();
    await waitFor(() => queue.running.size === 0);
    const first = queue.snapshot().prs[0];
    store.handled(first.key, first.id);
    let release;
    runner.gate = new Promise(resolve => { release = resolve; });
    assert.equal((await queue.review(pr(1).key, false)).added, true);
    assert.equal((await queue.review(pr(1).key, false)).added, false);
    release();
    await waitFor(() => queue.running.size === 0);
    assert.equal(runner.calls.length, 2);
    assert.equal(queue.snapshot().prs[0].handled, false);
});

test('first daily fetch is a baseline; later GitHub reviews move existing PRs to handled', async t => {
    const time = dailyClock();
    const before = new Date(time.now().getTime() - 60000).toISOString();
    const {queue, github, runner} = await fixture(t, [pr(1, {myReview: 'APPROVED', myReviewAt: before, myReviewCommit: 'a'.repeat(40)}), pr(2), pr(3)], {clock: time.now});
    await queue.refresh(undefined, false);
    assert.equal(queue.snapshot().day, '2026-10-22');
    assert.equal(queue.snapshot().prs.filter(pr => pr.handled).length, 0, 'Past reviews are not retroactively checked off');
    for (const [number, state] of [[1, 'APPROVED'], [2, 'CHANGES_REQUESTED'], [3, 'COMMENTED']]) {
        time.advance(1);
        github.prs[number - 1] = pr(number, {myReview: state, myReviewAt: time.now().toISOString(), myReviewCommit: 'a'.repeat(40)});
        await queue.refresh(undefined, false);
        const item = queue.snapshot().prs.find(pr => pr.number === number);
        assert.equal(item.section, 'handled');
        assert.equal(item.handledSource, 'github');
        assert.equal(item.eligible, false);
    }
    github.prs.push(pr(4, {myReview: 'APPROVED', myReviewAt: time.now().toISOString(), myReviewCommit: 'a'.repeat(40)}));
    await queue.refresh(undefined, false);
    assert.equal(queue.snapshot().prs.find(pr => pr.number === 4).handled, false, 'Newly discovered PRs start in the review queue');
    assert.equal(runner.calls.length, 0, 'Fetch only never starts paid reviews');
});

test('GitHub-handled PRs skip automatic reviews, survive AI results, and respect manual undo', async t => {
    const time = dailyClock();
    const {queue, github, store, runner} = await fixture(t, [pr(1)], {clock: time.now});
    await queue.refresh(undefined, false);
    time.advance(1);
    github.prs = [pr(1, {myReview: 'COMMENTED', myReviewAt: time.now().toISOString(), myReviewCommit: 'a'.repeat(40)})];
    assert.equal((await queue.refresh()).added, 0);
    assert.equal(queue.snapshot().prs[0].handled, true);
    const {job} = store.enqueue(store.pr(pr(1).key), settings(), true);
    store.save({...job, state: 'completed', result, report});
    assert.equal(queue.snapshot().prs[0].handled, true, 'A human review remains handled when AI findings arrive');
    store.handled(pr(1).key, null);
    await queue.refresh(undefined, false);
    assert.equal(queue.snapshot().prs[0].handled, false, 'Fetching must not undo an explicit manual uncheck');
    assert.equal(runner.calls.length, 0);
});

test('manual undo wins over a GitHub review submitted earlier but fetched later', async t => {
    const time = dailyClock();
    const {queue, github, store} = await fixture(t, [pr(1)], {clock: time.now});
    await queue.refresh(undefined, false);
    store.handled(pr(1).key, queue.snapshot().prs[0].id);
    time.advance(1);
    github.prs[0] = pr(1, {myReview: 'COMMENTED', myReviewAt: time.now().toISOString(), myReviewCommit: 'a'.repeat(40)});
    time.advance(1);
    store.handled(pr(1).key, null);
    await queue.refresh(undefined, false);
    assert.equal(queue.snapshot().prs[0].handled, false);
    time.advance(1);
    github.prs[0].myReviewAt = time.now().toISOString();
    await queue.refresh(undefined, false);
    assert.equal(queue.snapshot().prs[0].handled, true);
});

test('handled progress is daily, account-scoped, and persists across database reopen', async t => {
    const time = dailyClock();
    const {queue, github, store, directory} = await fixture(t, [pr(1), pr(2)], {clock: time.now});
    await queue.refresh(undefined, false);
    store.handled(pr(1).key, queue.snapshot().prs.find(pr => pr.number === 1).id);
    time.advance(1);
    github.prs[1] = pr(2, {myReview: 'COMMENTED', myReviewAt: time.now().toISOString(), myReviewCommit: 'a'.repeat(40)});
    await queue.refresh(undefined, false);
    const reopened = new Store(directory, time.now);
    assert.equal(reopened.pr(pr(1).key).handled.source, 'manual');
    assert.equal(reopened.pr(pr(2).key).handled.source, 'github');
    reopened.close();
    time.tomorrow();
    assert.equal(queue.snapshot().prs.filter(pr => pr.handled).length, 0);
    assert.equal(queue.snapshot().dayBaselineAt, '');
    await queue.refresh(undefined, false);
    assert.equal(queue.snapshot().day, '2026-10-23');
    assert.equal(queue.snapshot().prs.filter(pr => pr.handled).length, 0);
    store.handled(pr(1).key, queue.snapshot().prs.find(pr => pr.number === 1).id);
    github.login = 'another-reviewer';
    await queue.refresh(undefined, false);
    assert.equal(queue.snapshot().prs.filter(pr => pr.handled).length, 0);
});

test('upgrading uses today’s saved fetch to catch reviews submitted before the upgrade', async t => {
    const time = dailyClock();
    const {queue, github, store, directory} = await fixture(t, [pr(1)], {clock: time.now});
    await queue.refresh(undefined, false);
    const baseline = store.meta('capturedAt');
    store.db.prepare('DELETE FROM metadata WHERE key = ?').run('dailyReviews');
    store.db.prepare('UPDATE prs SET handled = ? WHERE key = ?').run(queue.snapshot().prs[0].id, pr(1).key);
    time.advance(1);
    github.prs[0] = pr(1, {myReview: 'COMMENTED', myReviewAt: time.now().toISOString(), myReviewCommit: 'a'.repeat(40)});
    store.updatePr({...store.pr(pr(1).key), ...github.prs[0]});
    const reopened = new Store(directory, time.now);
    assert.equal(reopened.daily().baselineAt, baseline);
    assert.equal(reopened.prs()[0].handled, null, 'Undated legacy checks must not be mistaken for today’s progress');
    reopened.close();
    await queue.refresh(undefined, false);
    assert.equal(queue.snapshot().prs[0].handled, true);
});

test('new pushes, changed bases, and renewed review requests reopen handled PRs', async t => {
    const time = dailyClock();
    const {queue, github} = await fixture(t, [pr(1)], {clock: time.now});
    await queue.refresh(undefined, false);
    time.advance(1);
    const reviewAt = time.now().toISOString();
    github.prs = [pr(1, {myReview: 'COMMENTED', myReviewAt: reviewAt, myReviewCommit: 'a'.repeat(40)})];
    await queue.refresh(undefined, false);
    assert.equal(queue.snapshot().prs[0].handled, true);
    github.prs[0].head = 'c'.repeat(40);
    await queue.refresh(undefined, false);
    assert.equal(queue.snapshot().prs[0].handled, false);
    time.advance(1);
    github.prs[0].myReviewAt = time.now().toISOString();
    await queue.refresh(undefined, false);
    assert.equal(queue.snapshot().prs[0].handled, false, 'A fresh review of the old commit must not hide a new push');
    time.advance(1);
    github.prs[0].myReviewAt = time.now().toISOString();
    github.prs[0].myReviewCommit = github.prs[0].head;
    await queue.refresh(undefined, false);
    assert.equal(queue.snapshot().prs[0].handled, true);
    github.prs[0].base = 'd'.repeat(40);
    await queue.refresh(undefined, false);
    assert.equal(queue.snapshot().prs[0].handled, false);
    time.advance(1);
    github.prs[0].myReviewAt = time.now().toISOString();
    await queue.refresh(undefined, false);
    assert.equal(queue.snapshot().prs[0].handled, true);
    github.prs[0].reviewRequested = true;
    await queue.refresh(undefined, false);
    assert.equal(queue.snapshot().prs[0].handled, false);
    github.prs[0].reviewRequested = false;
    await queue.refresh(undefined, false);
    assert.equal(queue.snapshot().prs[0].handled, false, 'Removing a request must not resurrect an old handled marker');
});

test('unknown review commits are retried, while historical late-arriving reviews are not handled', async t => {
    const time = dailyClock();
    const {queue, github} = await fixture(t, [pr(1)], {clock: time.now});
    await queue.refresh(undefined, false);
    github.prs = [pr(1, {myReview: 'COMMENTED', myReviewAt: new Date(time.now().getTime() - 60000).toISOString(), myReviewCommit: 'a'.repeat(40)})];
    await queue.refresh(undefined, false);
    assert.equal(queue.snapshot().prs[0].handled, false);
    time.advance(1);
    github.prs[0].myReviewAt = time.now().toISOString();
    github.prs[0].myReviewCommit = '';
    await queue.refresh(undefined, false);
    assert.equal(queue.snapshot().prs[0].handled, false);
    github.prs[0].myReviewCommit = 'a'.repeat(40);
    await queue.refresh(undefined, false);
    assert.equal(queue.snapshot().prs[0].handled, true);
});

test('an initial metadata failure does not lose a later GitHub review event', async t => {
    const time = dailyClock();
    const {queue, github} = await fixture(t, [pr(1, {metadataError: 'Offline'})], {clock: time.now});
    await queue.refresh(undefined, false);
    time.advance(1);
    github.prs = [pr(1, {myReview: 'COMMENTED', myReviewAt: time.now().toISOString(), myReviewCommit: 'a'.repeat(40)})];
    await queue.refresh(undefined, false);
    assert.equal(queue.snapshot().prs[0].handled, true);
});

test('a review followed by a merge stays in handled today after leaving open search results', async t => {
    const time = dailyClock();
    const {queue, github} = await fixture(t, [pr(1)], {clock: time.now});
    await queue.refresh(undefined, false);
    time.advance(1);
    github.prs = [];
    github.details.set(pr(1).url, pr(1, {state: 'MERGED', myReview: 'APPROVED', myReviewAt: time.now().toISOString(), myReviewCommit: 'a'.repeat(40)}));
    await queue.refresh(undefined, false);
    assert.equal(queue.snapshot().prs[0].section, 'handled');
    assert.equal(queue.snapshot().prs[0].state, 'MERGED');
    assert.equal(queue.snapshot().prs[0].retained, true);
    assert.ok(github.calls.includes(pr(1).url));
    await queue.refresh(undefined, false);
    assert.equal(queue.snapshot().prs.length, 1);
    time.tomorrow();
    await queue.refresh(undefined, false);
    assert.equal(queue.snapshot().prs.length, 0, 'Yesterday’s merged PRs must not clutter today’s queue');
});

test('failed missing-PR lookups remain visible and retry on the next fetch', async t => {
    const time = dailyClock();
    const {queue, github} = await fixture(t, [pr(1)], {clock: time.now});
    await queue.refresh(undefined, false);
    time.advance(1);
    github.prs = [];
    github.detailErrors.set(pr(1).url, 'Offline');
    await queue.refresh(undefined, false);
    assert.equal(queue.snapshot().prs[0].metadataError, 'Offline');
    github.detailErrors.clear();
    github.details.set(pr(1).url, pr(1, {state: 'MERGED', myReview: 'APPROVED', myReviewAt: time.now().toISOString(), myReviewCommit: 'a'.repeat(40)}));
    await queue.refresh(undefined, false);
    assert.equal(queue.snapshot().prs[0].handled, true);
});

test('manual and GitHub handling survive a merge updating the base branch', async t => {
    const time = dailyClock();
    const {queue, github, store} = await fixture(t, [pr(1), pr(2)], {clock: time.now});
    await queue.refresh(undefined, false);
    store.handled(pr(1).key, queue.snapshot().prs.find(pr => pr.number === 1).id);
    time.advance(1);
    github.prs[1] = pr(2, {myReview: 'APPROVED', myReviewAt: time.now().toISOString(), myReviewCommit: 'a'.repeat(40)});
    await queue.refresh(undefined, false);
    for (const item of github.prs) github.details.set(item.url, {...item, state: 'MERGED', base: 'c'.repeat(40), reviewRequested: true});
    github.prs = [];
    await queue.refresh(undefined, false);
    assert.equal(queue.snapshot().prs.filter(pr => pr.section === 'handled').length, 2);
    github.prs = [pr(1, {base: 'c'.repeat(40)})];
    await queue.refresh(undefined, false);
    assert.equal(queue.snapshot().prs.find(pr => pr.number === 1).handled, false, 'A reopened PR needs attention again');
});

test('queued automatic work skips handled PRs, while an explicit re-review can reopen one', async t => {
    const time = dailyClock();
    const {queue, github, store, runner} = await fixture(t, [pr(1)], {clock: time.now});
    await queue.refresh(undefined, false);
    const {job} = store.enqueue(store.pr(pr(1).key), settings());
    store.handled(pr(1).key, queue.snapshot().prs[0].id);
    queue.pump();
    await waitFor(() => queue.running.size === 0);
    assert.equal(store.job(job.id).state, 'skipped');
    assert.equal(runner.calls.length, 0);
    time.advance(1);
    github.prs[0] = pr(1, {myReview: 'COMMENTED', myReviewAt: time.now().toISOString(), myReviewCommit: 'a'.repeat(40)});
    await queue.refresh(undefined, false);
    assert.equal(queue.snapshot().prs[0].handled, true);
    await queue.review(pr(1).key, false);
    await waitFor(() => queue.running.size === 0);
    assert.equal(queue.snapshot().prs[0].handled, false);
    assert.equal(runner.calls.length, 1);
});

test('manual review requires an explicit override for draft/HOLD/failing CI', async t => {
    const {queue, runner} = await fixture(t, [pr(1, {reason: 'draft', draft: true})]);
    await queue.refresh(undefined, false);
    await assert.rejects(queue.review(pr(1).key, false), /draft/);
    assert.equal((await queue.review(pr(1).key, true)).added, true);
    await waitFor(() => queue.running.size === 0);
    assert.equal(runner.calls.length, 1);
});

test('an override cannot bypass missing clones, closed PRs, or missing commit metadata', async t => {
    const {queue, github, runner} = await fixture(t);
    for (const values of [{cloneAvailable: false}, {state: 'CLOSED'}, {head: ''}, {metadataError: 'Unavailable'}]) {
        github.prs = [pr(1, values)];
        await queue.refresh(undefined, false);
        await assert.rejects(queue.review(pr(1).key, true));
    }
    assert.equal(runner.calls.length, 0);
});

test('worker concurrency is bounded and cancellation stops active reviews', async t => {
    const {queue, runner, store} = await fixture(t, [pr(1), pr(2), pr(3)], {jobs: 2});
    let release;
    runner.gate = new Promise(resolve => { release = resolve; });
    await queue.refresh();
    await waitFor(() => runner.calls.length === 2);
    assert.equal(runner.maxActive, 2);
    await queue.cancel(runner.calls[0].id);
    await waitFor(() => store.job(runner.calls[0].id).state === 'failed');
    release();
    await waitFor(() => queue.running.size === 0);
    assert.ok(runner.maxActive <= 2);
    assert.equal(store.job(runner.calls[0].id).error, 'Review cancelled.');
});

test('failed paid reviews need explicit retry and never become clean findings', async t => {
    const {queue, runner} = await fixture(t, [pr(1)]);
    runner.error = 'Provider failed';
    await queue.refresh();
    await waitFor(() => queue.running.size === 0);
    assert.equal(queue.snapshot().prs[0].status, 'NEEDS_HUMAN');
    assert.equal((await queue.refresh()).added, 0);
});

test('graceful stop cancels waiting jobs so opening saved results does not start them later', async t => {
    const {queue, store, github} = await fixture(t, [pr(1)]);
    store.sync(await github.fetch());
    const {job} = store.enqueue(pr(1), settings());
    await queue.stop();
    assert.equal(store.job(job.id).stage, 'cancelled');
    assert.equal(store.jobs().filter(job => ['queued', 'running'].includes(job.state)).length, 0);
});

test('in-flight OpenCode sessions resume after a server restart without a new review request', async t => {
    const {queue, store, runner, github} = await fixture(t, [pr(1)]);
    store.sync(await github.fetch());
    const {job} = store.enqueue(pr(1), settings());
    store.save({...job, state: 'running', stage: 'reviewing', sessionId: 'ses_existing'});
    queue.pump();
    await waitFor(() => queue.running.size === 0);
    assert.equal(runner.calls[0].resumed, true);
    assert.equal(store.job(job.id).sessionId, 'ses_existing');
});

test('classification rejects malformed and contradictory clean verdicts', () => {
    const {report: _, ...value} = result;
    assert.equal(parseVerdict(JSON.stringify(value)).verdict, 'READY_TO_MERGE');
    assert.equal(parseVerdict(`\`\`\`json\n${JSON.stringify(value)}\n\`\`\``).total, 0);
    assert.throws(() => parseVerdict(JSON.stringify({...value, blocking: 1, total: 1})));
    assert.throws(() => parseVerdict(JSON.stringify({...value, verdict: 'NEEDS_CHANGES'})));
    assert.throws(() => parseVerdict('Review unavailable'));
    assert.throws(() => lastText([{type: 'assistant', finish: 'error', content: [{type: 'text', text: 'No issues.'}]}]));
});

test('review sessions deny edits, arbitrary shell, subagents, and external mutations', () => {
    const rules = reviewPermissions('/worktree', '/clones', ['/opencode-data/shell']);
    const matches = (pattern, value) => new RegExp(`^${pattern.replace(/[.+^${}()|[\]\\]/g, '\\$&').replaceAll('*', '.*')}$`).test(value);
    const effect = (action, resource) => rules.findLast(rule => matches(rule.action, action) && matches(rule.resource, resource))?.effect;
    assert.equal(effect('edit', 'src/code.ts'), 'deny');
    assert.equal(effect('shell', 'git push origin main'), 'deny');
    assert.equal(effect('shell', 'rtk git push origin main'), 'deny');
    assert.equal(effect('shell', 'rtk git commit -m change'), 'deny');
    assert.equal(effect('shell', 'rtk run anything'), 'deny');
    assert.equal(effect('shell', 'gh pr review --approve'), 'deny');
    assert.equal(effect('shell', 'rtk gh pr review --approve'), 'deny');
    assert.equal(effect('shell', 'git diff --output=/secret'), 'deny');
    assert.equal(effect('shell', 'rtk git diff --output=/secret'), 'deny');
    assert.equal(effect('shell', 'rtk git diff --ext-diff a...b'), 'deny');
    assert.equal(effect('shell', 'rtk git show --textconv HEAD'), 'deny');
    assert.equal(effect('shell', 'git show HEAD:src/example.js > /private/example.js'), 'deny');
    assert.equal(effect('shell', 'rtk git show HEAD:src/example.js>/private/example.js'), 'deny');
    assert.equal(effect('shell', 'head -80 > /private/example.js'), 'deny');
    assert.equal(effect('shell', 'git diff --no-ext-diff --no-textconv a...b'), 'allow');
    assert.equal(effect('shell', 'rtk git diff --no-ext-diff --no-textconv --stat aaaaaaa bbbbbbb'), 'allow');
    for (const command of ['git show HEAD', 'git log --oneline', 'git status --short', 'git rev-parse HEAD',
        'git merge-base main HEAD', 'git ls-files src', 'git blame src/example.js', 'gh pr view 1', 'gh pr diff 1', 'gh pr checks 1',
        'head -80', 'tail -20', 'wc -l']) {
        assert.equal(effect('shell', command), 'allow');
        assert.equal(effect('shell', `rtk ${command}`), 'allow');
    }
    assert.equal(effect('shell', 'rtk git -C /worktree diff --stat'), 'allow');
    assert.equal(effect('shell', 'rtk git -C /worktree push origin main'), 'deny');
    assert.equal(effect('shell', 'sed -n 1,80p'), 'deny', 'sed can also execute commands and write files');
    assert.equal(effect('external_directory', '/opencode-data/shell/example/*'), 'allow');
    assert.equal(effect('external_directory', '/opencode-data/credentials/*'), 'deny');
    assert.equal(effect('edit', '/opencode-data/shell/example.out'), 'deny');
    for (const rule of rules.filter(rule => rule.action === 'shell' && rule.effect === 'allow' && !rule.resource.startsWith('rtk '))) {
        assert.ok(rules.some(other => other.action === 'shell' && other.effect === 'allow' && other.resource === `rtk ${rule.resource}`),
            `Missing RTK counterpart for ${rule.resource}`);
    }
    assert.ok(!rules.some(rule => rule.action === 'shell' && rule.effect === 'allow' && ['*', 'rtk *'].includes(rule.resource)));
    assert.equal(effect('subagent', 'general'), 'deny');
    assert.equal(effect('cerebro_slack_send_message', '*'), 'deny');
});

test('OpenCode runner dispatches the native command, then classifies in the same session', async t => {
    const directory = await temporary();
    t.after(() => rm(directory, {recursive: true, force: true}));
    const calls = [];
    let classifying = false;
    const runner = new OpenCodeRunner(config({RQ_OWNER: 'ExampleOrg'}), async (file, args) => {
        calls.push({file, args});
        if (args[0] === 'debug') return directory;
        const route = args[2];
        if (route === '/api/session') return JSON.stringify({data: {id: 'ses_test'}});
        if (route.endsWith('/prompt')) classifying = true;
        if (route.endsWith('/ses_test')) return JSON.stringify({data: {outcome: 'succeeded'}});
        if (route.includes('/message?')) return JSON.stringify({data: [{type: 'assistant', finish: 'stop', content: [{type: 'text', text: classifying ? JSON.stringify(result) : report}]}]});
        return '';
    });
    runner.prepare = async job => { job.worktree = directory; };
    const job = {id: 'test', pr: pr(1), options: settings()};
    const value = await runner.review(job, patch => Object.assign(job, patch), new AbortController().signal);
    assert.equal(value.report, report);
    assert.equal(value.verdict, 'READY_TO_MERGE');
    const invocation = calls.find(call => call.args[2].endsWith('/command'));
    const input = JSON.parse(invocation.args.at(-1));
    assert.equal(input.name, 'review');
    assert.ok(input.text.includes('Do not edit files'));
    assert.ok(input.text.includes('do not pipe through sed'));
    assert.ok(input.text.includes('Do not use shell redirections'));
    assert.ok(input.text.includes(pr(1).head));
    assert.ok(calls.every(call => call.file === 'opencode'));
    assert.equal(calls.filter(call => call.args[2] === '/api/session').length, 1);
    const create = calls.find(call => call.args[2] === '/api/session');
    assert.ok(JSON.parse(create.args.at(-1)).permissions.some(rule => rule.action === 'external_directory'
        && rule.resource === path.join(directory, 'shell', '*') && rule.effect === 'allow'));
});

test('an unavailable custom OpenCode skill fails instead of silently falling back', async () => {
    const runner = new OpenCodeRunner(config({}), async () => JSON.stringify({data: []}));
    await assert.rejects(runner.invoke({options: {skill: 'missing-review'}, worktree: '/worktree'}, 'Read-only', new AbortController().signal), /No fallback/);
});

test('unattended permission requests are rejected once with the real API decision shape', async () => {
    const runner = new OpenCodeRunner(config({}));
    let release;
    let replies = 0;
    runner.api = async (_, route, body) => {
        if (route.endsWith('/wait')) return new Promise(resolve => { release = resolve; });
        if (route.endsWith('/permission')) return {data: [{id: 'permission-one'}, {id: 'permission-two'}]};
        if (route.endsWith('/reply')) {
            assert.equal(body.decision, 'reject');
            assert.equal(body.reply, undefined);
            replies++;
            release();
        }
        if (route.endsWith('/ses_existing')) return {data: {outcome: 'succeeded'}};
        if (route.includes('/message?')) return {data: [{type: 'assistant', finish: 'stop', content: [{type: 'text', text: report}]}]};
    };
    const job = {sessionId: 'ses_existing'};
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(new Error('Test wait timed out')), 5000);
    try { assert.equal(await runner.wait(job, controller.signal), report); }
    finally { clearTimeout(timeout); }
    assert.equal(replies, 1, 'Rejecting one request rejects the rest in OpenCode');
    assert.equal(job.permissionLimited, true);
});

test('worktree preparation pins the captured commit, disables hooks, and cleans its own ref', async t => {
    const directory = await temporary();
    t.after(() => rm(directory, {recursive: true, force: true}));
    const cloneRoot = path.join(directory, 'clones');
    await mkdir(path.join(cloneRoot, 'ExampleRepo/.git'), {recursive: true});
    const calls = [];
    const options = config({RQ_OWNER: 'ExampleOrg', RQ_CLONE_ROOT: cloneRoot, RQ_STATE_DIR: path.join(directory, 'private')});
    const runner = new OpenCodeRunner(options, async (_, args) => {
        calls.push(args);
        if (args.includes('remote')) return 'git@github.com:ExampleOrg/ExampleRepo.git\n';
        if (args.includes('rev-parse')) return pr(1).head;
        if (args.includes('add')) {
            await mkdir(args.at(-2));
            await writeFile(path.join(args.at(-2), '.git'), 'synthetic worktree');
        }
        if (args.includes('remove')) await rm(args.at(-1), {recursive: true});
        return '';
    });
    const job = {id: 'test-attempt', pr: pr(1)};
    await runner.prepare(job, () => {}, new AbortController().signal);
    assert.ok(calls.some(args => args.includes('core.hooksPath=/dev/null')));
    assert.ok(calls.some(args => args.includes(`pull/1/head:${job.ref}`)));
    assert.ok(calls.some(args => args.includes(job.pr.base)));
    await runner.cleanup(job);
    assert.ok(calls.some(args => args.includes('update-ref') && args.at(-1) === job.ref));
});

test('uncertain dispatch admission never resubmits an existing OpenCode session', async () => {
    let requests = 0;
    const runner = new OpenCodeRunner(config({}), async () => { requests++; return ''; });
    await assert.rejects(runner.review({sessionId: 'ses_existing', stage: 'dispatching'}, () => {}, new AbortController().signal), /avoid duplicate/);
    assert.equal(requests, 0);
});

test('localhost API rejects cross-origin requests and keeps tokens and private files off data routes', async t => {
    const directory = await temporary();
    const options = config({RQ_OWNER: 'ExampleOrg', RQ_STATE_DIR: directory, RQ_CLONE_ROOT: directory, RQ_PORT: '0'});
    const title = '</script><img src=x onerror=alert(1)> anchors `^...$` with $& and $\'';
    const github = new FakeGitHub([pr(1, {title})]);
    const app = await startServer(options, {github, runner: new FakeRunner()});
    t.after(async () => { await app.close(); await rm(directory, {recursive: true, force: true}); });
    const {url, token} = app.registration;
    assert.equal((await post(app.registration, '/api/refresh', {review: false})).total, 1);
    for (const headers of [
        {'Content-Type': 'application/json', Origin: 'https://evil.test', 'X-Review-Queue-Token': token},
        {'Content-Type': 'application/json', Origin: url},
        {'Content-Type': 'application/json', 'X-Review-Queue-Token': token},
    ]) assert.equal((await fetch(`${url}/api/refresh`, {method: 'POST', headers, body: '{}'})).status, 403);
    const badHost = await new Promise((resolve, reject) => {
        const request = httpRequest(`${url}/api/state`, {headers: {Host: 'evil.test'}}, response => {
            response.resume();
            resolve(response.statusCode);
        });
        request.on('error', reject);
        request.end();
    });
    assert.equal(badHost, 403);
    const html = await fetch(url);
    const text = await html.text();
    assert.ok(html.headers.get('content-security-policy').includes("frame-ancestors 'none'"));
    assert.ok(!text.includes('</script><img'));
    assert.ok(text.includes('\\u003c/script\\u003e'));
    assert.equal(text.match(/<!doctype html>/gi).length, 1);
    const embedded = JSON.parse(text.match(/id="snapshot" type="application\/json">([^<]*)<\/script>/)[1]);
    assert.equal(embedded.prs[0].title, title);
    assert.ok(!(await (await fetch(`${url}/api/state`)).text()).includes(token));
    assert.equal((await fetch(`${url}/queue.sqlite`)).status, 404);
    assert.equal((await fetch(`${url}/server.json`)).status, 404);
    assert.equal((await stat(path.join(directory, 'server.json'))).mode & 0o777, 0o600);
    assert.ok(await registered(directory));
    assert.equal(app.registration.token, JSON.parse(await readFile(path.join(directory, 'server.json'), 'utf8')).token);
    await assert.rejects(post(app.registration, '/api/handled', {key: pr(1).key, id: 'old-result', handled: true}), /changed/);
    const current = app.queue.snapshot().prs[0];
    await post(app.registration, '/api/handled', {key: current.key, id: current.id, handled: true});
    assert.equal(app.queue.snapshot().prs[0].handled, true);
});

test('launcher starts a detached server, reuses it, and stops without running paid reviews', async t => {
    const directory = await temporary();
    const env = {...process.env, RQ_STATE_DIR: directory, RQ_PORT: '0', RQ_OWNER: 'ExampleOrg'};
    const cli = path.join(import.meta.dirname, 'cli.mjs');
    t.after(async () => {
        const entry = await registered(directory);
        if (entry) await post(entry, '/api/stop', {});
        await waitFor(() => true);
        await rm(directory, {recursive: true, force: true});
    });
    const first = await execute(process.execPath, [cli, 'start', '--no-open', '--no-fetch'], {env});
    const entry = await registered(directory);
    assert.ok(first.stdout.includes(entry.url));
    const second = await execute(process.execPath, [cli, 'start', '--no-open', '--no-fetch'], {env});
    assert.ok(second.stdout.includes(entry.url));
    assert.equal((await registered(directory)).instance, entry.instance);
    assert.equal((await (await fetch(`${entry.url}/api/state`)).json()).prs.length, 0);
    await execute(process.execPath, [cli, 'stop'], {env});
    for (let attempt = 0; attempt < 100 && await registered(directory); attempt++) await new Promise(resolve => setTimeout(resolve, 10));
    assert.equal(await registered(directory), null);
});
