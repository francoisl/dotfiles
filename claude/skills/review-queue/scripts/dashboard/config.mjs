import {chmod, mkdir, realpath, stat} from 'node:fs/promises';
import {homedir} from 'node:os';
import path from 'node:path';

export const scripts = path.resolve(import.meta.dirname, '..');
export const namePattern = /^[A-Za-z0-9_.-]+$/;
export const skillPattern = /^[A-Za-z0-9][A-Za-z0-9_:-]*$/;

export function integer(value, fallback, min, max) {
    const number = value === undefined ? fallback : Number(value);
    if (!Number.isInteger(number) || number < min || number > max) throw new Error(`Expected an integer from ${min} to ${max}.`);
    return number;
}

export function config(env = process.env) {
    const owner = env.RQ_OWNER || 'Expensify';
    if (!namePattern.test(owner)) throw new Error('Invalid RQ_OWNER.');
    return {
        owner,
        cloneRoot: path.resolve(env.RQ_CLONE_ROOT || path.join(homedir(), 'Expensidev')),
        stateDir: path.resolve(env.RQ_STATE_DIR || path.join(env.XDG_DATA_HOME || path.join(homedir(), '.local/share'), 'review-queue/dashboard')),
        port: integer(env.RQ_PORT, 43129, 0, 65535),
        jobs: integer(env.RQ_JOBS, 3, 1, 10),
        timeout: integer(env.RQ_TIMEOUT, 1200, 10, 86400) * 1000,
        opencode: env.RQ_OPENCODE || 'opencode',
        python: env.RQ_PYTHON || 'python3',
    };
}

export async function privateDirectory(directory) {
    // Resolve symlinks before checking ancestors: a harmless-looking state path
    // must not redirect generated private data into a public checkout.
    let existing = directory;
    const missing = [];
    while (true) {
        try {
            existing = await realpath(existing);
            break;
        } catch (error) {
            if (error.code !== 'ENOENT') throw error;
            missing.unshift(path.basename(existing));
            existing = path.dirname(existing);
        }
    }
    for (let ancestor = existing; ; ancestor = path.dirname(ancestor)) {
        try {
            await stat(path.join(ancestor, '.git'));
            throw new Error('RQ_STATE_DIR must be outside every Git checkout. Private PR data must not enter dotfiles.');
        } catch (error) {
            if (error.code !== 'ENOENT') throw error;
        }
        if (path.dirname(ancestor) === ancestor) break;
    }
    const resolved = path.join(existing, ...missing);
    await mkdir(resolved, {recursive: true, mode: 0o700});
    await chmod(resolved, 0o700);
    return resolved;
}

export function settings(input = {}) {
    const skill = String(input.skill || 'review').replace(/^\//, '');
    const level = input.level || 'medium';
    const repo = input.repo || '';
    if (!skillPattern.test(skill)) throw new Error('Invalid review skill.');
    if (!['low', 'medium', 'high', 'max'].includes(level)) throw new Error('Invalid review level.');
    if (repo && !namePattern.test(repo)) throw new Error('Invalid repository filter.');
    return {skill, level, repo, limit: integer(input.limit, 6, 0, 100)};
}
