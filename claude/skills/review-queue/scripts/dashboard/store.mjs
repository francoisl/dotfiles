import {DatabaseSync} from 'node:sqlite';
import {chmodSync, closeSync, openSync} from 'node:fs';
import {randomUUID} from 'node:crypto';
import path from 'node:path';
import {settings} from './config.mjs';

export const now = () => new Date().toISOString();
export const fingerprint = (pr, options) => JSON.stringify([pr.head, pr.base, options.skill, options.level]);
export const localDay = date => `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}-${String(date.getDate()).padStart(2, '0')}`;
const submittedReviewStates = new Set(['APPROVED', 'CHANGES_REQUESTED', 'COMMENTED']);

export class Store {
    constructor(directory, clock = () => new Date()) {
        this.clock = clock;
        const filename = path.join(directory, 'queue.sqlite');
        closeSync(openSync(filename, 'a', 0o600));
        chmodSync(filename, 0o600);
        this.db = new DatabaseSync(filename);
        this.db.exec(`
            PRAGMA journal_mode = WAL;
            CREATE TABLE IF NOT EXISTS metadata (key TEXT PRIMARY KEY, value TEXT NOT NULL);
            CREATE TABLE IF NOT EXISTS prs (key TEXT PRIMARY KEY, data TEXT NOT NULL, active INTEGER NOT NULL DEFAULT 1, handled TEXT);
            CREATE TABLE IF NOT EXISTS jobs (
                id TEXT PRIMARY KEY, pr TEXT NOT NULL, state TEXT NOT NULL, data TEXT NOT NULL
            );
            CREATE UNIQUE INDEX IF NOT EXISTS one_active_review ON jobs(pr) WHERE state IN ('queued', 'running');
        `);
        // When upgrading an existing dashboard, its last fetch from today is
        // already a valid baseline. Do not lose reviews submitted since then.
        const capturedAt = this.meta('capturedAt');
        const login = (this.meta('login') || '').toLowerCase();
        if (!this.meta('dailyReviews') && login && Number.isFinite(Date.parse(capturedAt))
            && localDay(new Date(capturedAt)) === localDay(this.clock())) {
            const seen = {};
            for (const row of this.db.prepare('SELECT key, data FROM prs WHERE active = 1').all()) {
                const pr = JSON.parse(row.data);
                seen[row.key] = {firstSeenAt: capturedAt,
                    reviewAt: Date.parse(pr.myReviewAt) <= Date.parse(capturedAt) ? pr.myReviewAt : ''};
            }
            this.meta('dailyReviews', {day: localDay(this.clock()), login, baselineAt: capturedAt, seen});
        }
    }

    meta(key, value) {
        if (value !== undefined) this.db.prepare('INSERT OR REPLACE INTO metadata VALUES (?, ?)').run(key, JSON.stringify(value));
        const row = this.db.prepare('SELECT value FROM metadata WHERE key = ?').get(key);
        return row ? JSON.parse(row.value) : undefined;
    }

    options(input) {
        if (input) this.meta('settings', settings(input));
        return this.meta('settings') || settings();
    }

    pr(key) {
        const row = this.db.prepare('SELECT * FROM prs WHERE key = ?').get(key);
        if (!row) return null;
        const pr = JSON.parse(row.data);
        const closed = ['CLOSED', 'MERGED'].includes(pr.state);
        let handled = null;
        try {
            const entry = JSON.parse(row.handled);
            if (entry?.day === localDay(this.clock()) && entry.login === (this.meta('login') || '').toLowerCase()
                && (closed || (entry.head === pr.head && entry.base === pr.base
                    && (!pr.reviewRequested || entry.reviewRequested)))) handled = entry;
        } catch {} // Legacy undated checkboxes are not carried into a daily queue.
        return {...pr, active: Boolean(row.active), handled};
    }

    prs() {
        return this.db.prepare(`SELECT key FROM prs WHERE active = 1 OR
            CASE WHEN json_valid(handled) THEN json_extract(handled, '$.day') = ? ELSE 0 END ORDER BY key`)
            .all(localDay(this.clock())).map(row => this.pr(row.key)).filter(pr => pr.active || pr.handled);
    }

    daily() {
        const day = localDay(this.clock());
        const login = (this.meta('login') || '').toLowerCase();
        const saved = this.meta('dailyReviews');
        return saved?.day === day && saved.login === login ? saved : {day, login, baselineAt: '', seen: {}};
    }

    resetChangedHandling(previous, pr) {
        if (['CLOSED', 'MERGED'].includes(pr.state)) return;
        if (previous && (previous.head !== pr.head || previous.base !== pr.base || ['CLOSED', 'MERGED'].includes(previous.state)
            || (!previous.reviewRequested && pr.reviewRequested))) {
            this.db.prepare('UPDATE prs SET handled = NULL WHERE key = ?').run(pr.key);
        }
    }

    updatePr(pr) {
        const previous = this.pr(pr.key);
        if (!previous) throw new Error('This PR is no longer in the saved queue. Fetch PRs first.');
        const next = pr.metadataError ? {...previous, ...pr, reason: 'Metadata fetch failed; refresh before reviewing.'} : pr;
        this.resetChangedHandling(previous, next);
        const {handled, active, ...data} = next;
        this.db.prepare('UPDATE prs SET data = ? WHERE key = ?').run(JSON.stringify(data), pr.key);
        return this.pr(pr.key);
    }

    observeReview(pr, daily, capturedAt) {
        if (pr.authoredByMe) return;
        const seen = daily.seen[pr.key];
        if (!seen) {
            daily.seen[pr.key] = {firstSeenAt: capturedAt, reviewAt: pr.myReviewAt || ''};
            return;
        }
        if (pr.metadataError) return;
        const time = Date.parse(pr.myReviewAt);
        if (!Number.isFinite(time) || time <= (Date.parse(seen.reviewAt) || 0)) return;
        if (time > Date.parse(seen.firstSeenAt) && time > (Date.parse(seen.unhandledAt) || 0) && submittedReviewStates.has(pr.myReview)) {
            // Retry uncertain data on the next fetch instead of consuming the
            // event. A review of an older commit must never hide a newer push.
            if (pr.reviewRequested || !/^[a-f0-9]{40}$/i.test(pr.myReviewCommit || '')) return;
            if (pr.myReviewCommit === pr.head && pr.base) {
                this.handled(pr.key, null, {source: 'github', reviewedAt: pr.myReviewAt});
            }
        }
        seen.reviewAt = pr.myReviewAt;
    }

    sync(snapshot) {
        this.db.exec('BEGIN IMMEDIATE');
        try {
            this.meta('login', snapshot.login);
            const daily = this.daily();
            const observedAt = this.clock().toISOString();
            if (!daily.baselineAt) {
                daily.baselineAt = observedAt;
                daily.seen = {};
            }
            this.db.exec('UPDATE prs SET active = 0');
            for (const incoming of snapshot.prs) {
                const old = this.pr(incoming.key);
                const pr = incoming.metadataError ? {...old, ...incoming, reason: 'Metadata fetch failed; refresh before reviewing.'} : incoming;
                this.resetChangedHandling(old, pr);
                const {handled, active, ...data} = pr;
                this.db.prepare(`INSERT INTO prs(key, data, active) VALUES (?, ?, ?)
                    ON CONFLICT(key) DO UPDATE SET data = excluded.data, active = excluded.active`)
                    .run(pr.key, JSON.stringify(data), Number(pr.inQueue !== false));
                this.observeReview(pr, daily, observedAt);
            }
            this.meta('dailyReviews', daily);
            this.meta('capturedAt', snapshot.capturedAt);
            this.db.exec('COMMIT');
        } catch (error) {
            this.db.exec('ROLLBACK');
            throw error;
        }
    }

    jobs(key) {
        return this.db.prepare(`SELECT data FROM jobs ${key ? 'WHERE pr = ?' : ''} ORDER BY rowid DESC`)
            .all(...(key ? [key] : [])).map(row => JSON.parse(row.data));
    }

    job(id) {
        const row = this.db.prepare('SELECT data FROM jobs WHERE id = ?').get(id);
        return row ? JSON.parse(row.data) : null;
    }

    save(job) {
        this.db.prepare(`INSERT INTO jobs VALUES (?, ?, ?, ?)
            ON CONFLICT(id) DO UPDATE SET state = excluded.state, data = excluded.data`)
            .run(job.id, job.pr.key, job.state, JSON.stringify(job));
        return job;
    }

    enqueue(pr, options, force = false) {
        const jobs = this.jobs(pr.key);
        const active = jobs.find(job => ['queued', 'running'].includes(job.state));
        if (active) return {job: active, added: false};
        const version = fingerprint(pr, options);
        // Refresh is cheap. Retrying a failed or completed review is an explicit,
        // potentially paid action, not a side effect of repeatedly fetching PRs.
        if (!force && jobs.some(job => job.fingerprint === version && (job.sessionId || job.state === 'completed'))) return {added: false};
        return {added: true, job: this.save({
            id: randomUUID(), pr, state: 'queued', stage: 'queued', options,
            fingerprint: version, queuedAt: now(), error: '', result: null,
        })};
    }

    handled(key, signature, details = {}) {
        const pr = this.pr(key);
        if (!pr) throw new Error('This PR is not in the saved queue.');
        const entry = signature === null && !details.source ? null : {
            source: 'manual', signature, ...details, day: localDay(this.clock()),
            login: (this.meta('login') || '').toLowerCase(), head: pr.head, base: pr.base,
            reviewRequested: Boolean(pr.reviewRequested), at: this.clock().toISOString(),
        };
        if (!entry) {
            const daily = this.daily();
            daily.seen[key] = {...(daily.seen[key] || {firstSeenAt: this.clock().toISOString(), reviewAt: pr.myReviewAt || ''}),
                unhandledAt: this.clock().toISOString()};
            this.meta('dailyReviews', daily);
        }
        this.db.prepare('UPDATE prs SET handled = ? WHERE key = ?').run(entry ? JSON.stringify(entry) : null, key);
    }

    close() {
        this.db.close();
    }
}
