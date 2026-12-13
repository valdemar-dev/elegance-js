import esbuild from "esbuild";
import {
    sanitize,
    eleganceTsxPlugin,
    collectLayouts,
    composeRenderFn,
    gatherMetaFromModules,
} from "../page-tools";
import { transformBundle, transformChunk, generateLayoutBundle } from "../processing/oxc";
import { eleganceBundlePlugin, computeBannedGlobs } from "./bundling";
import { eleganceCssPlugin } from "../css/plugin";

import { resolveImagesInSource } from "../image/resolve";

import { hookGlobals } from "../globals";
hookGlobals();

import type { RouteInfo } from "../page-tools";
import type { DocumentConfig } from "../types/config";

import {
    readFile,
    mkdir,
    writeFile,
    copyFile,
    cp,
    stat as fsStat,
    unlink,
    readdir,
    rm,
} from "node:fs/promises";

import { existsSync } from "node:fs";
import { createHash } from "node:crypto";

import { join, dirname, resolve, relative, basename } from "node:path";

import { DIST_DIR, CACHE_DIR, PAGES_DIR } from "../constants";
import { isRichError, printError, richError } from "../error";
import { AsyncLocalStorage } from "node:async_hooks";

const SINGLE_PARAM_RE = /\[([^\]]+)\]/;
const PARAM_STRIP_RE  = /^\.{3}/;
const EXPORT_RE       = /\bexport\b/;

export type PublishEntry = { input: string; target: string };

const IS_DEV = process.env.ELEGANCE_DEV_MODE === "dev";

type ImportContext = {
    preBuildHooks:  Array<() => Promise<void>>;
    postBuildHooks: Array<() => Promise<void>>;
    buildCallbacks: Array<() => Promise<void>>;
    publishFiles:   Array<PublishEntry>;
    atomSeeds:      Array<{ id: string; initial: any }>;
};

export const importContext = new AsyncLocalStorage<ImportContext>();

type ImportedModule = {
    module:         any;
    preBuildHooks:  Array<() => Promise<void>>;
    postBuildHooks: Array<() => Promise<void>>;
    buildCallbacks: Array<() => Promise<void>>;
    publishFiles:   Array<PublishEntry>;
    atomSeeds:      Array<{ id: string; initial: any }>;
};

export async function importModule(path: string): Promise<ImportedModule> {
    const store: ImportContext = {
        preBuildHooks:  [],
        postBuildHooks: [],
        buildCallbacks: [],
        publishFiles:   [],
        atomSeeds:      [],
    };

    const module = await importContext.run(store, async () => await import(path));

    return { module, ...store };
}

const importedModules = new Map<string, ImportedModule>();
const pendingImports  = new Map<string, Promise<ImportedModule>>();

async function importCompiledModule(sourceFile: string, filePath: string): Promise<ImportedModule> {
    if (importedModules.has(sourceFile)) {
        return importedModules.get(sourceFile)!;
    }

    const pending = pendingImports.get(sourceFile);
    if (pending) return pending;

    const promise = (async () => {
        const contents = await readFile(filePath);

        const tmpDir  = join(process.cwd(), ".temp");
        await mkdir(tmpDir, { recursive: true });

        const tmpPath = join(tmpDir, `${Date.now() + Math.random() * 1000}.mjs`);
        await writeFile(tmpPath, contents);

        try {
            const imported = await importModule(`copycat://${resolve(sourceFile)}?real=${resolve(tmpPath)}`);
            importedModules.set(sourceFile, imported);
            return imported;
        } catch (err) {
            if (isRichError(err)) throw err;

            throw richError({
                title:       "Failed to Import Module",
                cause:       err,
                doShowStack: true,
            });
        } finally {
            await unlink(tmpPath);
            pendingImports.delete(sourceFile);
        }
    })();

    pendingImports.set(sourceFile, promise);
    return promise;
}

export interface CompiledRoute {
    default:              Function;
    metadata:                 (...params: unknown[]) => Promise<VirtualNode[]>;
    getEnumeratedRoutes?: () => Promise<string[]>;
    isDynamic:            boolean;
    pathname:             string;
    preBuildHooks:        Array<() => Promise<void>>;
    postBuildHooks:       Array<() => Promise<void>>;
    buildCallbacks:       Array<() => Promise<void>>;
    publishFiles:         Array<PublishEntry>;
    atomSeeds:            Array<{ id: string; initial: any }>;
    document?:            DocumentConfig | undefined;
}

export interface CompiledLayout extends CompiledRoute {}

export interface TranspiledRoute {
    pathname:         string;
    pageFile:         string;
    layouts:          string[];
    serverCode:       string;
    preClientCode:    string;
    sharedChunkPaths: string[];
    cssPaths:         string[];
}

export type CacheKey = string & { readonly __brand: unique symbol };

export function pageCacheKey(pathname: string): CacheKey {
    return `route_${sanitize(pathname.replace(/^\//, "")) || "index"}` as CacheKey;
}

export function layoutFileCacheKey(layoutPath: string): CacheKey {
    const rel = relative(PAGES_DIR, layoutPath).replace(/\.tsx?$/, "").replace(/\\/g, "/");
    return `layout_${sanitize(rel)}` as CacheKey;
}

export function statusCodeCacheKey(filePath: string): CacheKey {
    const rel = relative(PAGES_DIR, filePath).replace(/\.tsx?$/, "").replace(/\\/g, "/");
    return `statusCode_${sanitize(rel)}` as CacheKey;
}

export function serverMjsPath(key: CacheKey):     string { return join(CACHE_DIR, `${key}.server.mjs`); }
export function preClientMjsPath(key: CacheKey):  string { return join(CACHE_DIR, `${key}.pre_client.mjs`); }
export function clientMjsPath(key: CacheKey):     string { return join(CACHE_DIR, `${key}.client.mjs`); }
export function chunkClientPath(key: CacheKey):   string { return join(DIST_DIR, "chunks", `${key}.client.mjs`); }

export interface ApiRouteEntry {
    pathname: string;
    file:     string;
}

export interface MiddlewareEntry {
    file: string;
}

export interface StatusCodePageEntry {
    pageFile:         string;
    layouts:          string[];
    layoutCacheKeys:  CacheKey[];
    cacheKey:         CacheKey;
    sharedChunkPaths: string[];
}

export interface RouteEntryBase {
    pageFile:         string;
    layouts:          string[];
    layoutCacheKeys:  CacheKey[];
    cacheKey:         CacheKey;
    sharedChunkPaths: string[];
    cssPaths:         string[];
}

export interface StaticRouteEntry extends RouteEntryBase {
    kind:             "static";
    pathname:         string;
}

export interface EnumeratedRouteEntry extends RouteEntryBase {
    kind:             "enumerated";
    pathname:         string;
    patternPathname:  string;
}

export interface DynamicRouteEntry extends RouteEntryBase {
    kind:             "dynamic";
    pathname:         string;
}

export type RouteEntry = StaticRouteEntry | EnumeratedRouteEntry | DynamicRouteEntry;

export type ActionOwner = Omit<RouteEntryBase, "sharedChunkPaths" | "cssPaths">;

// we want to bind each server action to a page pathname, so that during the server's lifetime, we don't need to load modules of static paths that don't contain server actions.
export function collectServerActions(
    into:  Record<string, ActionOwner>,
    owner: ActionOwner,
): void {
    const registered = globalThis.__serverActions;
    if (!registered) return;

    for (const action of registered) {
        if (into[action.id] === undefined) into[action.id] = owner;
    }
}

export interface Manifest {
    buildTime:        number;
    routes:           RouteEntry[];
    statusCodePages:  StatusCodePageEntry[];
    apiRoutes:        ApiRouteEntry[];
    middlewares:      MiddlewareEntry[];
    actions?:         Record<string, ActionOwner>;
}

export async function runBuildHooks(compiled: CompiledRoute, stage: "pre" | "post"): Promise<void> {
    if (stage === "pre") {
        const buildCallbacks = compiled.buildCallbacks.splice(0);

        try {
            await Promise.all(buildCallbacks.map(cb => cb()));
        } catch (err) {
            if (isRichError(err)) throw err;
            throw richError({ title: "Build Hook Failed to Run", cause: err, origin: compiled.pathname, doShowStack: true });
        }

        try {
            await Promise.all(compiled.preBuildHooks.map(cb => cb()));
        } catch (err) {
            if (isRichError(err)) throw err;
            throw richError({ title: "Build Hook Failed to Run", cause: err, origin: compiled.pathname, doShowStack: true });
        }

        return;
    }

    try {
        await Promise.all(compiled.postBuildHooks.map(cb => cb()));
    } catch (err) {
        if (isRichError(err)) throw err;
        throw richError({ title: "Build Hook Failed to Run", cause: err, origin: compiled.pathname, doShowStack: true });
    }

    await Promise.all(
        compiled.publishFiles.map(async ({ input, target }) => {
            const dest = join(DIST_DIR, target);
            await mkdir(dirname(dest), { recursive: true });
            try {
                await copyFile(input, dest);
            } catch (err: any) {
                const error = richError({
                    title:       "Failed to Publish File",
                    cause:       `A post-build hook attempted to call publishFile() on a file that did not exist during the build.\nFile: ${input}`,
                    origin:      compiled.pathname,
                    doShowStack: false,
                });

                printError(error);
                throw err;
            }
        }),
    );
}

const RAW_TEXT_TAGS = new Set(["pre", "textarea", "script", "style"]);

export function minifyHtml(html: string): string {
    let out = "";
    let i = 0;

    while (i < html.length) {
        const lt = html.indexOf("<", i);

        if (lt === -1) {
            out += html.slice(i).replace(/\s+/g, " ");
            break;
        }

        out += html.slice(i, lt).replace(/\s+/g, " ");

        if (html.startsWith("<!--", lt)) {
            const end = html.indexOf("-->", lt + 4);
            if (end === -1) {
                out += html.slice(lt);
                break;
            }

            out += html.slice(lt, end + 3);
            i = end + 3;
            continue;
        }

        const gt = html.indexOf(">", lt + 1);
        if (gt === -1) {
            out += html.slice(lt);
            break;
        }

        const tag = html.slice(lt, gt + 1);
        out += tag;
        i = gt + 1;

        const rawTag = rawTextTagName(tag);
        if (!rawTag) continue;

        const close = findRawTextClose(html, rawTag, i);
        if (close === -1) {
            out += html.slice(i);
            break;
        }

        const closeGt = html.indexOf(">", close);
        if (closeGt === -1) {
            out += html.slice(i);
            break;
        }

        out += html.slice(i, closeGt + 1);
        i = closeGt + 1;
    }

    return out.trim();
}

function rawTextTagName(tag: string): string | null {
    const content = tag.slice(1, -1);
    if (content.startsWith("/")) return null;

    const name = content.split(/[\s>]/)[0]!.toLowerCase();
    return RAW_TEXT_TAGS.has(name) ? name : null;
}

function findRawTextClose(html: string, tag: string, from: number): number {
    const re = new RegExp(`</${tag}(?=[\\s/>])`, "gi");
    re.lastIndex = from;
    return re.exec(html)?.index ?? -1;
}

export async function minifyCode(code: string): Promise<string> {
    const result = await esbuild.transform(code, { minify: true, loader: "js" });
    return result.code;
}

export function getSlugParamName(pattern: string): string {
    const match = SINGLE_PARAM_RE.exec(pattern);
    if (!match) return "slug";
    return match[1]!.replace(PARAM_STRIP_RE, "");
}

export async function fileHasExports(filePath: string): Promise<boolean> {
    try {
        const content = await readFile(filePath, "utf-8");
        return EXPORT_RE.test(content);
    } catch (err: any) {
        const error = richError({
            title:       "Internal Error",
            cause:       "Elegance attempted to check if a file had exports, but ran into an unexpected error.",
            hint:        "If the error persists, please report it.",
            origin:      filePath,
            doShowStack: true,
        });

        console.error(error);
        printError(error);
        throw err;
    }
}

export async function computeFileHash(filePath: string): Promise<string> {
    const content = await readFile(filePath);
    return createHash("sha1").update(content).digest("hex");
}

export interface IncrementalState {
    fileHashes:       Record<string, string>;
    clientCodeHashes: Record<string, string>;
}

export async function loadIncrementalState(): Promise<IncrementalState> {
    const path = join(CACHE_DIR, "incremental.json");
    try {
        return JSON.parse(await readFile(path, "utf-8"));
    } catch {
        return { fileHashes: {}, clientCodeHashes: {} };
    }
}

export async function saveIncrementalState(state: IncrementalState): Promise<void> {
    const path = join(CACHE_DIR, "incremental.json");
    await mkdir(CACHE_DIR, { recursive: true });
    await writeFile(path, JSON.stringify(state));
}

export async function copyPublicDir(publicDir: string): Promise<void> {
    if (!existsSync(publicDir)) return;
    await cp(publicDir, DIST_DIR, { recursive: true });
}

export async function copyPublicDirIncremental(publicDir: string): Promise<void> {
    if (!existsSync(publicDir)) return;

    const dirEnsured = new Map<string, Promise<string | undefined>>();
    const ensureDir  = (dir: string) => {
        let p = dirEnsured.get(dir);
        if (!p) dirEnsured.set(dir, p = mkdir(dir, { recursive: true }));
        return p;
    };

    async function walk(srcDir: string, destDir: string): Promise<void> {
        let entries;
        try { entries = await readdir(srcDir, { withFileTypes: true }); }
        catch { return; }

        await Promise.all(entries.map(async (e) => {
            const src  = join(srcDir,  e.name);
            const dest = join(destDir, e.name);

            if (e.isDirectory()) { await walk(src, dest); return; }

            try {
                const [ss, ds] = await Promise.all([fsStat(src), fsStat(dest)]);
                if (ds.mtimeMs >= ss.mtimeMs && ds.size === ss.size) return;
            } catch {}

            await ensureDir(destDir);
            await copyFile(src, dest);
        }));
    }

    await walk(publicDir, DIST_DIR);
}

function devHotReloadFooter(port: number): string {
    return `
{
    const source = new EventSource(\`http://\${location.hostname}:${port}/__reload\`);
    source.onmessage = (msg) => {
        if (msg.data === "connected") return;
        window.location.reload();
    };
    source.onerror = () => {};
}
`;
}

export async function buildClientRuntime(minify: boolean, isDev: boolean, hotReloadPort?: number, viewTransitions = true): Promise<void> {
    const options: esbuild.BuildOptions = {
        entryPoints: [join(import.meta.dirname, "..", "client.js")],
        bundle:      true,
        outfile:     join(DIST_DIR, "client.js"),
        drop: isDev ? [] : ["console"],
        minify,
        format:      "esm",
        platform:    "browser",
        target:      "es2020",
        treeShaking: true,
        loader:      { ".ts": "ts", ".tsx": "ts" },
        plugins:     [eleganceTsxPlugin],
        define:      { __VIEW_TRANSITIONS: String(viewTransitions) },
        ...(minify && !isDev ? { mangleProps: /^_/, reserveProps: /^(__|_getAtom|_action)/ } : {}),
    };

    if (isDev) options.footer = { js: devHotReloadFooter(hotReloadPort ?? 4000) };

    await esbuild.build(options);
}

const CSS_DIR = () => join(DIST_DIR, "css");

/**
 * Deterministic stylesheet output path (relative to the dist root) for a page or layout cache key.
 */
export function cssFilePath(key: CacheKey): string {
    return join(CSS_DIR(), `${key}.css`);
}

export function cssUrlPath(key: CacheKey): string {
    return `/css/${key}.css`;
}

export const ROUTE_ESBUILD_BASE = {
    bundle:        true,
    write:         false,
    format:        "esm"      as const,
    target:        `node${process.versions.node}`,
    legalComments: "inline"   as const,
    packages:      "external" as const,
    loader:        { ".ts": "ts", ".tsx": "ts" } as Record<string, "ts">,
    plugins:       [eleganceTsxPlugin, eleganceBundlePlugin, eleganceCssPlugin],
    minify:        false,
    treeShaking:   false,
};

async function walkPagesDir(dir: string, onDir: (dir: string) => Promise<void>): Promise<void> {
    let entries;
    try { entries = await readdir(dir, { withFileTypes: true }); }
    catch { return; }

    const subdirs = entries
        .filter(e => e.isDirectory() && !e.name.startsWith(".") && !e.name.startsWith("_"))
        .map(e => join(dir, e.name));

    await Promise.all(subdirs.map(sub => walkPagesDir(sub, onDir)));
    await onDir(dir);
}

export async function discoverApiRoutes(pagesDir: string): Promise<ApiRouteEntry[]> {
    const entries: ApiRouteEntry[] = [];
    await walkPagesDir(pagesDir, async (dir) => {
        const candidate = join(dir, "route.ts");
        if (existsSync(candidate)) {
            const pathname = dir === pagesDir ? "/" : dir.slice(pagesDir.length);
            entries.push({ pathname, file: candidate });
        }
    });
    return entries;
}

export async function discoverMiddlewares(pagesDir: string): Promise<MiddlewareEntry[]> {
    const entries: MiddlewareEntry[] = [];
    await walkPagesDir(pagesDir, async (dir) => {
        const candidate = join(dir, "middleware.ts");
        if (existsSync(candidate)) entries.push({ file: candidate });
    });
    return entries;
}

async function compileServerFiles(
    files: Map<CacheKey, string>,
    stamp: number,
    label: string,
): Promise<Map<CacheKey, { serverCode: string; preClientCode: string }>> {
    if (files.size === 0) return new Map();

    const tmpDir = join(process.cwd(), ".temp", `${label}_${stamp}`);
    await mkdir(tmpDir, { recursive: true });

    try {
        await esbuild.build({
            ...ROUTE_ESBUILD_BASE,
            entryPoints: Object.fromEntries(files),
            write:       true,
            outdir:      tmpDir,
            splitting:   false,
            minify:      false,
        });

        const result = new Map<CacheKey, { serverCode: string; preClientCode: string }>();

        await Promise.all([...files.keys()].map(async (key) => {
            const raw = await readFile(join(tmpDir, `${key}.js`), "utf-8");
            const { serverCode, preClientCode } = transformBundle(
                await resolveImagesInSource(raw, files.get(key)!),
                files.get(key)!,
            );
            result.set(key, { serverCode, preClientCode });
        }));

        return result;
    } finally {
        await rm(tmpDir, { recursive: true, force: true }).catch(() => {});
    }
}

export async function findAndCacheStatusCodePages(): Promise<StatusCodePageEntry[]> {
    const candidates: Array<{ full: string; dir: string }> = [];

    async function walk(dir: string): Promise<void> {
        let dirents;
        try { dirents = await readdir(dir, { withFileTypes: true }); }
        catch { return; }

        await Promise.all(
            dirents
                .filter(ent => ent.isDirectory())
                .map(ent  => walk(join(dir, ent.name))),
        );

        for (const ent of dirents) {
            if (!ent.isDirectory() && /^\d{3}\.tsx?$/.test(ent.name))
                candidates.push({ full: join(dir, ent.name), dir });
        }
    }

    await walk(PAGES_DIR);
    if (candidates.length === 0) return [];

    await Promise.all([
        mkdir(CACHE_DIR, { recursive: true }),
        mkdir(join(DIST_DIR, "chunks"), { recursive: true }),
    ]);

    const settled = await Promise.allSettled(
        candidates.map(async ({ full, dir }) => {
            const layouts        = await collectLayouts(dir, PAGES_DIR);
            const layoutKeys     = layouts.map(layoutFileCacheKey);
            const cacheKey       = statusCodeCacheKey(full);
            const stamp          = Date.now();

            const allFiles = new Map<CacheKey, string>();
            allFiles.set(cacheKey, full);
            for (let i = 0; i < layouts.length; i++) {
                allFiles.set(layoutKeys[i]!, layouts[i]!);
            }

            const compiled = await compileServerFiles(allFiles, stamp, `sc_${cacheKey}`);

            await Promise.all(
                [...compiled.entries()].map(([k, { serverCode }]) =>
                    writeFile(serverMjsPath(k), serverCode),
                ),
            );

            await Promise.all(
                layoutKeys.map(async (lk, i) => {
                    if (existsSync(clientMjsPath(lk))) {
                        if (!existsSync(chunkClientPath(lk))) {
                            await copyFile(clientMjsPath(lk), chunkClientPath(lk)).catch(() => {});
                        }

                        return;
                    }

                    const { preClientCode } = compiled.get(lk) ?? {};
                    if (!preClientCode) return;
                    const bannedGlobs = await computeBannedGlobs();
                    let bundle = generateLayoutBundle(preClientCode, layouts[i]!, bannedGlobs);
                    if (!IS_DEV) bundle = await minifyCode(bundle);
                    await Promise.all([
                        writeFile(clientMjsPath(lk),  bundle),
                        writeFile(chunkClientPath(lk), bundle),
                    ]);
                }),
            );

            const { preClientCode: pagePreClient } = compiled.get(cacheKey)!;
            await writeFile(preClientMjsPath(cacheKey), pagePreClient);

            return {
                pageFile:         full,
                layouts,
                layoutCacheKeys:  layoutKeys,
                cacheKey,
                sharedChunkPaths: layoutKeys.map(lk => `/chunks/${lk}.client.mjs`),
            } satisfies StatusCodePageEntry;
        }),
    );

    const entries: StatusCodePageEntry[] = [];
    for (let i = 0; i < settled.length; i++) {
        const result = settled[i]!;
        if (result.status === "fulfilled") {
            entries.push(result.value);
        } else {
            const { full } = candidates[i]!;
            const error = richError({
                title:       "Compilation Error",
                cause:       "A status code page threw an error whilst it was being compiled. (full error below).",
                origin:      full,
                doShowStack: false,
            });

            console.error(error);
            printError(error);
        }
    }

    return entries;
}

export async function transpileAllRoutes(
    routes: RouteInfo[],
    minify: boolean,
    skipServerKeys: ReadonlySet<CacheKey> = new Set(),
): Promise<Map<string, TranspiledRoute>> {
    if (routes.length === 0) return new Map();

    const stamp        = Date.now();
    const clientTmpOut = join(process.cwd(), ".temp", `client_out_${stamp}`);
    const serverTmpOut = join(process.cwd(), ".temp", `server_out_${stamp}`);
    const chunksDir    = join(DIST_DIR, "chunks");

    const keyToRoute:      Map<CacheKey, RouteInfo>  = new Map();
    const keyToLayoutPath: Map<CacheKey, string>     = new Map();
    const clientEntryPoints: Record<string, string>  = {};
    const allServerFiles:  Map<CacheKey, string>     = new Map();

    for (const route of routes) {
        const key = pageCacheKey(route.pathname);
        clientEntryPoints[key] = route.pageFile;
        keyToRoute.set(key, route);

        if (!skipServerKeys.has(key))
            allServerFiles.set(key, route.pageFile);

        for (const layoutPath of route.layouts) {
            const lk = layoutFileCacheKey(layoutPath);
            if (!keyToLayoutPath.has(lk)) {
                clientEntryPoints[lk] = layoutPath;
                keyToLayoutPath.set(lk, layoutPath);
            }
            if (!skipServerKeys.has(lk))
                allServerFiles.set(lk, layoutPath);
        }
    }

    const hasServerWork = allServerFiles.size > 0;

    await Promise.all([
        mkdir(clientTmpOut, { recursive: true }),
        mkdir(chunksDir,    { recursive: true }),
        mkdir(CSS_DIR(),    { recursive: true }),
        mkdir(CACHE_DIR,    { recursive: true }),
        hasServerWork ? mkdir(serverTmpOut, { recursive: true }) : Promise.resolve(),
    ]);

    const serverBuildProm: Promise<void> = hasServerWork
        ? esbuild.build({
              ...ROUTE_ESBUILD_BASE,
              entryPoints: Object.fromEntries(allServerFiles),
              write:       true,
              outdir:      serverTmpOut,
              splitting:   false,
              minify:      false,
          }).then(() => undefined)
        : Promise.resolve();

    const buildResult = await esbuild.build({
        ...ROUTE_ESBUILD_BASE,
        entryPoints: clientEntryPoints,
        write:       true,
        outdir:      clientTmpOut,
        splitting:   true,
        minify:      false,
        metafile:    true,
        platform:    "browser",
        target:      "es2020",
        treeShaking: true,
    });

    const clientOutputs = await readdir(clientTmpOut);
    const entryStems    = new Set([...keyToRoute.keys(), ...keyToLayoutPath.keys()]);
    const chunkFiles    = clientOutputs.filter(
        f => f.endsWith(".js") && !entryStems.has(basename(f, ".js") as CacheKey),
    );

    const metaOutputs = buildResult.metafile?.outputs ?? {};
    const outputByStem = new Map<string, string>();
    const chunkStems = new Set(chunkFiles.map(f => basename(f, ".js")));

    for (const outPath of Object.keys(metaOutputs)) {
        if (outPath.endsWith(".js")) outputByStem.set(basename(outPath, ".js"), outPath);
    }

    function collectStaticChunks(stem: string, into: Set<string>, seen: Set<string>): void {
        if (seen.has(stem)) return;
        seen.add(stem);

        const outPath = outputByStem.get(stem);
        if (!outPath) return;

        for (const imp of metaOutputs[outPath]?.imports ?? []) {
            if (imp.external || imp.kind === "dynamic-import" || !imp.path.endsWith(".js")) continue;

            const depStem = basename(imp.path, ".js");

            if (chunkStems.has(depStem)) into.add(`${depStem}.js`);
            if (outputByStem.has(depStem)) collectStaticChunks(depStem, into, seen);
        }
    }

    function preloadsFor(pageKey: CacheKey, layoutKeys: CacheKey[]): string[] {
        const files = new Set<string>();
        const seen = new Set<string>();

        for (const lk of layoutKeys) {
            files.add(`${lk}.client.mjs`);
            collectStaticChunks(lk, files, seen);
        }

        collectStaticChunks(pageKey, files, seen);

        return [...files].map(f => `/chunks/${f}`);
    }

    // metafile output paths are relative to the cwd
    const cssBundleByEntry = new Map<string, string>();
    for (const [outPath, out] of Object.entries(metaOutputs)) {
        if (!outPath.endsWith(".js") || !out.cssBundle) continue;
        cssBundleByEntry.set(basename(outPath, ".js"), out.cssBundle);
    }

    /**
     * this is a set of every stylesheet associated with a given page / layout
     */
    const entryCssFiles = new Map<CacheKey, string[]>();
    for (const key of entryStems) {
        const bundle = cssBundleByEntry.get(key);
        entryCssFiles.set(key, bundle ? [basename(bundle)] : []);
    }

    await Promise.all([...entryCssFiles.entries()].map(async ([key, files]) => {
        for (const file of files) {
            await copyFile(join(clientTmpOut, file), cssFilePath(key));
        }
    }));

    const chunkUrlMap = new Map<string, string>();

    const bannedGlobs = await computeBannedGlobs();

    await Promise.all(chunkFiles.map(async (chunkFile) => {
        const raw = await readFile(join(clientTmpOut, chunkFile), "utf-8");
        let processed = transformChunk(await resolveImagesInSource(raw, chunkFile), chunkFile, bannedGlobs);

        if (minify) processed = await minifyCode(processed);

        chunkUrlMap.set(`./${chunkFile}`, `/chunks/${chunkFile}`);
        await writeFile(join(chunksDir, chunkFile), processed);
    }));

    let replaceChunkUrls: (code: string) => string;

    if (chunkUrlMap.size > 0) {
        const escapedKeys = [...chunkUrlMap.keys()].map(
            k => k.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"),
        );
        const chunkRe = new RegExp(
            `(?<=from\\s*|import\\s*\\(\\s*|import\\s+)(["'])(${escapedKeys.join("|")})\\1`,
            "g",
        );
        replaceChunkUrls = (code: string) =>
            code.replace(chunkRe, (_m, quote: string, path: string) => quote + chunkUrlMap.get(path)! + quote);
    } else {
        replaceChunkUrls = (code: string) => code;
    }

    await serverBuildProm;

    if (hasServerWork) {
        await Promise.all([...allServerFiles.entries()].map(async ([key, filePath]) => {
            const raw = await readFile(join(serverTmpOut, `${key}.js`), "utf-8");
            const { serverCode } = transformBundle(await resolveImagesInSource(raw, filePath), filePath);
            await writeFile(serverMjsPath(key), serverCode);
        }));
    }

    await Promise.all([...keyToLayoutPath.entries()].map(async ([lk, layoutPath]) => {
        const raw = await readFile(join(clientTmpOut, `${lk}.js`), "utf-8");
        const { preClientCode: rawPre } = transformBundle(await resolveImagesInSource(raw, layoutPath), layoutPath);
        const preClientCode = replaceChunkUrls(rawPre);
        let layoutBundle = generateLayoutBundle(preClientCode, layoutPath, bannedGlobs);
        if (minify) layoutBundle = await minifyCode(layoutBundle);
        await Promise.all([
            writeFile(clientMjsPath(lk),  layoutBundle),
            writeFile(chunkClientPath(lk), layoutBundle),
        ]);
    }));

    const results = new Map<string, TranspiledRoute>();

    await Promise.all([...keyToRoute.entries()].map(async ([key, route]) => {
        const [clientRaw, rawServerCode] = await Promise.all([
            readFile(join(clientTmpOut, `${key}.js`), "utf-8"),
            readFile(serverMjsPath(key), "utf-8"),
        ]);

        const { preClientCode: rawPreClientCode } = transformBundle(
            await resolveImagesInSource(clientRaw, route.pageFile),
            route.pageFile,
        );

        let preClientCode = replaceChunkUrls(rawPreClientCode);

        const sharedChunkPaths = preloadsFor(key, route.layouts.map(layoutFileCacheKey));

        const cssPaths = [
            ...route.layouts
                .map(l => layoutFileCacheKey(l))
                .filter(lk => (entryCssFiles.get(lk) ?? []).length > 0)
                .map(lk => cssUrlPath(lk)),
            ...((entryCssFiles.get(key) ?? []).length > 0 ? [cssUrlPath(key)] : []),
        ];

        await writeFile(preClientMjsPath(key), preClientCode);

        results.set(route.pathname, {
            pathname:         route.pathname,
            pageFile:         route.pageFile,
            layouts:          route.layouts,
            serverCode:       rawServerCode,
            preClientCode,
            sharedChunkPaths,
            cssPaths,
        } satisfies TranspiledRoute);
    }));

    await Promise.all([
        rm(clientTmpOut, { recursive: true, force: true }).catch(() => {}),
        rm(serverTmpOut, { recursive: true, force: true }).catch(() => {}),
    ]);

    return results;
}

function readDocumentConfig(value: unknown, pathname: string): DocumentConfig | undefined {
    if (value === undefined || value === null) return undefined;

    if (typeof value !== "object" || Array.isArray(value)) {
        throw richError({
            title: "Invalid Document Export",
            cause: "The root layout `document` export must be a plain object.",
            origin: pathname,
            doShowStack: false,
        });
    }

    const document = value as DocumentConfig;

    if (document.lang !== undefined && typeof document.lang !== "string") {
        throw richError({
            title: "Invalid Document Export",
            cause: "The `document.lang` value must be a string.",
            origin: pathname,
            doShowStack: false,
        });
    }

    if (document.dir !== undefined && typeof document.dir !== "string") {
        throw richError({
            title: "Invalid Document Export",
            cause: "The `document.dir` value must be a string.",
            origin: pathname,
            doShowStack: false,
        });
    }

    if (document.doctype !== undefined && typeof document.doctype !== "string") {
        throw richError({
            title: "Invalid Document Export",
            cause: "The `document.doctype` value must be a string.",
            origin: pathname,
            doShowStack: false,
        });
    }

    return document;
}

export async function loadLayoutFromCache(pathname: string, cacheKey: CacheKey): Promise<CompiledLayout> {
    try {
        const { module, buildCallbacks, postBuildHooks, preBuildHooks, publishFiles, atomSeeds } =
            await importModule(`copycat://${resolve(pathname)}?real=${serverMjsPath(cacheKey)}`);

        if (typeof module.default !== "function") {
            throw richError({
                title:       "Invalid Layout",
                cause:       "Could not get default export. For a layout to be valid, it must export a function that resolved into a VirtualNode",
                hint:        "Did you forget the *export* keyword?",
                doShowStack: false,
            });
        }

        if (module.meta && typeof module.meta !== "function") {
            throw richError({
                title:       "Invalid Layout",
                cause:       "Meta export is not of type \"function\"",
                hint:        "The 'meta' export of a layout should be a function that resolves into an array of VirtualNodes.",
                doShowStack: false,
            });
        }

        return {
            default:       module.default,
            metadata:          module.metadata ? module.metadata : () => ([]),
            getEnumeratedRoutes: module.getEnumeratedRoutes,
            isDynamic:      module.isDynamic === true,
            pathname,
            buildCallbacks,
            postBuildHooks,
            preBuildHooks,
            publishFiles,
            atomSeeds,
            document: readDocumentConfig(module.document, pathname),
        };
    } catch (err) {
        if (isRichError(err)) throw err;

        throw richError({
            title:       "Failed to Import Layout",
            cause:       err,
            origin:      pathname,
            doShowStack: true,
        });
    }
}

export async function loadRouteFromCache(entry: {
    pageFile:        string;
    layouts:         string[];
    layoutCacheKeys: CacheKey[];
    cacheKey:        CacheKey;
    pathname:        string;
}): Promise<CompiledRoute> {
    const { module, preBuildHooks, buildCallbacks, postBuildHooks, publishFiles, atomSeeds } =
        await importCompiledModule(entry.pageFile, serverMjsPath(entry.cacheKey));

    if (typeof module.default !== "function") {
        throw richError({
            title:       "Invalid Page",
            cause:       "Could not find default export.",
            hint:        "Did you forget the *default* keyword?",
            doShowStack: false,
        });
    }

    const layoutModules = await Promise.all(
        entry.layouts.map((layoutPath, i) =>
            loadLayoutFromCache(layoutPath, entry.layoutCacheKeys[i]!),
        ),
    );

    for (let i = 1; i < layoutModules.length; i++) {
        if (!layoutModules[i]!.document) continue;

        throw richError({
            title: "Invalid Document Export",
            cause: "The `document` export is only allowed in the root layout.",
            origin: entry.layouts[i],
            doShowStack: false,
        });
    }

    for (const layout of layoutModules) {
        preBuildHooks.push(...layout.preBuildHooks);
        postBuildHooks.push(...layout.postBuildHooks);
        buildCallbacks.push(...layout.buildCallbacks);
        publishFiles.push(...layout.publishFiles);
        atomSeeds.push(...layout.atomSeeds);
    }

    return {
        default:             composeRenderFn(module, layoutModules),
        metadata:                async (params?: any) => gatherMetaFromModules(module, layoutModules, params ?? {}),
        getEnumeratedRoutes: module.getEnumeratedRoutes,
        isDynamic:           module.isDynamic === true || layoutModules.some(l => l.isDynamic === true),
        pathname:            entry.pathname,
        preBuildHooks,
        buildCallbacks,
        postBuildHooks,
        publishFiles,
        atomSeeds,
        document:            layoutModules[0]?.document,
    } satisfies CompiledRoute;
}