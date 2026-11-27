#!/usr/bin/env node
// Cross-platform installer for Threads for Antigravity (plugin id: project-director).
// Zero external dependencies; requires Node.js >= 22.5 (for built-in node:sqlite).
import { cpSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = dirname(fileURLToPath(import.meta.url));
const PLUGIN_NAME = 'project-director';
const SOURCE_DIR = join(__dirname, 'plugins', PLUGIN_NAME);

function parseArgs(argv) {
  const opts = { nodePath: process.execPath, targetDir: '', uninstall: false, help: false };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--help' || a === '-h') opts.help = true;
    else if (a === '--uninstall') opts.uninstall = true;
    else if (a === '--node' && argv[i + 1]) opts.nodePath = resolve(argv[++i]);
    else if (a === '--target' && argv[i + 1]) opts.targetDir = resolve(argv[++i]);
    else {
      console.error(`Unknown option: ${a}`);
      process.exit(1);
    }
  }
  return opts;
}

async function checkNodeSqlite() {
  try {
    await import('node:sqlite');
  } catch {
    console.error(`Error: Node.js ${process.version} does not provide built-in "node:sqlite".`);
    console.error('Please install Node.js 22.5 or later and re-run this installer.');
    process.exit(1);
  }
}

function defaultTargetDir() {
  const configRoot = process.env.GEMINI_CONFIG_DIR || join(homedir(), '.gemini', 'config');
  return join(configRoot, 'plugins', PLUGIN_NAME);
}

function patchCommand(jsonPath, nodePath, updater) {
  const data = JSON.parse(readFileSync(jsonPath, 'utf-8'));
  updater(data, nodePath);
  writeFileSync(jsonPath, JSON.stringify(data, null, 2) + '\n', 'utf-8');
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  if (opts.help) {
    console.log([
      'Threads for Antigravity Installer',
      '',
      'Usage:',
      '  node install.mjs [--node /path/to/node] [--target /path/to/plugin/dir]',
      '  node install.mjs --uninstall [--target /path/to/plugin/dir]',
    ].join('\n'));
    return;
  }

  const target = opts.targetDir || defaultTargetDir();

  if (opts.uninstall) {
    if (!existsSync(target)) {
      console.log(`Plugin not found at ${target}. Nothing to remove.`);
      return;
    }
    rmSync(target, { recursive: true, force: true });
    console.log(`Removed plugin from ${target}`);
    console.log('Note: Saved project data in ~/.gemini/config/project-director-data/ was preserved.');
    return;
  }

  await checkNodeSqlite();

  if (!existsSync(SOURCE_DIR)) {
    console.error(`Plugin source directory not found: ${SOURCE_DIR}`);
    process.exit(1);
  }

  mkdirSync(dirname(target), { recursive: true });
  if (existsSync(target)) rmSync(target, { recursive: true, force: true });
  cpSync(SOURCE_DIR, target, { recursive: true });

  // Pin the detected Node executable path so desktop GUI launches don't fail due to minimal PATH.
  patchCommand(join(target, 'mcp_config.json'), opts.nodePath, (cfg, bin) => {
    if (cfg?.mcpServers?.director) cfg.mcpServers.director.command = bin;
  });
  patchCommand(join(target, 'sidecars', 'panel', 'sidecar.json'), opts.nodePath, (cfg, bin) => {
    cfg.command = bin;
  });

  console.log(`Installed Threads for Antigravity (${PLUGIN_NAME}) to:`);
  console.log(`  ${target}`);
  console.log(`Configured Node.js binary:`);
  console.log(`  ${opts.nodePath}`);
  console.log('');
  console.log('Next steps:');
  console.log('  1. Restart Antigravity (or reload plugins).');
  console.log('  2. Open a project chat and say: "将此对话设为协调者" or "帮我自动整理一下项目空间".');
}

main().catch((err) => {
  console.error(err?.stack || String(err));
  process.exit(1);
});
