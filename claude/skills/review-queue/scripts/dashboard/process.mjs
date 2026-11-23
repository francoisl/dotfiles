import {execFile} from 'node:child_process';
import {promisify} from 'node:util';

const execute = promisify(execFile);

export async function command(file, args, options = {}) {
    try {
        const {stdout} = await execute(file, args, {
            encoding: 'utf8', maxBuffer: 32 * 1024 * 1024, timeout: 180000,
            ...options,
            env: {...process.env, GIT_TERMINAL_PROMPT: '0', GH_PROMPT_DISABLED: '1', ...options.env},
        });
        return stdout;
    } catch (error) {
        if (options.signal?.aborted) throw options.signal.reason;
        throw new Error(`${pathLabel(file)} failed: ${(error.stderr || error.message).trim().slice(0, 2000)}`, {cause: error});
    }
}

function pathLabel(file) {
    return file.split('/').at(-1);
}
