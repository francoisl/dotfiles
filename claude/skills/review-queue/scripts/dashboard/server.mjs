import http from 'node:http';
import {randomBytes, randomUUID} from 'node:crypto';
import {open, readFile, rename, unlink, writeFile} from 'node:fs/promises';
import path from 'node:path';
import {pathToFileURL} from 'node:url';
import {config, privateDirectory, scripts, settings} from './config.mjs';
import {Store} from './store.mjs';
import {GitHub} from './github.mjs';
import {OpenCodeRunner} from './opencode.mjs';
import {ReviewQueue} from './queue.mjs';

export function alive(pid) {
    if (!Number.isInteger(pid) || pid < 1) return false;
    try { process.kill(pid, 0); return true; } catch (error) { return error.code === 'EPERM'; }
}

async function singleton(directory) {
    const filename = path.join(directory, 'server.lock');
    try {
        const lock = await open(filename, 'wx', 0o600);
        await lock.writeFile(JSON.stringify({pid: process.pid}));
        await lock.close();
        return () => unlink(filename);
    } catch (error) {
        if (error.code !== 'EEXIST') throw error;
        const lock = JSON.parse(await readFile(filename, 'utf8'));
        if (alive(lock.pid)) throw new Error('The dashboard server is already running.');
        await unlink(filename);
        return singleton(directory);
    }
}

async function body(request) {
    if (request.headers['content-type'] !== 'application/json') throw new Error('Expected application/json.');
    const chunks = [];
    let size = 0;
    for await (const chunk of request) {
        size += chunk.length;
        if (size > 16384) throw new Error('Request body is too large.');
        chunks.push(chunk);
    }
    const value = JSON.parse(Buffer.concat(chunks).toString());
    if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('Expected a JSON object.');
    return value;
}

export async function startServer(input = config(), dependencies = {}) {
    process.umask(0o077);
    const stateDir = await privateDirectory(input.stateDir);
    const options = {...input, stateDir};
    const unlock = await singleton(stateDir);
    const store = dependencies.store || new Store(stateDir);
    const queue = dependencies.queue || new ReviewQueue(options, store,
        dependencies.github || new GitHub(options), dependencies.runner || new OpenCodeRunner(options));
    const instance = randomUUID();
    const token = randomBytes(32).toString('hex');
    const clients = new Set();
    let origin;
    let closing;
    let registrationWritten = false;

    const sendState = () => {
        const data = `event: state\ndata: ${JSON.stringify({...queue.snapshot(), serverInstance: instance})}\n\n`;
        for (const client of clients) client.write(data);
    };
    queue.on('change', sendState);
    const heartbeat = setInterval(() => { for (const client of clients) client.write(': keepalive\n\n'); }, 15000);
    heartbeat.unref();

    const server = http.createServer(async (request, response) => {
        response.setHeader('Cache-Control', 'no-store');
        response.setHeader('X-Content-Type-Options', 'nosniff');
        response.setHeader('Referrer-Policy', 'no-referrer');
        response.setHeader('Cross-Origin-Resource-Policy', 'same-origin');
        const json = (status, data) => {
            response.writeHead(status, {'Content-Type': 'application/json; charset=utf-8'});
            response.end(JSON.stringify(data));
        };
        // Host validation blocks DNS rebinding. Origin + an unpredictable custom
        // header block cross-site POSTs, including requests from another local app.
        if (request.headers.host !== new URL(origin).host || (request.headers.origin && request.headers.origin !== origin)) {
            json(403, {error: 'This dashboard accepts same-origin localhost requests only.'});
            return;
        }
        try {
            const url = new URL(request.url, origin);
            const route = url.pathname;
            if (request.method === 'GET' && route === '/api/health') return json(200, {app: 'review-queue', instance});
            if (request.method === 'GET' && route === '/') {
                const template = await readFile(path.join(scripts, 'report.html'), 'utf8');
                const nonce = randomBytes(24).toString('base64');
                const snapshot = JSON.stringify({...queue.snapshot(), csrfToken: token, serverInstance: instance}).replace(/[<>&]/g,
                    character => `\\u${character.charCodeAt(0).toString(16).padStart(4, '0')}`);
                // A replacer function keeps `$`-patterns in review text literal.
                const html = template.replace('__REVIEW_SNAPSHOT__', () => snapshot).replaceAll('<script', `<script nonce="${nonce}"`);
                response.writeHead(200, {
                    'Content-Type': 'text/html; charset=utf-8',
                    'Content-Security-Policy': `default-src 'none'; script-src 'nonce-${nonce}'; style-src 'unsafe-inline'; connect-src 'self'; base-uri 'none'; frame-ancestors 'none'; form-action 'none'`,
                });
                return response.end(html);
            }
            if (request.method === 'GET' && route === '/api/state') return json(200, queue.snapshot());
            if (request.method === 'GET' && route === '/api/events') {
                response.writeHead(200, {'Content-Type': 'text/event-stream', Connection: 'keep-alive'});
                response.write(`event: state\ndata: ${JSON.stringify({...queue.snapshot(), serverInstance: instance})}\n\n`);
                clients.add(response);
                request.on('close', () => clients.delete(response));
                return;
            }
            const report = route.match(/^\/api\/reviews\/([a-f0-9-]{36})\/report$/);
            if (request.method === 'GET' && report) {
                const job = store.job(report[1]);
                if (!job?.report && !job?.result?.report) return json(404, {error: 'No saved report.'});
                response.writeHead(200, {'Content-Type': 'text/plain; charset=utf-8'});
                return response.end(job.result?.report || job.report);
            }
            if (request.method !== 'POST') return json(404, {error: 'Not found.'});
            if (request.headers.origin !== origin || request.headers['x-review-queue-token'] !== token) {
                return json(403, {error: 'Missing dashboard authorization. Reload the dashboard.'});
            }
            const input = await body(request);
            if (route === '/api/refresh') {
                return json(200, await queue.refresh(settings({...store.options(), ...input.settings}), input.review !== false));
            }
            if (route === '/api/settings') {
                store.options(settings({...store.options(), ...input}));
                queue.changed();
                return json(200, {ok: true});
            }
            if (route === '/api/review') {
                if (typeof input.key !== 'string' || typeof input.force !== 'boolean') throw new Error('Invalid review request.');
                return json(200, await queue.review(input.key, input.force));
            }
            if (route === '/api/cancel') {
                await queue.cancel(input.id);
                return json(200, {ok: true});
            }
            if (route === '/api/handled') {
                const pr = queue.snapshot().prs.find(pr => pr.key === input.key);
                if (!pr || pr.id !== input.id || typeof input.handled !== 'boolean') throw new Error('This review changed. Reload before marking it handled.');
                store.handled(pr.key, input.handled ? pr.id : null);
                queue.changed();
                return json(200, {ok: true});
            }
            if (route === '/api/stop') {
                json(200, {ok: true});
                setImmediate(() => close());
                return;
            }
            json(404, {error: 'Not found.'});
        } catch (error) {
            if (!response.headersSent) json(400, {error: error.message});
            else response.end();
        }
    });
    server.requestTimeout = 660000;
    server.headersTimeout = 30000;

    async function close() {
        if (closing) return closing;
        closing = (async () => {
            clearInterval(heartbeat);
            queue.off('change', sendState);
            for (const client of clients) client.end();
            const closed = new Promise(resolve => server.close(resolve));
            server.closeIdleConnections();
            await queue.stop();
            await closed;
            if (registrationWritten) await unlink(path.join(stateDir, 'server.json')).catch(() => {});
            store.close();
            await unlock();
        })();
        return closing;
    }

    try {
        await new Promise((resolve, reject) => {
            server.once('error', reject);
            server.listen(options.port, '127.0.0.1', resolve);
        });
        origin = `http://127.0.0.1:${server.address().port}`;
        const registration = {url: origin, instance, token, pid: process.pid};
        const temp = path.join(stateDir, 'server.json.new');
        await writeFile(temp, JSON.stringify(registration), {mode: 0o600});
        await rename(temp, path.join(stateDir, 'server.json'));
        registrationWritten = true;
        queue.pump();
        return {server, queue, store, registration, close};
    } catch (error) {
        await close();
        throw error;
    }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
    try {
        const app = await startServer();
        console.log(`Review queue: ${app.registration.url}`);
        process.once('SIGTERM', () => app.close().catch(error => { console.error(error.message); process.exitCode = 1; }));
        process.once('SIGINT', () => app.close().catch(error => { console.error(error.message); process.exitCode = 1; }));
    } catch (error) {
        console.error(error.message);
        process.exitCode = 1;
    }
}
