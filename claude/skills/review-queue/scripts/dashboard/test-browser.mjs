import assert from 'node:assert/strict';
import {rm} from 'node:fs/promises';
import path from 'node:path';
import {pathToFileURL} from 'node:url';
import {config, settings} from './config.mjs';
import {startServer} from './server.mjs';
import {FakeGitHub, FakeRunner, pr, result, temporary} from './test-helpers.mjs';

const [playwrightPath, tempParent] = process.argv.slice(2);
if (!playwrightPath || !tempParent) throw new Error('Pass an installed Playwright module and an existing private temp directory.');
process.env.RQ_TEST_TMP = tempParent;
const {chromium} = await import(pathToFileURL(path.resolve(playwrightPath)).href);
const directory = await temporary();
const options = config({RQ_OWNER: 'ExampleOrg', RQ_STATE_DIR: directory, RQ_CLONE_ROOT: directory, RQ_PORT: '0'});
const malicious = '</script><img src=x onerror="window.injected=true">';
let instant = new Date(2026, 9, 22, 9);
const clock = () => new Date(instant);
const advance = minutes => { instant = new Date(instant.getTime() + minutes * 60000); };
const github = new FakeGitHub([pr(1), pr(2, {draft: true, reason: 'draft'}), pr(3, {hold: true, reason: 'on hold'}),
    pr(4, {ci: 'FAILING', reason: 'CI failing'}), pr(5, {title: malicious})], clock);
const runner = new FakeRunner();
let app;
let browser;

try {
    app = await startServer(options, {github, runner});
    app.store.clock = clock;
    await app.queue.refresh(undefined, false);
    const saved = app.store.enqueue(pr(5, {head: 'c'.repeat(40)}), settings()).job;
    app.store.save({...saved, state: 'completed', report: `## Finding\n\n${malicious}`, result: {
        ...result, report: `## Finding\n\n${malicious}`, findings: ['src/example.js:12 - Example finding'], reviewedAt: new Date().toISOString(),
    }});
    browser = await chromium.launch({channel: 'chrome', headless: true});
    const page = await browser.newPage({viewport: {width: 1280, height: 1000}});
    const errors = [];
    page.on('pageerror', error => errors.push(error.message));
    const card = number => page.locator(`[data-pr-key="${pr(number).key}"]`);
    await page.goto(app.registration.url);
    await page.getByText('Connected · updates automatically', {exact: true}).waitFor();
    assert.equal(await page.locator('.card').count(), 5);
    assert.equal(await card(2).getByText('Draft', {exact: true}).count(), 1);
    assert.equal(await card(3).getByText('HOLD', {exact: true}).count(), 1);
    assert.ok((await card(4).textContent()).includes('CI failing'));
    assert.equal(await card(5).getByText('Outdated review', {exact: true}).count(), 1);
    await card(5).locator('details > summary').click();
    await card(5).locator('.report h2').waitFor();
    assert.equal(await card(5).locator('.report img').count(), 0);
    assert.equal(await page.evaluate(() => window.injected), undefined);
    assert.equal(await card(5).locator('.findings a').getAttribute('href'), `https://github.com/ExampleOrg/ExampleRepo/blob/${'c'.repeat(40)}/src/example.js#L12`);

    let release;
    runner.gate = new Promise(resolve => { release = resolve; });
    github.prs.push(pr(6), pr(8, {author: 'EXAMPLE-REVIEWER', churn: 0}));
    await page.locator('#review-limit').fill('1');
    await page.locator('#fetch-review').click();
    await page.waitForFunction(() => document.querySelectorAll('.card').length === 7);
    await card(1).getByText('reviewing', {exact: true}).waitFor();
    assert.equal(runner.calls.length, 1);
    assert.equal(await page.locator('.pr-section[data-section="reviews"] .card').count(), 6);
    assert.equal(await page.locator('.pr-section[data-section="authored"] .card').count(), 1);
    assert.equal(await card(8).locator('.review-button').count(), 0);
    assert.equal(await card(8).locator('input[type=checkbox]').count(), 0);
    assert.equal(await card(8).getByRole('link', {name: 'Open PR ↗'}).count(), 1);
    assert.ok((await page.locator('#run-summary').textContent()).includes('6 to review · 0 handled today · 1 authored by you'));
    await page.locator('#status').selectOption('AUTHORED');
    assert.equal(await page.locator('.card:visible').count(), 1);
    assert.equal(await page.locator('.pr-section[data-section="reviews"]').isVisible(), false);
    await page.locator('#status').selectOption('all');
    assert.equal(await card(1).locator('.review-button').isDisabled(), true);
    assert.equal(await card(1).getByRole('button', {name: 'Cancel', exact: true}).count(), 1);
    release();
    await card(1).getByText('No blockers found', {exact: true}).waitFor();
    await page.waitForFunction(() => !document.querySelector('[data-pr-key="ExampleOrg/ExampleRepo#1"] .review-button').disabled);
    await card(1).locator('input[type=checkbox]').check();
    await page.locator('.pr-section[data-section="handled"] [data-pr-key="ExampleOrg/ExampleRepo#1"]').waitFor();
    await page.reload();
    assert.equal(await card(1).locator('input[type=checkbox]').isChecked(), true);
    assert.equal(await page.locator('.pr-section[data-section="handled"] .card').count(), 1);
    await card(1).getByRole('button', {name: 'Re-review', exact: true}).click();
    await page.waitForFunction(() => !document.querySelector('[data-pr-key="ExampleOrg/ExampleRepo#1"] input').checked);
    assert.equal(runner.calls.length, 2);

    page.once('dialog', dialog => dialog.dismiss());
    await card(2).getByRole('button', {name: 'Review anyway', exact: true}).click();
    assert.equal(runner.calls.length, 2);
    page.once('dialog', dialog => dialog.accept());
    await card(2).getByRole('button', {name: 'Review anyway', exact: true}).click();
    await card(2).getByText('No blockers found', {exact: true}).waitFor();
    assert.equal(runner.calls.length, 3);
    assert.equal(await card(2).getByText('Draft', {exact: true}).count(), 1, 'Review eligibility must remain separate from findings');

    github.prs[0] = pr(1, {head: 'd'.repeat(40)});
    github.prs.push(pr(7, {
        myReview: 'CHANGES_REQUESTED', myReviewAt: clock().toISOString(), myReviewCommit: 'a'.repeat(40),
        reason: 'you requested changes; waiting on author',
    }));
    await page.locator('#fetch-only').click();
    await page.waitForFunction(() => document.querySelectorAll('.card').length === 8);
    assert.equal(await card(1).getByText('Outdated review', {exact: true}).count(), 1);
    const waitingForUpdate = card(7).getByText('Reviewed - waiting for update', {exact: true});
    assert.equal(await waitingForUpdate.isVisible(), true);
    assert.equal(runner.calls.length, 3, 'Fetch only must not start model work');
    runner.error = 'Example provider failure';
    await card(1).getByRole('button', {name: 'Re-review', exact: true}).click();
    await card(1).getByText('Review failed: Example provider failure', {exact: true}).waitFor();

    await page.locator('#status').selectOption('waiting');
    assert.equal(await page.locator('.card:visible').count(), 4);
    await page.locator('#status').selectOption('all');
    await page.locator('#search').fill('Example change 7');
    assert.equal(await page.locator('.card:visible').count(), 1);
    await page.locator('#search').fill('');
    await card(7).locator('.collapse-toggle').click();
    await page.reload();
    assert.equal(await card(7).locator('.collapse-toggle').getAttribute('aria-expanded'), 'false');

    const paidCalls = runner.calls.length;
    advance(1);
    github.prs = github.prs.map(item => item.number === 6 ? {...item, myReview: 'COMMENTED', myReviewAt: clock().toISOString(), myReviewCommit: item.head} : item);
    Object.assign(github.prs.find(item => item.number === 7), {head: 'e'.repeat(40), reason: ''});
    github.prs.push(pr(9));
    await page.locator('#fetch-only').click();
    await page.locator('.pr-section[data-section="handled"] [data-pr-key="ExampleOrg/ExampleRepo#6"]').waitFor();
    assert.equal(await card(6).locator('input[type=checkbox]').isChecked(), true);
    assert.equal(await waitingForUpdate.count(), 0, 'The waiting label must clear after a new commit');
    assert.equal(await card(7).getByRole('button', {name: 'Review', exact: true}).isEnabled(), true);
    assert.equal(await page.locator('#handled-count').textContent(), '1');
    assert.equal(await page.locator('.pr-section[data-section="reviews"] [data-pr-key="ExampleOrg/ExampleRepo#9"]').count(), 1);
    assert.equal(runner.calls.length, paidCalls, 'Discovering GitHub reviews must not run an AI review');
    await card(6).locator('input[type=checkbox]').uncheck();
    await page.locator('.pr-section[data-section="reviews"] [data-pr-key="ExampleOrg/ExampleRepo#6"]').waitFor();
    const unchangedFetch = page.waitForResponse(response => response.url().endsWith('/api/refresh'));
    await page.locator('#fetch-only').click();
    await unchangedFetch;
    assert.equal(await card(6).locator('input[type=checkbox]').isChecked(), false, 'Manual undo must survive another fetch');
    advance(1);
    github.prs.find(item => item.number === 6).myReviewAt = clock().toISOString();
    await page.locator('#fetch-only').click();
    await page.locator('.pr-section[data-section="handled"] [data-pr-key="ExampleOrg/ExampleRepo#6"]').waitFor();
    advance(1);
    const merged = github.prs.find(item => item.number === 6);
    github.details.set(merged.url, {...merged, state: 'MERGED', base: 'c'.repeat(40)});
    github.prs = github.prs.filter(item => item.number !== 6);
    await page.locator('#fetch-only').click();
    await card(6).getByText('merged', {exact: true}).waitFor();
    assert.equal(await card(6).getByText("Saved from today's queue", {exact: true}).count(), 1);
    assert.equal(await page.locator('.pr-section[data-section="handled"] .card').count(), 1);
    assert.equal(await page.locator('.card').count(), 9, 'Merged handled PRs remain in today’s checklist');

    github.error = 'Example GitHub outage';
    await page.locator('#fetch-only').click();
    await page.getByRole('alert').filter({hasText: 'Example GitHub outage'}).waitFor();
    assert.equal(await page.locator('.card').count(), 9);

    const port = app.server.address().port;
    const oldInstance = app.registration.instance;
    await app.close();
    app = await startServer({...options, port}, {github, runner});
    app.store.clock = clock;
    await page.waitForFunction(previous => {
        const data = JSON.parse(document.querySelector('#snapshot').textContent);
        return data.serverInstance !== previous;
    }, oldInstance, {timeout: 15000});
    assert.equal(await page.locator('.card').count(), 9, 'Server restart must retain saved PRs and results');
    assert.equal(await page.locator('.pr-section[data-section="authored"] .card').count(), 1);
    assert.equal(await page.locator('.pr-section[data-section="handled"] .card').count(), 1);
    assert.equal(await card(2).getByText('No blockers found', {exact: true}).count(), 1);
    github.error = '';
    advance(24 * 60);
    const nextDay = page.waitForResponse(response => response.url().endsWith('/api/refresh'));
    await page.locator('#fetch-only').click();
    await nextDay;
    await page.waitForFunction(() => document.getElementById('handled-count').textContent === '0' && document.querySelectorAll('.card').length === 8);
    assert.equal(await card(6).count(), 0, 'Yesterday’s merged PR must not remain in the new daily queue');
    assert.equal(runner.calls.length, paidCalls);
    assert.deepEqual(errors, []);
    console.log('Dashboard browser tests passed: fetch, queue, re-review, overrides, live updates, stale results, persistence, failures, and safe rendering.');
} finally {
    if (browser) await browser.close();
    if (app) await app.close();
    await rm(directory, {recursive: true, force: true});
}
