import {EventEmitter} from 'node:events';
import {randomUUID} from 'node:crypto';
import {now} from './store.mjs';

export function readiness(pr) {
    if (!pr.active) return 'No longer assigned or awaiting your review.';
    if (pr.authoredByMe) return 'You authored this PR; no review needed.';
    if (pr.metadataError) return 'Metadata fetch failed; refresh before reviewing.';
    if (pr.cloneAvailable === false) return 'No local clone is available for this repository.';
    if (pr.state && pr.state !== 'OPEN') return 'This PR is closed or merged.';
    if (!pr.head || !pr.base) return 'Commit metadata is unavailable; fetch PRs again.';
    return pr.reason || '';
}

export class ReviewQueue extends EventEmitter {
    constructor(config, store, github, runner) {
        super();
        Object.assign(this, {config, store, github, runner});
        this.syncing = false;
        this.refreshError = '';
        this.running = new Map();
        this.stopping = false;
        this.revision = randomUUID();
    }

    changed() {
        this.revision = randomUUID();
        this.emit('change');
    }

    snapshot() {
        const options = this.store.options();
        const prs = this.store.prs().map(pr => {
            const jobs = this.store.jobs(pr.key);
            const latest = jobs[0];
            const saved = jobs.find(job => job.result || job.report);
            const result = saved?.result;
            const current = Boolean(saved?.state === 'completed' && saved.pr.head === pr.head && saved.pr.base === pr.base);
            const id = `${pr.key}:${pr.head}:${pr.base}:${saved?.id || 'unreviewed'}`;
            const handled = !pr.authoredByMe && Boolean(pr.handled && (pr.handled.source === 'github'
                || pr.handled.signature === id || ['CLOSED', 'MERGED'].includes(pr.state)));
            if (!pr.active && !handled) return null;
            const reason = readiness(pr);
            return {
                ...pr, id, section: pr.authoredByMe ? 'authored' : handled ? 'handled' : 'reviews',
                status: result?.verdict || (saved?.report || latest?.state === 'failed' ? 'NEEDS_HUMAN' : pr.authoredByMe ? 'AUTHORED' : reason ? 'SKIPPED' : 'DEFERRED'),
                summary: result?.summary || (saved?.report ? 'The review could not be classified. Read the saved report.' : latest?.error || reason || 'Ready for a review.'),
                findings: result?.findings || [], report: result?.report || saved?.report || '',
                reportUrl: saved?.report || result?.report ? `/api/reviews/${saved.id}/report` : '',
                reviewedAt: result?.reviewedAt || saved?.finishedAt || '', head: saved?.pr.head || '',
                currentHead: pr.head || '', currentBase: pr.base || '', stale: Boolean(saved && !current),
                reason, eligible: !reason && !handled, handled,
                handledSource: handled ? pr.handled.source : '',
                handledAt: handled ? pr.handled.reviewedAt || pr.handled.at : '', retained: !pr.active,
                job: latest ? {
                    id: latest.id, state: latest.state, stage: latest.stage, error: latest.error,
                    sessionId: latest.sessionId || '', queuedAt: latest.queuedAt,
                    finishedAt: latest.finishedAt || '', cleanupError: latest.cleanupError || '',
                    skill: latest.options.skill, level: latest.options.level,
                } : null,
                blocking: result?.blocking ?? null, totalFindings: result?.total ?? null,
            };
        }).filter(Boolean);
        prs.sort((a, b) => Number(Boolean(a.authoredByMe)) - Number(Boolean(b.authoredByMe)) || Number(b.eligible) - Number(a.eligible)
            || (a.churn ?? Infinity) - (b.churn ?? Infinity) || a.key.localeCompare(b.key));
        return {
            live: true, revision: this.revision, batchId: 'live-dashboard', batchName: 'Live dashboard',
            generatedAt: now(), owner: this.config.owner, login: this.store.meta('login') || '',
            queueCapturedAt: this.store.meta('capturedAt') || '', totalAwaiting: prs.length,
            day: this.store.daily().day, dayBaselineAt: this.store.daily().baselineAt,
            syncing: this.syncing, refreshError: this.refreshError, settings: options,
            running: this.running.size, queued: this.store.jobs().filter(job => job.state === 'queued').length,
            prs,
        };
    }

    async refresh(options, review = true) {
        if (this.syncing) throw new Error('A GitHub refresh is already running.');
        this.syncing = true;
        this.refreshError = '';
        this.changed();
        try {
            const previous = this.store.prs().filter(pr => pr.active && !pr.authoredByMe);
            const daily = this.store.daily();
            const snapshot = await this.github.fetch();
            // Search only returns open PRs. Recheck missing tracked PRs so a
            // review followed by a quick merge still appears in today's history.
            if (daily.baselineAt && daily.login === snapshot.login.toLowerCase()) {
                const present = new Set(snapshot.prs.map(pr => pr.key));
                const missing = previous.filter(pr => !present.has(pr.key));
                for (let index = 0; index < missing.length; index += 4) {
                    const checked = await Promise.all(missing.slice(index, index + 4).map(async pr => {
                        try {
                            const result = await this.github.fetch(pr.url);
                            if (result.prs.length !== 1) throw new Error('Could not verify this PR after it left the GitHub search.');
                            return {...result.prs[0], inQueue: Boolean(result.prs[0].metadataError)};
                        } catch (error) {
                            return {...pr, metadataError: error.message, inQueue: true};
                        }
                    }));
                    snapshot.prs.push(...checked);
                }
            }
            this.store.sync(snapshot);
            if (options) this.store.options(options);
            let added = 0;
            const selected = this.store.options();
            if (review) {
                const handled = new Set(this.snapshot().prs.filter(pr => pr.handled).map(pr => pr.key));
                const ready = this.store.prs().filter(pr => !readiness(pr) && !handled.has(pr.key)
                    && (!selected.repo || pr.repo.toLowerCase() === selected.repo.toLowerCase()))
                    .sort((a, b) => a.churn - b.churn);
                for (const pr of ready) {
                    if (added >= selected.limit) break;
                    if (this.store.enqueue(pr, selected).added) added++;
                }
            }
            return {added, total: this.snapshot().prs.length};
        } catch (error) {
            this.refreshError = error.message;
            throw error;
        } finally {
            this.syncing = false;
            this.changed();
            this.pump();
        }
    }

    async review(key, force) {
        let pr = this.store.pr(key);
        if (!pr?.active) throw new Error('This PR is not in the current queue. Fetch PRs first.');
        const refreshed = await this.github.fetch(pr.url);
        if (refreshed.prs.length !== 1) throw new Error('Could not refresh this PR.');
        pr = this.store.updatePr(refreshed.prs[0]);
        const reason = readiness(pr);
        if (reason && (!force || pr.authoredByMe || pr.metadataError || !pr.head || !pr.base || pr.cloneAvailable === false
            || pr.state !== 'OPEN' || reason.startsWith('no local clone'))) {
            this.changed();
            throw new Error(reason);
        }
        const result = this.store.enqueue(pr, this.store.options(), true);
        if (result.added) {
            this.store.handled(pr.key, null);
            result.job.override = Boolean(force);
            result.job.manual = true;
            this.store.save(result.job);
        }
        this.changed();
        this.pump();
        return {added: result.added};
    }

    pump() {
        if (this.stopping) return;
        // Resume existing OpenCode sessions after a restart; never blindly submit
        // another paid review for a job that may still be running there.
        const jobs = this.store.jobs().filter(job => ['queued', 'running'].includes(job.state)).reverse();
        for (const job of jobs) {
            if (this.running.size >= this.config.jobs) break;
            if (this.running.has(job.id)) continue;
            const controller = new AbortController();
            this.running.set(job.id, controller);
            const work = this.perform(job, controller).finally(() => {
                this.running.delete(job.id);
                this.changed();
                this.pump();
            });
            controller.work = work;
        }
        this.changed();
    }

    async perform(job, controller) {
        const timeout = setTimeout(() => controller.abort(new Error('Review timed out. Retry explicitly.')), this.config.timeout);
        const update = patch => {
            Object.assign(job, patch);
            this.store.save(job);
            this.changed();
        };
        try {
            if (job.state === 'queued') {
                const refreshed = await this.github.fetch(job.pr.url, controller.signal);
                const pr = this.store.updatePr(refreshed.prs[0]);
                if (!job.manual && this.snapshot().prs.some(item => item.key === pr.key && item.handled)) {
                    update({state: 'skipped', stage: 'handled-today', finishedAt: now()});
                    return;
                }
                const reason = readiness(pr);
                if ((reason && !job.override) || pr.authoredByMe || pr.metadataError || pr.state !== 'OPEN') throw new Error(reason || 'PR metadata is unavailable.');
                if (pr.head !== job.pr.head || pr.base !== job.pr.base) throw new Error('The PR changed while queued. Fetch PRs to review the new version.');
            }
            update({state: 'running', startedAt: job.startedAt || now()});
            const result = await this.runner.review(job, update, controller.signal);
            update({state: 'completed', stage: 'completed', result, finishedAt: now()});
        } catch (error) {
            try { await this.runner.interrupt(job); } catch {}
            update({state: 'failed', stage: 'failed', error: error.message, finishedAt: now()});
        } finally {
            clearTimeout(timeout);
            try { await this.runner.cleanup(job); } catch (error) { update({cleanupError: error.message}); }
            if (!this.stopping) {
                try {
                    const refreshed = await this.github.fetch(job.pr.url);
                    this.store.updatePr(refreshed.prs[0]);
                } catch {}
            }
        }
    }

    async cancel(id) {
        const job = this.store.job(id);
        if (!job || !['queued', 'running'].includes(job.state)) throw new Error('This review is not active.');
        const controller = this.running.get(id);
        if (controller) controller.abort(new Error('Review cancelled.'));
        else this.store.save({...job, state: 'failed', stage: 'cancelled', error: 'Review cancelled.', finishedAt: now()});
        this.changed();
    }

    async stop() {
        this.stopping = true;
        for (const job of this.store.jobs()) {
            if (job.state === 'queued' && !this.running.has(job.id)) {
                this.store.save({...job, state: 'failed', stage: 'cancelled', error: 'Dashboard server stopped before this review started.', finishedAt: now()});
            }
        }
        for (const controller of this.running.values()) controller.abort(new Error('Dashboard server stopped. Retry explicitly.'));
        await Promise.allSettled([...this.running.values()].map(controller => controller.work));
    }
}
