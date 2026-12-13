import { createServer, IncomingMessage, ServerResponse } from "node:http";
import { readFile, readdir, writeFile, mkdir, stat } from "node:fs/promises";
import { join, dirname, extname, relative, basename, resolve, sep } from "node:path";
import { createHash } from "node:crypto";
import { pathToFileURL } from "node:url";
import {
    gzip as gzipCb,
    brotliCompress as brotliCb,
    constants as zlibConstants,
} from "node:zlib";
import { promisify } from "node:util";

const gzipAsync   = promisify(gzipCb);
const brotliAsync = promisify(brotliCb);

import { performance } from "node:perf_hooks";

import { generateSyntheticBundle } from "../processing/oxc";
import { computeBannedGlobs } from "../build/bundling";
import { generatePageHTML, generateDynamicPageHTML, createRenderContext, runWithRenderContext } from "../build/render";
import type { CompiledRoute, Manifest, RouteEntry, CacheKey } from "../build/common";
import { loadRouteFromCache, runBuildHooks, preClientMjsPath, minifyCode } from "../build/common";

import { OUT_DIR, DIST_DIR, PAGES_DIR, loadPaths } from "../constants";
import { getConfig } from "../config";
import { createSecurityHeaders } from "./security";
import { isRichError, printError, richError } from "../error";
import { logger } from "../logger";

// Make all properties required recursively
type DeepRequired<T> = {
    [P in keyof T]-?: T[P] extends (...args: any[]) => any
        ? T[P]
        : T[P] extends object
            ? DeepRequired<NonNullable<T[P]>>
            : NonNullable<T[P]>;
};

export type ServerOptions = {
    serveAPI?:             boolean;
    allowDynamicPages?:    boolean;
    allowStatusCodePages?: boolean;
    port?:                 number;
};

const config = await getConfig();
await loadPaths();

let serverOptions: DeepRequired<ServerOptions>;

let manifest: Manifest;

const IS_DEV = process.env.ELEGANCE_DEV_MODE === "dev";

interface ApiRouteModule {
    GET?:    (req: IncomingMessage, res: ServerResponse) => void | Promise<void>;
    POST?:   (req: IncomingMessage, res: ServerResponse) => void | Promise<void>;
    PUT?:    (req: IncomingMessage, res: ServerResponse) => void | Promise<void>;
    DELETE?: (req: IncomingMessage, res: ServerResponse) => void | Promise<void>;
    PATCH?:  (req: IncomingMessage, res: ServerResponse) => void | Promise<void>;
}

type MiddlewareFn = (
    req:  IncomingMessage,
    res:  ServerResponse,
    next: () => Promise<void>,
) => void | Promise<void>;

interface CachedFileHeaders {
    raw:    Record<string, string | number>;
    gzip:   Record<string, string | number>;
    brotli: Record<string, string | number>;
}

interface CachedFile {
    raw:     Buffer;
    gzip:    Buffer;
    brotli:  Buffer;
    mime:    string;
    etag:    string;
    compressible: boolean;
    headers: CachedFileHeaders;
}

export interface MatchedRoute {
    pathname:          string;
    pageFile:          string;
    layouts:           string[];
    layoutCacheKeys:   CacheKey[];
    cacheKey:          CacheKey;
    sharedChunkPaths:  string[];
    cssPaths:          string[];
    isDynamic:         boolean;
    patternPathname?:  string | undefined;
    matcher:           (pathname: string) => Record<string, string | string[] | undefined> | null;
}

class LRU<K, V> {
    private readonly map = new Map<K, V>();
    constructor(private readonly max: number) {}

    get(key: K): V | undefined {
        if (!this.map.has(key)) return undefined;
        const v = this.map.get(key) as V;
        this.map.delete(key);
        this.map.set(key, v);
        return v;
    }

    set(key: K, val: V): void {
        if (this.map.has(key)) this.map.delete(key);
        else if (this.map.size >= this.max) this.map.delete(this.map.keys().next().value!);
        this.map.set(key, val);
    }

    has(key: K): boolean { return this.map.has(key); }
    delete(key: K): void { this.map.delete(key); }
}

export const staticCache         = new LRU<string, CachedFile>(256);
export const dynamicModuleCache  = new Map<string, CompiledRoute>();
export const aotStaticCache      = new Map<string, CompiledRoute>();
export const statusCodePageCache = new Map<string, {
    compiled:        CompiledRoute;
    pageFile:        string;
    layouts:         string[];
    layoutCacheKeys: CacheKey[];
    cacheKey:        CacheKey;
    sharedChunkPaths: string[];
}>();
export const middlewareChainCache = new LRU<string, MiddlewareFn[]>(256);
export const encCache            = new LRU<string, Encoding>(512);
export const preClientCodeCache  = new LRU<string, string>(128);

interface StatusCodePageIndexEntry {
    code: number;
    depth: number;
    exactMatcher: MatchedRoute["matcher"];
    trailMatcher: MatchedRoute["matcher"];
    entry: NonNullable<ReturnType<typeof statusCodePageCache.get>>;
}

let statusCodePageIndex: StatusCodePageIndexEntry[] = [];

export let staticRouteMap:    Map<string, MatchedRoute> | null = null;
export let paramRoutes:       MatchedRoute[] | null            = null;
export let apiRoutesCache:    Map<string, ApiRouteModule> | null = null;
export let middlewareMapCache: Map<string, MiddlewareFn[]> | null = null;

const MIME_TYPES: Record<string, string> = {
    ".html": "text/html",
    ".js":   "application/javascript",
    ".mjs":  "application/javascript",
    ".css":  "text/css",
    ".png":  "image/png",
    ".jpg":  "image/jpeg",
    ".jpeg": "image/jpeg",
    ".gif":  "image/gif",
    ".webp": "image/webp",
    ".avif": "image/avif",
    ".svg":  "image/svg+xml",
    ".ico":  "image/x-icon",
    ".json": "application/json",
    ".webmanifest": "application/manifest+json",
    ".txt":  "text/plain",
    ".xml":  "application/xml",
    ".pdf":  "application/pdf",
    ".wasm": "application/wasm",
    ".woff": "font/woff",
    ".woff2": "font/woff2",
    ".ttf":  "font/ttf",
    ".otf":  "font/otf",
    ".mp4":  "video/mp4",
    ".webm": "video/webm",
    ".mp3":  "audio/mpeg",
    ".ogg":  "audio/ogg",
};

const COMPRESSIBLE_MIMES = new Set([
    "text/html",
    "application/javascript",
    "text/css",
    "application/json",
    "text/plain",
]);

function mimeIsCompressible(mime: string): boolean {
    return COMPRESSIBLE_MIMES.has(mime);
}

const GZIP_PARAMS    = { level: 6 };
// q4 keeps first-hit latency low for dynamic bodies; static assets are
// precompressed once into the file cache, so they get max quality instead!
const BROTLI_PARAMS  = { params: { [zlibConstants.BROTLI_PARAM_QUALITY]: 4 } };
const BROTLI_PARAMS_MAX = { params: { [zlibConstants.BROTLI_PARAM_QUALITY]: 11 } };
const BODY_TIMEOUT_MS = parseInt(process.env.BODY_TIMEOUT_MS ?? "10000", 10);

const compressedCache = new Map<string, { gzip: Buffer; brotli: Buffer }>();
const COMPRESSED_CACHE_MAX = 512;

function compressedCacheKey(body: string | Buffer): string {
    return createHash("sha1").update(body).digest("base64url");
}

async function compressBody(
    body: Buffer,
    encoding: "br" | "gzip",
): Promise<Buffer> {
    if (body.length < 256) {
        return encoding === "br" ? await brotliAsync(body, BROTLI_PARAMS) : await gzipAsync(body, GZIP_PARAMS);
    }

    const key = compressedCacheKey(body);
    
    const entry = compressedCache.get(key);
    if (entry) return encoding === "br" ? entry.brotli : entry.gzip;

    const gzip   = await gzipAsync(body, GZIP_PARAMS);
    const brotli = await brotliAsync(body, BROTLI_PARAMS);

    if (compressedCache.size >= COMPRESSED_CACHE_MAX) {
        compressedCache.delete(compressedCache.keys().next().value!);
    }
    
    compressedCache.set(key, { gzip, brotli });
    
    return encoding === "br" ? brotli : gzip;
}

let SECURITY_HEADERS: Record<string, string> = {};

async function initSecurityHeaders(): Promise<void> {
    const config = await getConfig();
    SECURITY_HEADERS = createSecurityHeaders(config.security);
}

const REVALIDATE_CACHE_CONTROL = "public, max-age=0, must-revalidate";
const IMMUTABLE_CACHE_CONTROL  = "public, max-age=31536000, immutable";

function cacheControlForPath(urlPath: string): string {
    if (urlPath.startsWith("/chunks/chunk-")) return IMMUTABLE_CACHE_CONTROL;
    if (/^\/images\/[0-9a-f]{12}\./.test(urlPath)) return IMMUTABLE_CACHE_CONTROL;

    return REVALIDATE_CACHE_CONTROL;
}

function buildCachedFileHeaders(
    mime:         string,
    etag:         string,
    rawLen:       number,
    gzipLen:      number,
    brotliLen:    number,
    cacheControl = REVALIDATE_CACHE_CONTROL,
): CachedFileHeaders {
    const base = {
        ...SECURITY_HEADERS,
        "ETag":          etag,
        "Cache-Control": cacheControl,
        "Vary":          "Accept-Encoding",
    };
    return {
        raw:    { ...base, "Content-Type": mime, "Content-Length": rawLen },
        gzip:   { ...base, "Content-Type": mime, "Content-Length": gzipLen,   "Content-Encoding": "gzip" },
        brotli: { ...base, "Content-Type": mime, "Content-Length": brotliLen, "Content-Encoding": "br" },
    };
}

export async function primeStaticCache(): Promise<void> {
    async function walk(dir: string) {
        let entries;
        try { entries = await readdir(dir, { withFileTypes: true }); }
        catch { return; }

        await Promise.all(entries.map(async (e) => {
            const full    = join(dir, e.name);
            if (e.isDirectory()) { await walk(full); return; }

            const urlPath            = "/" + relative(DIST_DIR, full).replace(/\\/g, "/");
            const [raw, filestat]    = await Promise.all([readFile(full), stat(full)]);

            const mime = MIME_TYPES[extname(full)] ?? "application/octet-stream";
            const etag = `"${filestat.size}-${filestat.mtimeMs}"`;
            const compressible = mimeIsCompressible(mime);

            const [gzip, brotli] = !IS_DEV && compressible
                ? await Promise.all([gzipAsync(raw, GZIP_PARAMS), brotliAsync(raw, BROTLI_PARAMS_MAX)])
                : [raw, raw];

            staticCache.set(urlPath, {
                raw, gzip, brotli, mime, etag, compressible,
                headers: buildCachedFileHeaders(
                    mime,
                    etag,
                    raw.length,
                    gzip.length,
                    brotli.length,
                    cacheControlForPath(urlPath),
                ),
            });
        }));
    }

    await walk(DIST_DIR);
}

const DIST_ROOT = () => resolve(DIST_DIR);

async function readStaticFile(urlPath: string): Promise<CachedFile | null> {
    const cached = staticCache.get(urlPath);
    if (cached) return cached;

    if (!urlPath.startsWith("/") || urlPath.includes("\0")) return null;

    const root = DIST_ROOT();
    const full = resolve(DIST_DIR, "." + urlPath);
    if (full !== root && !full.startsWith(root + sep)) return null;

    let filestat;
    try { filestat = await stat(full); } catch { return null; }
    if (!filestat.isFile()) return null;

    let raw: Buffer;
    try { raw = await readFile(full); } catch { return null; }

    const mime = MIME_TYPES[extname(full)] ?? "application/octet-stream";
    const etag = `"${filestat.size}-${filestat.mtimeMs}"`;
    const compressible = mimeIsCompressible(mime);
    const [gzip, brotli] = !IS_DEV && compressible
        ? await Promise.all([gzipAsync(raw, GZIP_PARAMS), brotliAsync(raw, BROTLI_PARAMS_MAX)])
        : [raw, raw];
    const file: CachedFile = {
        raw, gzip, brotli, mime, etag, compressible,
        headers: buildCachedFileHeaders(
            mime,
            etag,
            raw.length,
            gzip.length,
            brotli.length,
            cacheControlForPath(urlPath),
        ),
    };

    staticCache.set(urlPath, file);

    return file;
}

async function serveStaticPath(
    urlPath: string,
    req: IncomingMessage,
    res: ServerResponse,
): Promise<boolean> {
    const file = await readStaticFile(urlPath);
    if (!file) return false;

    serveCachedFile(req, res, file);

    return true;
}

const matcherCache = new LRU<string, MatchedRoute["matcher"]>(256);

export function compileRouteMatcher(
    pattern: string,
): (pathname: string) => Record<string, string | string[] | undefined> | null {
    const cached = matcherCache.get(pattern);
    if (cached) return cached;

    const norm = (p: string) => (p.endsWith("/") && p !== "/" ? p.slice(0, -1) : p) || "/";
    const normalisedPattern = norm(pattern);
    if (!normalisedPattern.includes("[")) {
        const m = (pathname: string) => norm(pathname) === normalisedPattern ? {} : null;
        matcherCache.set(pattern, m);
       
        return m;
    }

    type ParamMeta = { name: string; catchAll: boolean; optional: boolean };
    const paramMeta: ParamMeta[] = [];

    const reSource = normalisedPattern
        .split("/")
        .filter(Boolean)
        .map((seg) => {
            if (seg.startsWith("[...") && seg.endsWith("]")) {
                paramMeta.push({ name: seg.slice(4, -1), catchAll: true, optional: false });
                return "(.+)";
            }
            if (seg.startsWith(":[") && seg.endsWith("]")) {
                paramMeta.push({ name: seg.slice(2, -1), catchAll: false, optional: true });
                return "([^/]+)?";
            }
            if (seg.startsWith("[") && seg.endsWith("]")) {
                paramMeta.push({ name: seg.slice(1, -1), catchAll: false, optional: false });
                return "([^/]+)";
            }
            return seg.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
        })
        .join("/");

    const re = new RegExp(`^/?${reSource}/?$`);

    const m = (pathname: string) => {
        const match = re.exec(pathname);
        if (!match) return null;
    
        const params: Record<string, string | string[] | undefined> = {};
    
        for (let i = 0; i < paramMeta.length; i++) {
            const { name, catchAll, optional } = paramMeta[i]!;
            const val = match[i + 1];
    
            if (catchAll) {
                params[name] = val ? val.split("/") : [];
            } else {
                params[name] = optional && !val ? undefined : val;
            }
        }
    
        return params;
    };

    matcherCache.set(pattern, m);
    
    return m;
}

function routeEntryToMatched(entry: RouteEntry): MatchedRoute {
    let matcher: MatchedRoute["matcher"];

    if (entry.kind === "enumerated") {
        const patternMatcher = compileRouteMatcher(entry.patternPathname);
        const norm           = (p: string) => (p.endsWith("/") && p !== "/" ? p.slice(0, -1) : p) || "/";
        const concreteNorm   = norm(entry.pathname);
        matcher = (pathname: string) => norm(pathname) === concreteNorm ? patternMatcher(pathname) : null;
    } else {
        matcher = compileRouteMatcher(entry.pathname);
    }

    return {
        pathname:          entry.pathname,
        pageFile:          entry.pageFile,
        layouts:           entry.layouts,
        layoutCacheKeys:   entry.layoutCacheKeys,
        cacheKey:          entry.cacheKey,
        sharedChunkPaths:  entry.sharedChunkPaths,
        cssPaths:          entry.cssPaths ?? [],
        isDynamic:         entry.kind === "dynamic",
        patternPathname:   entry.kind === "enumerated" ? entry.patternPathname : undefined,
        matcher,
    };
}

export async function warmDynamicCaches(manifest: Manifest): Promise<{
    staticRouteMap: Map<string, MatchedRoute>;
    paramRoutes:    MatchedRoute[];
}> {
    const sMap:    Map<string, MatchedRoute> = new Map();
    const pRoutes: MatchedRoute[]            = [];

    await Promise.all(manifest.routes.map(async (entry) => {
        const route = routeEntryToMatched(entry);

        if (entry.kind === "enumerated" || entry.kind === "dynamic") {
            pRoutes.push(route);
        } else {
            sMap.set(entry.pathname, route);
        }

        if (entry.kind === "dynamic") {
            try {
                const compiled = await loadRouteFromCache(route);
                dynamicModuleCache.set(entry.pathname, compiled);
                } catch (err: any) {
                if (isRichError(err)) throw err;
                throw richError({
                    title:       "Failed to Load Cached Route",
                    cause:       `${err}`,
                    origin:      entry.pageFile,
                    doShowStack: false,
                });
            }
        }

        if (entry.kind !== "dynamic" && IS_DEV) {
            try {
                const compiled = await loadRouteFromCache(route);
                aotStaticCache.set(entry.pathname, compiled);
            } catch (err: any) {
                if (isRichError(err)) throw err;
                throw richError({
                    title:       "Failed to Load Cached Route",
                    cause:       `${err}`,
                    origin:      entry.pageFile,
                    doShowStack: false,
                });
            }
        }
    }));

    await Promise.all(manifest.statusCodePages.map(async (ep) => {
        try {
            const compiled = await loadRouteFromCache({
                pageFile:        ep.pageFile,
                layouts:         ep.layouts,
                layoutCacheKeys: ep.layoutCacheKeys,
                cacheKey:        ep.cacheKey,
                pathname:        "",
            });

            const code = parseInt(basename(ep.pageFile), 10);
            statusCodePageCache.set(
                `${dirname(ep.pageFile)}:${isNaN(code) ? 0 : code}`,
                {
                    compiled,
                    pageFile:         ep.pageFile,
                    layouts:          ep.layouts,
                    layoutCacheKeys:  ep.layoutCacheKeys,
                    cacheKey:         ep.cacheKey,
                    sharedChunkPaths: ep.sharedChunkPaths ?? [],
                },
            );
        } catch (err: any) {
            if (isRichError(err)) throw err;
            throw richError({
                title:       "Failed to Load Status Code Route",
                cause:       err,
                origin:      ep.pageFile,
                doShowStack: false,
            });
        }
    }));

    statusCodePageIndex = [...statusCodePageCache.entries()].map(([key, entry]) => {
        const colonIdx = key.lastIndexOf(":");
        const dirPath  = key.slice(0, colonIdx);
        const code     = parseInt(key.slice(colonIdx + 1), 10);

        const relDir      = relative(PAGES_DIR, dirPath);
        const dirPattern  = relDir === "" ? "/" : `/${relDir.replace(/\\/g, "/")}`;
        const trailPattern = dirPattern === "/" ? "/[...__trail]" : `${dirPattern}/[...__trail]`;
        const depth = dirPattern === "/" ? 0 : dirPattern.split("/").filter(Boolean).length;

        return {
            code,
            depth,
            exactMatcher: compileRouteMatcher(dirPattern),
            trailMatcher: compileRouteMatcher(trailPattern),
            entry,
        };
    });

    pRoutes.sort((a, b) => {
        const segA = a.pathname.split("/").filter(s => s.includes("[") || s.includes(":")).length;
        const segB = b.pathname.split("/").filter(s => s.includes("[") || s.includes(":")).length;
        
        if (segA !== segB) return segA - segB;
        
        return a.pathname.length - b.pathname.length;
    });

    return { staticRouteMap: sMap, paramRoutes: pRoutes };
}

export async function loadApiRoutes(manifest: Manifest): Promise<Map<string, ApiRouteModule>> {
    if (apiRoutesCache) return apiRoutesCache;

    apiRoutesCache = new Map();

    await Promise.all(manifest.apiRoutes.map(async (entry) => {
        apiRoutesCache!.set(entry.pathname, await import(pathToFileURL(resolve(entry.file)).href));
    }));

    return apiRoutesCache;
}

export async function loadMiddlewareMap(manifest: Manifest): Promise<Map<string, MiddlewareFn[]>> {
    if (middlewareMapCache) return middlewareMapCache;

    middlewareMapCache = new Map();

    await Promise.all(manifest.middlewares.map(async (entry) => {
        const mod = await import(pathToFileURL(resolve(entry.file)).href);

        if (!mod.default) {
            printError(richError({
                title:       "Invalid Middleware",
                cause:       "Could not get module.default within a middleware file, which is required for the middleware to function.",
                hint:        "Did you forget the *default* keyword when exporting your function?",
                origin:      entry.file,
                doShowStack: false,
            }));

            process.exit(1);
        }

        middlewareMapCache!.set(dirname(entry.file), [typeof mod.default === "function" ? mod.default : mod]);
    }));

    return middlewareMapCache;
}

function getMiddlewareChain(routePattern: string): MiddlewareFn[] {
    if (middlewareChainCache.has(routePattern)) return middlewareChainCache.get(routePattern)!;

    const dirMap = middlewareMapCache!;
    const parts  = routePattern.replace(/^\//, "").split("/").filter(Boolean);
    const chain: MiddlewareFn[] = [];

    let dir = PAGES_DIR;
    if (dirMap.has(dir)) chain.push(...dirMap.get(dir)!);
    for (const part of parts) {
        dir = join(dir, part);
        if (dirMap.has(dir)) chain.push(...dirMap.get(dir)!);
    }

    middlewareChainCache.set(routePattern, chain);
    return chain;
}

function extractPathname(rawUrl: string | undefined): string {
    if (!rawUrl) return "/";

    let end = rawUrl.length;
    for (let i = 0; i < rawUrl.length; i++) {
        const ch = rawUrl.charCodeAt(i);
        if (ch === 63 || ch === 35) { end = i; break; }
    }

    const path = rawUrl.slice(0, end) || "/";

    if (path.indexOf("%") !== -1) {
        try { return decodeURIComponent(path); } catch { return path; }
    }

    return path;
}

type Encoding = "br" | "gzip" | null;

function acceptEncoding(req: IncomingMessage): Encoding {
    // don't compress dev since it's a waste of resources.
    if (IS_DEV) return null;

    const raw = req.headers["accept-encoding"] as string | undefined;
    if (!raw) return null;

    const cached = encCache.get(raw);
    if (cached !== undefined) return cached;

    const result: Encoding = raw.includes("br") ? "br" : raw.includes("gzip") ? "gzip" : null;
    encCache.set(raw, result);
    return result;
}

const dynamicBundleCache = new LRU<string, string>(64);

async function minifyDynamicBundle(code: string): Promise<string> {
    if (IS_DEV) return code;

    const key = createHash("sha1").update(code).digest("base64url");
    const cached = dynamicBundleCache.get(key);
    if (cached !== undefined) return cached;

    const minified = await minifyCode(code);
    dynamicBundleCache.set(key, minified);

    return minified;
}

async function buildRouteHTML(
    compiled:         CompiledRoute,
    route:            MatchedRoute,
    params:           Record<string, string | string[] | undefined>,
    requestPathname:  string,
    req:              IncomingMessage,
    res:              ServerResponse,
): Promise<string> {
    const ctx = createRenderContext();
    for (const { id, initial } of compiled.atomSeeds) {
        if (!ctx.atomValues.has(id)) {
            ctx.atomValues.set(id, initial);
            ctx.atomRegistry.push({ id });
        }
    }

    const key = route.cacheKey;
    const preClientPath = preClientMjsPath(key);
    let preClientCode = preClientCodeCache.get(key);
    if (preClientCode === undefined) {
        preClientCode = await readFile(preClientPath, "utf-8");
        preClientCodeCache.set(key, preClientCode);
    }

    const html = await runWithRenderContext(ctx, async () => {
        const [rootNode, metaNodes] = await Promise.all([
            compiled.default(params, req, res),
            compiled.metadata(params, req, res),
        ]);

        const bannedGlobs = await computeBannedGlobs();
        const getClientCode = async (): Promise<string> =>
            minifyDynamicBundle(generateSyntheticBundle(
                preClientCode,
                requestPathname,
                ctx.regions,
                route.layoutCacheKeys,
                bannedGlobs,
                preClientPath,
            ));

        return generateDynamicPageHTML(
            rootNode,
            metaNodes,
            route,
            getClientCode,
            ctx,
            route.cssPaths,
            route.sharedChunkPaths,
            compiled.document,
        );
    });

    return html;
}

async function pipeRouteToResponse(
    compiled:        CompiledRoute,
    route:           MatchedRoute,
    params:          Record<string, string | string[] | undefined>,
    requestPathname: string,
    req:             IncomingMessage,
    res:             ServerResponse,
    statusCode = 200,
): Promise<void> {
    const start = IS_DEV ? performance.now() : 0;

    const html = await buildRouteHTML(compiled, route, params, requestPathname, req, res);

    if (IS_DEV) {
        logger.debug(`rendered ${requestPathname} (${(performance.now() - start).toFixed(1)}ms)`);
    }

    if (res.writableEnded || res.destroyed) return;

    const enc  = acceptEncoding(req);
    const body = enc === "br" || enc === "gzip"
        ? await compressBody(Buffer.from(html), enc)
        : Buffer.from(html);

    const headers: Record<string, string | number> = {
        ...SECURITY_HEADERS,
        "Content-Type":   "text/html",
        "Content-Length": body.length,
        "Vary":           "Accept-Encoding",
        "Cache-Control":  "no-store",
    };
    if (enc) headers["Content-Encoding"] = enc;

    res.writeHead(statusCode, headers);
    res.end(body);
}

async function lazyBuildStaticPage(
    compiled:        CompiledRoute,
    route:           MatchedRoute,
    params:          Record<string, string | string[] | undefined>,
    requestPathname: string,
    req:             IncomingMessage,
    res:             ServerResponse,
): Promise<void> {
    const overallStart = performance.now();
    const timings: Record<string, number> = {};

    await runBuildHooks(compiled, "pre");

    const ctx = createRenderContext();
    for (const { id, initial } of compiled.atomSeeds) {
        if (!ctx.atomValues.has(id)) {
            ctx.atomValues.set(id, initial);
            ctx.atomRegistry.push({ id });
        }
    }

    let t          = performance.now();
    const bundleUrl = `${route.pathname === "/" ? "" : route.pathname}/bundle.js`;

    const { fullHtml } = await runWithRenderContext(ctx, async () => {
        const [rootNode, metaNodes] = await Promise.all([
            compiled.default(params, req, res),
            compiled.metadata(params, req, res),
        ]);
        timings["render"] = performance.now() - t;

        t = performance.now();
        const result = await generatePageHTML(
            rootNode, metaNodes, route, bundleUrl, ctx, route.sharedChunkPaths, route.cssPaths, compiled.document,
        );
        timings["html"] = performance.now() - t;
        return result;
    });

    const bannedGlobs = await computeBannedGlobs();
    const preClientPath = preClientMjsPath(route.cacheKey);
    const preClientCode = await readFile(preClientPath, "utf-8");

    t = performance.now();
    const syntheticCode = generateSyntheticBundle(
        preClientCode,
        requestPathname,
        ctx.regions,
        route.layoutCacheKeys,
        bannedGlobs,
        preClientPath,
    );
    timings["bundle"] = performance.now() - t;

    await runBuildHooks(compiled, "post");

    t = performance.now();
    const routeOutDir = route.pathname === "/" ? DIST_DIR : join(DIST_DIR, route.pathname);
    await mkdir(routeOutDir, { recursive: true });
    await Promise.all([
        writeFile(join(routeOutDir, "index.html"), fullHtml),
        writeFile(join(routeOutDir, "bundle.js"),  syntheticCode),
    ]);
    timings["write"] = performance.now() - t;

    t = performance.now();
    const htmlBuf = Buffer.from(fullHtml);
    const jsBuf   = Buffer.from(syntheticCode);
    const [htmlGzip, htmlBrotli, jsGzip, jsBrotli] = !IS_DEV
        ? await Promise.all([
              gzipAsync(htmlBuf,  GZIP_PARAMS),
              brotliAsync(htmlBuf, BROTLI_PARAMS_MAX),
              gzipAsync(jsBuf,    GZIP_PARAMS),
              brotliAsync(jsBuf,   BROTLI_PARAMS_MAX),
          ])
        : [htmlBuf, htmlBuf, jsBuf, jsBuf];
    timings["compress"] = performance.now() - t;

    const htmlMime = "text/html";
    const jsMime   = "application/javascript";
    const now      = Date.now();
    const htmlEtag = `"${htmlBuf.length}-${now}"`;
    const jsEtag   = `"${jsBuf.length}-${now}"`;

    const htmlCached: CachedFile = {
        raw: htmlBuf, gzip: htmlGzip, brotli: htmlBrotli,
        mime: htmlMime, etag: htmlEtag, compressible: !IS_DEV,
        headers: buildCachedFileHeaders(htmlMime, htmlEtag, htmlBuf.length, htmlGzip.length, htmlBrotli.length, "no-store"),
    };
    const jsCached: CachedFile = {
        raw: jsBuf, gzip: jsGzip, brotli: jsBrotli,
        mime: jsMime, etag: jsEtag, compressible: !IS_DEV,
        headers: buildCachedFileHeaders(jsMime, jsEtag, jsBuf.length, jsGzip.length, jsBrotli.length, "no-store"),
    };

    staticCache.set(resolveStaticIndexKey(route.pathname), htmlCached);
    staticCache.set(bundleUrl, jsCached);

    const total = performance.now() - overallStart;
    const steps = Object.entries(timings)
        .map(([step, ms], i, arr) =>
            `  ${i === arr.length - 1 ? "└─" : "├─"} ${step}: ${ms.toFixed(1)}ms`,
        )
        .join("\n");
    logger.debug(`built ${route.pathname} (${total.toFixed(1)}ms total)\n${steps}`);

    serveCachedFile(req, res, htmlCached);
}

async function runMiddlewareChain(
    mws:   MiddlewareFn[],
    req:   IncomingMessage,
    res:   ServerResponse,
    final: () => Promise<void>,
) {
    if (mws.length === 0) return final();
    let i = 0;
    const next = async () => {
        if (i < mws.length) await mws[i++]!(req, res, next);
        else await final();
    };
    await next();
}

async function respondWithStatusCode(
    code:            number,
    requestPathname: string,
    params:          Record<string, string | string[] | undefined>,
    req:             IncomingMessage,
    res:             ServerResponse,
): Promise<void> {
    if (serverOptions.allowStatusCodePages) {
        let bestEntry: StatusCodePageIndexEntry | null = null;
        let bestDepth = -1;

        for (const entry of statusCodePageIndex) {
            if (entry.code !== code && entry.code !== 0) continue;

            if (entry.exactMatcher(requestPathname) === null && entry.trailMatcher(requestPathname) === null) continue;

            if (entry.depth > bestDepth) {
                bestEntry = entry;
                bestDepth = entry.depth;
            }
        }

        if (bestEntry) {
            const route: MatchedRoute = {
                pathname:         requestPathname,
                pageFile:         bestEntry.entry.pageFile,
                layouts:          bestEntry.entry.layouts,
                layoutCacheKeys:  bestEntry.entry.layoutCacheKeys,
                cacheKey:         bestEntry.entry.cacheKey,
                sharedChunkPaths: bestEntry.entry.sharedChunkPaths,
                cssPaths:         [],
                isDynamic:        true,
                matcher:          () => ({}),
            };
            await pipeRouteToResponse(bestEntry.entry.compiled, route, params, requestPathname, req, res, code);
            return;
        }
    }

    if (res.writableEnded || res.destroyed || res.headersSent) return;

    res.writeHead(code, SECURITY_HEADERS);
    res.end();
}

function stripTrailingSlash(p: string): string {
    return p.length > 1 && p.endsWith("/") ? p.slice(0, -1) : p;
}

function resolveStaticIndexKey(pathname: string): string {
    if (extname(pathname)) return pathname;
    const clean = pathname.replace(/\/$/, "") || "/";
    return clean === "/" ? "/index.html" : `${clean}/index.html`;
}

function serveCachedFile(
    req:        IncomingMessage,
    res:        ServerResponse,
    cached:     CachedFile,
    statusCode = 200,
): void {
    if (req.headers["if-none-match"] === cached.etag) {
        const notModified = {
            ...SECURITY_HEADERS,
            "ETag":          cached.etag,
            "Cache-Control": cached.headers.raw["Cache-Control"],
            "Vary":          "Accept-Encoding",
        };
        res.writeHead(304, notModified); res.end(); return;
    }
    if (!cached.compressible) {
        res.writeHead(statusCode, cached.headers.raw); res.end(cached.raw); return;
    }
    const enc = acceptEncoding(req);
    if (enc === "br")        { res.writeHead(statusCode, cached.headers.brotli); res.end(cached.brotli); }
    else if (enc === "gzip") { res.writeHead(statusCode, cached.headers.gzip);   res.end(cached.gzip);   }
    else                     { res.writeHead(statusCode, cached.headers.raw);    res.end(cached.raw);    }
}

function writePlain(res: ServerResponse, statusCode: number, body = ""): void {
    if (res.writableEnded || res.destroyed || res.headersSent) return;

    res.writeHead(statusCode, {
        ...SECURITY_HEADERS,
        "Content-Type": "text/plain; charset=utf-8",
        "Cache-Control": "no-store",
    });
    res.end(body);
}

function writeJSON(res: ServerResponse, statusCode: number, body: unknown): void {
    const payload = JSON.stringify(body);

    if (res.writableEnded || res.destroyed || res.headersSent) return;

    res.writeHead(statusCode, {
        ...SECURITY_HEADERS,
        "Content-Type": "application/json; charset=utf-8",
        "Cache-Control": "no-store",
    });
    res.end(payload);
}

function getRequestBody(req: IncomingMessage): Promise<unknown> {
    return new Promise((resolve, reject) => {
        const chunks: Buffer[] = [];
        let totalLen = 0;

        const timer = setTimeout(() => {
            req.socket.destroy();
            reject(new Error("Request body timeout"));
        }, BODY_TIMEOUT_MS);

        req.on("data", (chunk: Buffer) => {
            totalLen += chunk.length;
            if (totalLen > 1e6) {
                clearTimeout(timer);
                req.socket.destroy();
                reject(new Error("Request body too large"));
                return;
            }
            chunks.push(chunk);
        });

        req.on("end", () => {
            clearTimeout(timer);
            const body = Buffer.concat(chunks).toString("utf8");
            try { resolve(JSON.parse(body)); } catch { resolve(body); }
        });

        req.on("error", (err: unknown) => {
            clearTimeout(timer);
            reject(err);
        });
    });
}

async function runServerAction(req: IncomingMessage, res: ServerResponse) {
    let actionId: string;
    {
        const header = req.headers["elegance-action"];

        if (!header || Array.isArray(header)) {
            writePlain(res, 400);
            return;
        }

        actionId = header;
    }

    let serverAction = (globalThis.__serverActions ?? []).find(a => a.id === actionId);

    // needs slight explanation; instead of loading static modules at startup, we lazy-load them when their actions are needed.
    // saves startup cost, and it's only paid once per route. 
    if (!serverAction) {
        const owner = manifest?.actions?.[actionId];
        if (owner) {
            await loadRouteFromCache({ ...owner, pathname: "" });
            serverAction = (globalThis.__serverActions ?? []).find(a => a.id === actionId);
        }
    }

    if (!serverAction) {
        writePlain(res, 404);
        return;
    }

    if (req.method !== "POST") {
        writePlain(res, 405);
        return;
    }

    const requestParams = await getRequestBody(req) as Record<any, unknown>;

    if (!requestParams || typeof requestParams !== "object" || Array.isArray(requestParams)) {
        writePlain(res, 400);
        return;
    }

    if (serverAction.props) {
        for (const [key, value] of Object.entries(serverAction.props) as [string, PropSchema][]) {
            const requestParam = requestParams[key as keyof typeof requestParams];

            function badRequest(reason: string) {
                writePlain(res, 400, reason);
            }

            if (requestParam === undefined || requestParam === null) {
                if (value.required) return badRequest(`${key} is a required value`);
                continue;
            }

            switch (value.type) {
                case "string":
                    if (typeof requestParam !== "string")
                        return badRequest(`${key} is not of type string`);
                    if (value.length && requestParam.length < value.length[0])
                        return badRequest(`${key} is too short (min ${value.length[0]})`);
                    if (value.length && requestParam.length > value.length[1])
                        return badRequest(`${key} is too long (max ${value.length[1]})`);
                    break;

                case "array":
                    if (!Array.isArray(requestParam))
                        return badRequest(`${key} is not an Array`);
                    if (value.length && requestParam.length < value.length[0])
                        return badRequest(`${key} is too short (min ${value.length[0]})`);
                    if (value.length && requestParam.length > value.length[1])
                        return badRequest(`${key} is too long (max ${value.length[1]})`);
                    break;

                case "boolean":
                    if (typeof requestParam !== "boolean")
                        return badRequest(`${key} is not of type boolean`);
                    break;

                case "number":
                    if (typeof requestParam !== "number")
                        return badRequest(`${key} is not of type number`);
                    if (value.min && requestParam < value.min)
                        return badRequest(`${key} is too small`);
                    if (value.max && requestParam > value.max)
                        return badRequest(`${key} is too large`);
                    break;
            }
        }
    }

    try {
        const returnValue = await serverAction.callback({ ...requestParams, req, res });

        if (res.writableEnded || res.destroyed) return;

        writeJSON(res, 200, returnValue);
        return;
    } catch {
        writePlain(res, 500);
        return;
    }
}

async function handleRequest(req: IncomingMessage, res: ServerResponse) {
    req.socket.setNoDelay(IS_DEV);

    const pathname = extractPathname(req.url);

    if (IS_DEV) logger.info(`- ${req.method} : ${pathname}`);

    if (pathname === "/__action") {
        runServerAction(req, res).catch((e) => {
            writePlain(res, 500);

            logger.error(e);
        });
        return;
    }

    const cached = staticCache.get(pathname);
    if (cached) { serveCachedFile(req, res, cached); return; }
    if (extname(pathname) && await serveStaticPath(pathname, req, res)) return;

    const apiModule = apiRoutesCache?.get(stripTrailingSlash(pathname));
    if (apiModule) {
        const handler = apiModule[req.method as keyof ApiRouteModule] as (...params: any) => Promise<void>;

        if (typeof handler !== "function") {
            res.writeHead(405, SECURITY_HEADERS);
            res.end();
            return;
        }

        for (const [key, value] of Object.entries(SECURITY_HEADERS)) {
            if (!res.hasHeader(key)) res.setHeader(key, value);
        }

        runMiddlewareChain(getMiddlewareChain(pathname), req, res, async () => {
            Promise.resolve(handler(req, res)).catch((e) => {
                res.writeHead(500, SECURITY_HEADERS);
                res.end();

                printError(richError({
                    title:       "API Route Threw",
                    cause:       "An API Route threw an error whilst it was being executed.",
                    origin:      pathname,
                    doShowStack: false,
                }));

                logger.error(e);
            });
        });

        return;
    }

    const normalizedPathname = stripTrailingSlash(pathname) || "/";

    let matchedRoute: MatchedRoute | null = staticRouteMap!.get(normalizedPathname) ?? null;
    let params: Record<string, string | string[] | undefined> = {};

    if (!matchedRoute) {
        for (const r of paramRoutes!) {
            const match = r.matcher(pathname);
            if (match) { matchedRoute = r; params = match; break; }
        }
    }

    await runMiddlewareChain(getMiddlewareChain(matchedRoute?.pathname ?? pathname), req, res, async () => {
        if (!matchedRoute) {
            const staticIndex = staticCache.get(resolveStaticIndexKey(pathname));

            if (staticIndex) {
                serveCachedFile(req, res, staticIndex);
                return;
            }

            if (await serveStaticPath(pathname, req, res)) return;
            if (await serveStaticPath(resolveStaticIndexKey(pathname), req, res)) return;

            await respondWithStatusCode(404, pathname, params, req, res);
            return;
        }

        if (matchedRoute.isDynamic) {
            if (!serverOptions.allowDynamicPages) {
                await respondWithStatusCode(404, pathname, params, req, res);
                return;
            }

            const compiled = dynamicModuleCache.get(matchedRoute.pathname);

            if (!compiled) {
                printError(richError({
                    title:       "No Cached Module for Dynamic Route",
                    cause:       "A dynamic route was not warmed during server startup, this is likely an internal error.",
                    origin:      matchedRoute.pathname,
                    doShowStack: true,
                }));

                await respondWithStatusCode(500, pathname, params, req, res);
                return;
            }

            await pipeRouteToResponse(compiled, matchedRoute, params, pathname, req, res, 200);
            return;
        }

        if (IS_DEV) {
            const builtHtml = staticCache.get(resolveStaticIndexKey(matchedRoute.pathname));
            if (builtHtml) {
                serveCachedFile(req, res, builtHtml);
                return;
            }

            if (await serveStaticPath(resolveStaticIndexKey(matchedRoute.pathname), req, res)) return;

            const compiled = aotStaticCache.get(matchedRoute.pathname);
            if (!compiled) {
                printError(richError({
                    title:       "Internal Error",
                    cause:       "A static route was not cached during lazy compilation on the server.",
                    origin:      matchedRoute.pathname,
                    doShowStack: false,
                }));

                await respondWithStatusCode(500, pathname, params, req, res);
                return;
            }

            try {
                await lazyBuildStaticPage(compiled, matchedRoute, params, pathname, req, res);
            } catch (e) {
                respondWithStatusCode(500, pathname, {}, req, res);

                if (isRichError(e)) throw e;

                throw richError({
                    title:       "Failed to lazy build a static page.",
                    cause:       e,
                    doShowStack: true,
                });
            }

            return;
        }

        const pageCached = staticCache.get(resolveStaticIndexKey(matchedRoute.pathname));
        if (pageCached) {
            serveCachedFile(req, res, pageCached);
            return;
        }

        if (await serveStaticPath(resolveStaticIndexKey(matchedRoute.pathname), req, res)) return;

        await respondWithStatusCode(404, pathname, params, req, res);
    }).catch((e: unknown) => {
        writePlain(res, 500);

        if (isRichError(e)) { printError(e); return; }

        printError(richError({
            title:       "Failed to run request.",
            cause:       e,
            doShowStack: true,
        }));
    });
}

async function startMainServer(): Promise<ReturnType<typeof createServer>> {
    const port = serverOptions.port;

    if (!IS_DEV) {
        return new Promise<ReturnType<typeof createServer>>((resolve, reject) => {
            const srv = createServer(handleRequest);
            srv.keepAliveTimeout = 65_000;
            srv.headersTimeout   = 66_000;
            srv.once("error", (err: NodeJS.ErrnoException) => {
                if (err.code === "EADDRINUSE") {
                    printError(richError({
                        title:       "Busy Port",
                        cause:       `The port ${port} is already hogged by another process. Please kill the process hogging it, or change the port.`,
                        doShowStack: true,
                    }));
                    process.exit(1);
                }
                reject(err);
            });
            srv.listen(port, "0.0.0.0", () => {
                logger.success(`Live at: http://localhost:${port}`);
                resolve(srv);
            });
        });
    }

    for (let i = port; i < port + 100; i++) {
        try {
            return await new Promise<ReturnType<typeof createServer>>((resolve, reject) => {
                const srv = createServer(handleRequest);
                srv.keepAliveTimeout = 65_000;
                srv.headersTimeout   = 66_000;
                srv.once("error", reject);
                srv.listen(i, "0.0.0.0", () => {
                    logger.success(`Live at: http://localhost:${i}`);
                    resolve(srv);
                });
            });
        } catch {}
    }

    throw new Error("Could not find an available port");
}

export async function serve(): Promise<void> {
    serverOptions = config.server as DeepRequired<ServerOptions>;

    if (config.runtime.init) {
        await import(config.runtime.init);
    }

    manifest = JSON.parse(
        await readFile(join(OUT_DIR, "paths.json"), "utf-8"),
    );

    const routes = await warmDynamicCaches(manifest);
    staticRouteMap = routes.staticRouteMap;
    paramRoutes    = routes.paramRoutes;

    await initSecurityHeaders();

    await Promise.all([
        IS_DEV ? primeStaticCache() : Promise.resolve(),
        serverOptions.serveAPI ? loadApiRoutes(manifest) : Promise.resolve(),
        loadMiddlewareMap(manifest),
    ]);

    await startMainServer();

    if (process.send) process.send({ type: "ready" });
}