#!/usr/bin/env node
import {spawn} from 'node:child_process';
import {open, readFile, realpath} from 'node:fs/promises';
import path from 'node:path';
import {setTimeout as delay} from 'node:timers/promises';
import {fileURLToPath} from 'node:url';
import {config, privateDirectory, settings} from './config.mjs';

export function parseArgs(args) {
    const result = {action: 'start', open: true, fetch: true, review: true, settings: {}};
    if (args[0] && !args[0].startsWith('-')) result.action = args.shift();
    if (!['start', 'open', 'status', 'stop'].includes(result.action)) throw new Error('Use start, open, status, or stop.');
    for (let index = 0; index < args.length; index++) {
        const arg = args[index];
        if (arg === '--no-open') result.open = false;
        else if (arg === '--no-fetch') result.fetch = false;
        else if (arg === '--no-review') result.review = false;
        else if (['--limit', '--level', '--review-skill', '--repo'].includes(arg)) {
            if (!args[index + 1] || args[index + 1].startsWith('--')) throw new Error(`${arg} needs a value.`);
            result.settings[{'--review-skill': 'skill'}[arg] || arg.slice(2)] = args[++index];
        } else throw new Error(`Unknown argument: ${arg}`);
    }
    settings(result.settings);
    return result;
}

export async function registered(directory) {
    try {
        const entry = JSON.parse(await readFile(path.join(directory, 'server.json'), 'utf8'));
        const url = new URL(entry.url);
        if (url.protocol !== 'http:' || url.hostname !== '127.0.0.1' || url.pathname !== '/' || url.username || url.password || url.search || url.hash) return null;
        const response = await fetch(new URL('/api/health', entry.url), {signal: AbortSignal.timeout(2000)});
        const health = await response.json();
        return response.ok && health.app === 'review-queue' && health.instance === entry.instance ? entry : null;
    } catch { return null; }
}

export async function post(entry, route, data) {
    const response = await fetch(new URL(route, entry.url), {
        method: 'POST', signal: AbortSignal.timeout(660000),
        headers: {'Content-Type': 'application/json', Origin: entry.url, 'X-Review-Queue-Token': entry.token},
        body: JSON.stringify(data),
    });
    const value = await response.json();
    if (!response.ok) throw new Error(value.error || 'Dashboard request failed.');
    return value;
}

export async function main(args = process.argv.slice(2)) {
    process.umask(0o077);
    const flags = parseArgs([...args]);
    const options = config();
    options.stateDir = await privateDirectory(options.stateDir);
    let entry = await registered(options.stateDir);
    if (flags.action === 'status') {
        console.log(entry ? `Dashboard: ${entry.url}` : 'The dashboard is not running.');
        return;
    }
    if (flags.action === 'stop') {
        if (entry) await post(entry, '/api/stop', {});
        console.log(entry ? 'Dashboard stopped. Saved results remain on disk.' : 'The dashboard is not running.');
        return;
    }
    if (!entry) {
        const log = await open(path.join(options.stateDir, 'server.log'), 'a', 0o600);
        const child = spawn(process.execPath, [path.join(import.meta.dirname, 'server.mjs')], {
            detached: true, stdio: ['ignore', log.fd, log.fd],
            env: {...process.env, RQ_STATE_DIR: options.stateDir},
            cwd: options.stateDir,
        });
        child.unref();
        await log.close();
        for (let attempt = 0; attempt < 60 && !entry; attempt++) {
            await delay(250);
            entry = await registered(options.stateDir);
        }
        if (!entry) throw new Error(`The dashboard did not start. Check ${path.join(options.stateDir, 'server.log')}.`);
    }
    console.log(`Dashboard: ${entry.url}`);
    if (flags.open) {
        const file = process.platform === 'darwin' ? 'open' : 'xdg-open';
        const child = spawn(file, [entry.url], {stdio: 'ignore'});
        child.on('error', () => console.error(`Open ${entry.url} in your browser.`));
        child.unref();
    }
    if (flags.fetch || Object.keys(flags.settings).length) {
        if (flags.fetch) {
            const result = await post(entry, '/api/refresh', {review: flags.review, settings: flags.settings});
            console.log(`${result.total} tracked PRs · ${result.added} reviews queued`);
        } else await post(entry, '/api/settings', flags.settings);
    }
}

if (process.argv[1] && await realpath(process.argv[1]) === fileURLToPath(import.meta.url)) {
    main().catch(error => { console.error(error.message); process.exitCode = 1; });
}
