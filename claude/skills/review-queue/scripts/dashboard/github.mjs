import path from 'node:path';
import {command} from './process.mjs';
import {scripts, namePattern} from './config.mjs';

export function identity(url, owner) {
    const parsed = new URL(url);
    const parts = parsed.pathname.split('/');
    if (parsed.origin !== 'https://github.com' || parts.length !== 5 || parts[1].toLowerCase() !== owner.toLowerCase()
        || !namePattern.test(parts[2]) || parts[3] !== 'pull' || !/^[1-9]\d*$/.test(parts[4]) || parsed.search || parsed.hash) {
        throw new Error('Unexpected GitHub PR URL.');
    }
    return {key: `${owner}/${parts[2]}#${parts[4]}`, repo: parts[2], number: Number(parts[4]), url};
}

export class GitHub {
    constructor(config, run = command) {
        this.config = config;
        this.run = run;
    }

    async fetch(url, signal) {
        if (url) identity(url, this.config.owner);
        const output = await this.run(this.config.python, ['-B', path.join(scripts, 'fetch-queue.py'), '--limit', '0',
            ...(url ? ['--pr-url', url] : ['--include-assigned'])], {
            timeout: 600000,
            signal,
            env: {RQ_OWNER: this.config.owner, RQ_CLONE_ROOT: this.config.cloneRoot},
        });
        const queue = JSON.parse(output);
        const prs = ['review', 'deferred', 'skipped', 'errors'].flatMap(bucket => queue[bucket].map(item => ({
            ...item, ...identity(item.url, this.config.owner), metadataError: item._error || '',
            ...(typeof item.author === 'string' ? {authoredByMe: item.author.toLowerCase() === queue.me.toLowerCase()} : {}),
        })));
        return {prs, login: queue.me, capturedAt: queue.captured_at};
    }
}
