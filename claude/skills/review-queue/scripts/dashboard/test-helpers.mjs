import {mkdtemp, rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {setTimeout as delay} from 'node:timers/promises';
import {config} from './config.mjs';
import {Store, now} from './store.mjs';
import {ReviewQueue} from './queue.mjs';

export const report = '## Review\n\nNo blocking issues found in the changed code.';
export const result = {verdict: 'READY_TO_MERGE', blocking: 0, total: 0, summary: 'No blocking issues found.', findings: [], report};

export function pr(number, extra = {}) {
    return {
        key: `ExampleOrg/ExampleRepo#${number}`, repo: 'ExampleRepo', number,
        url: `https://github.com/ExampleOrg/ExampleRepo/pull/${number}`, title: `Example change ${number}`,
        author: 'example-user', head: 'a'.repeat(40), base: 'b'.repeat(40), baseRef: 'main',
        ci: 'PASSING', state: 'OPEN', draft: false, hold: false, churn: number * 10,
        additions: 8, deletions: 4, files: 2, metadataError: '', ...extra,
    };
}

export class FakeGitHub {
    constructor(prs = [], clock = () => new Date()) {
        this.prs = prs;
        this.clock = clock;
        this.details = new Map(prs.map(pr => [pr.url, pr]));
        this.detailErrors = new Map();
        this.login = 'example-reviewer';
        this.calls = [];
    }
    async fetch(url) {
        this.calls.push(url || 'queue');
        if (this.error) throw new Error(this.error);
        if (url && this.detailErrors.has(url)) throw new Error(this.detailErrors.get(url));
        const login = this.login;
        for (const pr of this.prs) if (!pr.metadataError) this.details.set(pr.url, pr);
        const prs = (url ? [this.details.get(url)].filter(Boolean) : this.prs).map(pr => ({
            ...pr, ...(pr.author ? {authoredByMe: pr.author.toLowerCase() === login.toLowerCase()} : {}),
        }));
        return structuredClone({prs, login, capturedAt: this.clock().toISOString()});
    }
}

export class FakeRunner {
    constructor() { this.calls = []; this.active = 0; this.maxActive = 0; this.cleaned = []; }
    async review(job, update, signal) {
        this.calls.push({id: job.id, resumed: Boolean(job.sessionId), head: job.pr.head});
        update({sessionId: job.sessionId || `ses_${job.id.replaceAll('-', '')}`, stage: 'reviewing'});
        this.active++;
        this.maxActive = Math.max(this.maxActive, this.active);
        try {
            if (this.gate) await Promise.race([this.gate, new Promise((_, reject) => {
                if (signal.aborted) reject(signal.reason);
                else signal.addEventListener('abort', () => reject(signal.reason), {once: true});
            })]);
            if (this.error) throw new Error(this.error);
            update({report: this.report || report});
            return {...result, ...(this.result || {}), report: this.report || report, reviewedAt: now()};
        } finally { this.active--; }
    }
    async interrupt() {}
    async cleanup(job) { this.cleaned.push(job.id); }
}

export async function temporary() {
    return mkdtemp(path.join(process.env.RQ_TEST_TMP || process.env.TMPDIR || tmpdir(), 'review-queue-test-'));
}

export async function waitFor(predicate, message = 'Timed out waiting for the test review') {
    for (let count = 0; count < 400; count++) {
        if (predicate()) return;
        await delay(5);
    }
    throw new Error(message);
}

export async function fixture(t, prs = [], overrides = {}) {
    const directory = await temporary();
    const options = {...config({RQ_OWNER: 'ExampleOrg', RQ_STATE_DIR: directory, RQ_CLONE_ROOT: directory, RQ_PORT: '0'}), ...overrides};
    const store = new Store(directory, overrides.clock);
    const github = new FakeGitHub(prs, overrides.clock);
    const runner = new FakeRunner();
    const queue = new ReviewQueue(options, store, github, runner);
    t.after(async () => {
        await queue.stop();
        store.close();
        await rm(directory, {recursive: true, force: true});
    });
    return {directory, options, store, github, runner, queue};
}
