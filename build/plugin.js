/** Build a portable source bundle using an allowlist; never copy user data. */
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { realpathSync } from 'node:fs';
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

export async function buildPlugin({ outputDir = path.join(root, 'dist') } = {}) {
    // outputDir is a parent directory. Only the specifically named generated
    // plugin is ever replaced; unrelated files in that parent are untouched.
    const target = path.join(path.resolve(outputDir), 'js-knowledge-collector');
    const existing = await fs.lstat(target).catch(error => {
        if (error.code === 'ENOENT') return null;
        throw error;
    });
    if (existing) {
        try {
            if (!existing.isDirectory()) throw new Error('Target is not a directory');
            const manifest = JSON.parse(await fs.readFile(path.join(target, '.codex-plugin/plugin.json'), 'utf8'));
            if (manifest.name !== 'js-knowledge-collector') throw new Error('Unexpected manifest');
            await fs.access(path.join(target, 'runtime/package.json'));
        } catch (error) {
            throw new Error(`Refusing to replace an unrelated directory: ${target}`, { cause: error });
        }
    }
    await fs.rm(target, { recursive: true, force: true });
    await fs.cp(path.join(root, 'codex-plugin/js-knowledge-collector'), target, {
        recursive: true,
        filter: async source => {
            const stat = await fs.lstat(source);
            return !stat.isSymbolicLink() && (stat.isDirectory() || /\.(?:mjs|md|json)$/.test(source));
        },
    });
    for (const entry of ['README.md', 'MIGRATION.md', 'VIDEO-COLLECTION.md', 'config.example.json']) {
        await fs.copyFile(path.join(root, entry), path.join(target, entry));
    }
    const runtime = path.join(target, 'runtime');
    await fs.mkdir(runtime, { recursive: true });
    for (const entry of ['cli', 'mcp', 'prompts', 'src', 'build/build.js', 'package.json', 'package-lock.json']) {
        await fs.cp(path.join(root, entry), path.join(runtime, entry), {
            recursive: true,
            filter: async source => {
                const name = path.basename(source);
                if (name.startsWith('.') || ['data', 'work_dir', 'node_modules'].includes(name)) return false;
                const stat = await fs.lstat(source);
                if (stat.isSymbolicLink()) return false;
                if (stat.isDirectory()) return true;
                return !source.endsWith('.test.js') && /\.(?:js|mjs|json|html|css|md|txt)$/.test(source);
            },
        });
    }
    // The business scheduler belongs to the deployed source project, with its
    // machine component binding. The portable MCP plugin does not include it.
    const manifestPath = path.join(runtime, 'package.json');
    const manifest = JSON.parse(await fs.readFile(manifestPath, 'utf8'));
    delete manifest.scripts.longrun;
    await fs.writeFile(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`);
    return target;
}

let invokedDirectly = false;
try { invokedDirectly = !!process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url); } catch { /* Imported by an stdin/eval entrypoint. */ }
if (invokedDirectly) {
    const args = process.argv.slice(2);
    if (args.length && (args.length !== 2 || args[0] !== '--output-dir')) throw new Error('Usage: node build/plugin.js [--output-dir PARENT_DIR]');
    console.log(await buildPlugin({ outputDir: args[1] }));
}
