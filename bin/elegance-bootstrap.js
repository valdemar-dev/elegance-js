#!/usr/bin/env node

import { cpSync, existsSync } from "node:fs";
import { join } from "node:path";
import { spawnSync } from "node:child_process";

const __dirname = import.meta.dirname;
const DEMO_TEMPLATE = join(__dirname, "template_project");
const EMPTY_TEMPLATE = join(__dirname, "template_empty");

function usage() {
    console.log(`Usage: elegance-bootstrap [options]

Create a new Elegance project in the current directory.

Options:
  --empty       Create only the bare project structure and config.
  -h, --help    Show this help message.

Examples:
  npx elegance-bootstrap
  npx elegance-bootstrap --empty`);
}

function runNpm(args) {
    const command = process.platform === "win32" ? "npm.cmd" : "npm";
    const result = spawnSync(command, args, { stdio: "inherit" });

    if (result.error) throw result.error;
    if (result.status !== 0) process.exit(result.status ?? 1);
}

function bootstrap(empty) {
    if (existsSync("elegance.config.ts") || existsSync("pages")) {
        console.error("The current directory already contains an Elegance project.");
        process.exit(1);
    }

    cpSync(empty ? EMPTY_TEMPLATE : DEMO_TEMPLATE, process.cwd(), { recursive: true });

    runNpm(["init", "-y"]);
    runNpm(["pkg", "set", "type=module"]);
    runNpm(["pkg", "set", "private=true", "--json"]);
    runNpm(["pkg", "set", "scripts.dev=elegance"]);
    runNpm(["pkg", "set", "scripts.build=elegance -prod"]);
    runNpm(["pkg", "set", "scripts.typecheck=tsc --noEmit"]);
    runNpm(["pkg", "delete", "scripts.test"]);
    runNpm(["install", "esbuild", "ts-arc", "elegance-js"]);
    runNpm(["install", "--save-dev", "@types/node", "typescript"]);

    console.log(empty ? "Empty Elegance project created." : "Elegance demo project created.");
}

const args = process.argv.slice(2);

if (args.includes("-h") || args.includes("--help")) {
    usage();
    process.exit(0);
}

const empty = args.includes("--empty");
const unknown = args.filter((arg) => arg !== "--empty");

if (unknown.length > 0) {
    console.error(`Unknown option: ${unknown[0]}`);
    usage();
    process.exit(1);
}

bootstrap(empty);
