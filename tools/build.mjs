// build.mjs - flatten the ES modules under src/ into distributable files.
//
// Two outputs, because the decoder can run off the main thread and a worker needs its own
// file:
//
//   dist/mpeg2js.js         the library, an ES module with the same named exports as src/index.js
//   dist/mpeg2js.worker.js  the worker, loaded by the library from alongside it
//
// The alternative was one file with the worker inlined as a Blob, which works but embeds a
// second complete copy of the decoder as a string literal. Two files that sit next to each
// other cost nothing and stay readable.
//
// The library finds the worker by itself: src/worker/client.js resolves it against
// import.meta.url, which in a bundled ES module is the URL of dist/mpeg2js.js, so a sibling
// file is found with no configuration. Callers who put the two files in different places pass
// `workerUrl` instead. The one thing this script rewrites is that filename, and it fails the
// build rather than emit a bundle whose worker reference silently points at nothing.
//
// No bundler dependency, by the same rule that keeps the library itself dependency-free. It is
// affordable here because the source is deliberately plain: static named imports and named
// exports only, no default exports, no star imports, no dynamic import. build:verify decodes
// the whole fixture corpus through both the modules and the bundle and compares the pixels, so
// the transform is checked rather than trusted.
//
// Usage:
//   node tools/build.mjs            # write dist/
//   node tools/build.mjs --list     # show what each bundle would contain

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO = path.resolve(HERE, '..');
const SRC = path.join(REPO, 'src');
const DIST = path.join(REPO, 'dist');

/** The worker's filename in dist/, which the library resolves relative to itself. */
const WORKER_FILENAME = 'mpeg2js.worker.js';
/** What src/worker/client.js asks for, and which the library bundle must be rewritten to use. */
const WORKER_SPECIFIER = './decoder.worker.js';

// -------------------------------------------------------------------------------------------
// Module graph
// -------------------------------------------------------------------------------------------

const read = (id) => fs.readFileSync(path.join(SRC, id), 'utf8');

/** Resolve a relative specifier against the importing module's directory, as an id under src/. */
function resolveId(fromId, spec) {
    const dir = path.posix.dirname(fromId);
    return path.posix.normalize(path.posix.join(dir === '.' ? '' : dir, spec)).replace(/^\.\//, '');
}

/** Every specifier a module pulls in, whether by import or by re-export. */
function specifiersOf(code) {
    const out = [];
    const patterns = [
        /^import\s*\{[\s\S]*?\}\s*from\s*['"]([^'"]+)['"]/gm,
        /^export\s*\{[^}]*\}\s*from\s*['"]([^'"]+)['"]/gm,
        /^export\s+\*\s+(?:as\s+[A-Za-z0-9_$]+\s+)?from\s*['"]([^'"]+)['"]/gm,
    ];
    for (const pattern of patterns) {
        for (const match of code.matchAll(pattern)) out.push(match[1]);
    }
    return out;
}

/**
 * Modules reachable from an entry point.
 *
 * Reachability rather than "everything under src/", and that is a correctness requirement, not
 * a size optimisation: the worker bundle must not contain the renderers. They are the one part
 * of the library allowed to touch the DOM, and a worker has no DOM to touch.
 */
function reachableFrom(entryId) {
    const seen = new Set();
    const order = [];
    const visit = (id) => {
        if (seen.has(id)) return;
        seen.add(id);
        const code = read(id);
        for (const spec of specifiersOf(code)) visit(resolveId(id, spec));
        order.push(id);
    };
    visit(entryId);
    return order;
}

// -------------------------------------------------------------------------------------------
// ES module -> registry transform
// -------------------------------------------------------------------------------------------

/**
 * Rewrite one module into a registry factory, and report what it exports.
 *
 * Every form the library actually uses is handled explicitly and anything else throws, so a
 * future module written with a default export or a dynamic import breaks the build loudly
 * instead of being silently dropped from the bundle.
 */
function transform(id, code) {
    // Kept apart because they contribute differently: `exported` entries are members of the
    // returned object written as identifiers, while a namespace member has to be written as
    // `name: __req(...)`. Listing a namespace in both places emits a bare identifier that was
    // never declared, which is a ReferenceError the moment the bundle is loaded.
    const exported = [];
    const namespaces = [];
    const namespaceNames = [];

    // import { a, b as c } from './x.js'   ->   const { a, b: c } = __req('x.js')
    code = code.replace(
        /^import\s*\{([\s\S]*?)\}\s*from\s*['"]([^'"]+)['"];?/gm,
        (_, names, spec) => `const { ${bindingList(names)} } = __req('${resolveId(id, spec)}');`
    );

    // export * as ns from './x.js'
    code = code.replace(
        /^export\s+\*\s+as\s+([A-Za-z0-9_$]+)\s+from\s*['"]([^'"]+)['"];?/gm,
        (_, name, spec) => {
            namespaces.push(`${name}: __req('${resolveId(id, spec)}')`);
            namespaceNames.push(name);
            return '';
        }
    );

    // export { a, b as c } from './x.js'   ->   bind locally, then re-export
    code = code.replace(
        /^export\s*\{([^}]*)\}\s*from\s*['"]([^'"]+)['"];?/gm,
        (_, names, spec) => {
            const bindings = [];
            for (const entry of splitNames(names)) {
                const [from, to] = renamed(entry);
                bindings.push(`${from}: ${to}`);
                exported.push(to);
            }
            return `const { ${bindings.join(', ')} } = __req('${resolveId(id, spec)}');`;
        }
    );

    // export { a, b as c }   ->   record only; the bindings already exist
    code = code.replace(/^export\s*\{([^}]*)\};?/gm, (_, names) => {
        for (const entry of splitNames(names)) {
            const [from, to] = renamed(entry);
            exported.push(from === to ? from : `${to}: ${from}`);
        }
        return '';
    });

    // export const X / function f / class C   ->   strip the keyword, record the name
    code = code.replace(
        /^export\s+(const|let|var|function|class|async function)\s+([A-Za-z0-9_$]+)/gm,
        (_, kind, name) => {
            exported.push(name);
            return `${kind} ${name}`;
        }
    );

    for (const [pattern, what] of [[/^export\s/m, 'export'], [/^import\s/m, 'import']]) {
        const found = code.match(pattern);
        if (found) {
            throw new Error(`${id}: unhandled ${what} form: ${code.match(/^.*$/m, found.index)[0]}`);
        }
    }

    const members = [...namespaces, ...exported];
    return {
        exports: [...namespaceNames, ...exported.map((e) => e.split(':')[0].trim())],
        factory: `__def(${JSON.stringify(id)}, function (__req) {\n${code}\nreturn { ${members.join(', ')} };\n});`,
    };
}

const splitNames = (names) => names.split(',').map((s) => s.trim()).filter(Boolean);

function renamed(entry) {
    const match = entry.match(/^(\S+)\s+as\s+(\S+)$/);
    return match ? [match[1], match[2]] : [entry, entry];
}

const bindingList = (names) =>
    splitNames(names)
        .map((entry) => {
            const [from, to] = renamed(entry);
            return from === to ? from : `${from}: ${to}`;
        })
        .join(', ');

// -------------------------------------------------------------------------------------------
// Emit
// -------------------------------------------------------------------------------------------

const REGISTRY = `const __factories = {};
const __cache = {};
function __def(id, factory) { __factories[id] = factory; }
function __req(id) {
    const cached = __cache[id];
    if (cached) return cached;
    const factory = __factories[id];
    if (!factory) throw new Error('module not found: ' + id);
    // Seed the cache before running the factory, so an import cycle would see a partially
    // filled object rather than recursing forever. The library has none today; this is a guard.
    const exports = (__cache[id] = {});
    Object.assign(exports, factory(__req));
    return exports;
}`;

function banner(version) {
    return `// Mpeg2Js ${version} - pure-JavaScript MPEG-2 decoder.
// Generated by tools/build.mjs. Do not edit: the source of truth is src/ in the repository.`;
}

function buildLibrary(version) {
    const ids = reachableFrom('index.js');
    const parts = ids.map((id) => transform(id, read(id)));
    const entry = parts[parts.length - 1];

    const code = `${banner(version)}

${REGISTRY}

${parts.map((p) => p.factory).join('\n\n')}

const __exports = __req('index.js');
${entry.exports.map((name) => `const __e_${name} = __exports.${name};`).join('\n')}
export {
${entry.exports.map((name) => `    __e_${name} as ${name},`).join('\n')}
};
`;

    // Point the library at its sibling worker file. Asserted rather than assumed: a bundle
    // whose worker reference has quietly stopped matching the emitted filename fails only at
    // runtime, in a browser, on the one code path that is hardest to notice is missing.
    const occurrences = code.split(WORKER_SPECIFIER).length - 1;
    if (occurrences !== 1) {
        throw new Error(
            `expected exactly one reference to ${WORKER_SPECIFIER} in the library bundle, ` +
            `found ${occurrences}. src/worker/client.js is where it should come from.`
        );
    }
    return { ids, code: code.replace(WORKER_SPECIFIER, `./${WORKER_FILENAME}`) };
}

function buildWorker(version) {
    const ids = reachableFrom('worker/decoder.worker.js');
    const parts = ids.map((id) => transform(id, read(id)));

    // A worker bundle that reached the renderers would be carrying DOM code into a context
    // with no DOM. Reachability already excludes them; this makes that a build failure rather
    // than something to find out about later.
    const leaked = ids.filter((id) => id.startsWith('render/') || id === 'player.js');
    if (leaked.length > 0) {
        throw new Error(`worker bundle must not contain main-thread modules: ${leaked.join(', ')}`);
    }

    return {
        ids,
        code: `${banner(version)}
// The worker half. Loaded by mpeg2js.js from alongside it; not an entry point for callers.

${REGISTRY}

${parts.map((p) => p.factory).join('\n\n')}

__req('worker/decoder.worker.js');
`,
    };
}

function main() {
    const version = JSON.parse(fs.readFileSync(path.join(REPO, 'package.json'), 'utf8')).version;
    const library = buildLibrary(version);
    const worker = buildWorker(version);

    if (process.argv.includes('--list')) {
        console.log(`library (${library.ids.length} modules):\n  ${library.ids.join('\n  ')}`);
        console.log(`\nworker (${worker.ids.length} modules):\n  ${worker.ids.join('\n  ')}`);
        return;
    }

    fs.mkdirSync(DIST, { recursive: true });
    const outputs = [
        ['mpeg2js.js', library],
        [WORKER_FILENAME, worker],
    ];
    for (const [name, built] of outputs) {
        fs.writeFileSync(path.join(DIST, name), built.code);
        const kb = (Buffer.byteLength(built.code) / 1024).toFixed(0);
        console.log(`${name.padEnd(20)} ${kb.padStart(4)} KB  ${built.ids.length} modules`);
    }
    console.log(`\nwritten to ${DIST}\nverify with: npm run build:verify`);
}

export { buildLibrary, buildWorker, DIST, WORKER_FILENAME };

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) main();
