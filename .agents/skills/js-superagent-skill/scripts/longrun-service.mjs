#!/usr/bin/env node
// Managed generic js-longrun CLI/service wrapper: verifies component bindings
// and executes bound js-longrun/cli in-process so launchd PID === owner PID.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  inspectComponents,
  bindComponents,
  resolveComponent,
  importComponent,
  assertManagedBindingHome,
  isServiceTeardownArgs,
} from './components.mjs';

const WRAPPER_HELP = `longrun-service.mjs --project <root> <js-longrun command>
Managed generic js-longrun wrapper backed by components.mjs bindings.
service install: pins --entrypoint to this wrapper, --entry-args to ["--project","<canonical-root>"],
  and --node to the bound Node binary; requires default ~/.js-superagent-skill binding home.
watch, tick, service start/restart: verify component bindings strictly before running in-process.
service stop/uninstall: allow controlled teardown when a bound package drifted in-place.
Native help: --project <root> --help`;

export function parseInvocation(argv, cwd = process.cwd()) {
  const args = [...argv];
  let project = cwd;
  const index = args.indexOf('--project');
  if (index >= 0) {
    if (!args[index + 1] || args[index + 1].startsWith('-')) throw Error('--project requires a directory');
    project = path.resolve(cwd, args[index + 1]);
    args.splice(index, 2);
  }
  if (args.some(arg => arg === '--project' || arg.startsWith('--project='))) {
    throw Error('Use one --project <directory>');
  }
  const canonical = fs.realpathSync(project);
  if (!fs.statSync(canonical).isDirectory()) throw Error('Project is not a directory');
  return { project: canonical, args };
}

function parseServiceInvocation(args) {
  const positional = [];
  const flags = new Map();
  for (let i = 0; i < args.length; i += 1) {
    const token = args[i];
    if (!token.startsWith('-')) {
      positional.push(token);
      continue;
    }
    if (token === '--all') {
      flags.set('all', 'true');
      continue;
    }
    if (!token.startsWith('--') || token.includes('=')) {
      throw Error(`Unsupported option format: ${token}`);
    }
    const key = token.slice(2);
    if (flags.has(key)) throw Error(`Duplicate option: --${key}`);
    const value = args[i + 1];
    if (!value || value.startsWith('--')) throw Error(`--${key} requires a value`);
    flags.set(key, value);
    i += 1;
  }
  if (positional[0] !== 'service') return null;
  return { action: positional[1] ?? null, positional, flags };
}

function realpathOrNull(target) {
  try { return fs.realpathSync(target); } catch { return null; }
}

export function prepareInstallArgs(args, { project, wrapper, nodeExecutable }) {
  const forward = [];
  let hasEntrypoint = false;
  let hasEntryArgs = false;
  let hasNode = false;
  for (let i = 0; i < args.length; i += 1) {
    const token = args[i];
    if (token === '--entrypoint') {
      const value = args[++i];
      if (!value || realpathOrNull(path.resolve(project, value)) !== wrapper) {
        throw Error('Managed longrun service install must use this wrapper as --entrypoint');
      }
      hasEntrypoint = true;
      forward.push('--entrypoint', wrapper);
      continue;
    }
    if (token === '--entry-args') {
      const value = args[++i];
      let parsed;
      try { parsed = JSON.parse(value); } catch { throw Error('--entry-args must be valid JSON'); }
      const valid = Array.isArray(parsed)
        && parsed.length === 2
        && parsed[0] === '--project'
        && typeof parsed[1] === 'string'
        && !parsed[1].includes('\0')
        && path.isAbsolute(parsed[1])
        && realpathOrNull(parsed[1]) === project;
      if (!valid) {
        throw Error('Managed longrun service install requires --entry-args \'["--project","<canonical-project-root>"]\'');
      }
      hasEntryArgs = true;
      forward.push('--entry-args', JSON.stringify(['--project', project]));
      continue;
    }
    if (token === '--node') {
      const value = args[++i];
      if (!value || realpathOrNull(path.resolve(project, value)) !== nodeExecutable) {
        throw Error('Managed longrun service install must use the bound Node executable for --node');
      }
      hasNode = true;
      forward.push('--node', nodeExecutable);
      continue;
    }
    forward.push(token);
  }
  if (!hasEntrypoint) forward.push('--entrypoint', wrapper);
  if (!hasEntryArgs) forward.push('--entry-args', JSON.stringify(['--project', project]));
  if (!hasNode) forward.push('--node', nodeExecutable);
  return forward;
}

export async function main(argv = process.argv.slice(2), options = {}) {
  if (!argv.length || (argv.length === 1 && ['--help', '-h'].includes(argv[0]))) {
    console.log(WRAPPER_HELP);
    return;
  }
  const { project, args } = parseInvocation(argv);
  if (!args.length) throw Error('Specify a js-longrun command; use --help for usage');
  const baseOptions = options.componentOptions ?? {};
  if (args.length === 1 && ['--help', '-h', 'help', '--version', '-v'].includes(args[0])) {
    const cli = await importComponent(project, 'js-longrun/cli', baseOptions);
    if (typeof cli.runCli !== 'function') throw Error('Bound js-longrun/cli does not export runCli');
    await cli.runCli(args, options.cliDefaults);
    return;
  }
  const service = parseServiceInvocation(args);
  const teardown = isServiceTeardownArgs('js-longrun', args);
  const resolveOptions = teardown ? { ...baseOptions, allowDriftedTeardown: true } : baseOptions;
  if (service?.action === 'install') {
    assertManagedBindingHome();
    const selection = inspectComponents(project, baseOptions);
    if (!selection.bound) {
      if (selection.selection === 'existing-service-local') {
        throw Error('Existing service is not bound. Preserve its options, stop and uninstall it, then bind components before reinstalling.');
      }
      bindComponents(project, baseOptions);
    }
  }
  const component = resolveComponent(project, 'js-longrun/cli', resolveOptions);
  const cli = await importComponent(project, 'js-longrun/cli', resolveOptions);
  if (typeof cli.runCli !== 'function') throw Error('Bound js-longrun/cli does not export runCli');
  const wrapper = fs.realpathSync(fileURLToPath(import.meta.url));
  let forwardArgs = args;
  if (service?.action === 'install') {
    forwardArgs = prepareInstallArgs(args, { project, wrapper, nodeExecutable: component.nodeExecutable });
  } else if (service && ['start', 'restart'].includes(service.action)) {
    const serviceApi = await importComponent(project, 'js-longrun/service', resolveOptions);
    const runtimeHome = service.flags.has('runtime-home') ? path.resolve(project, service.flags.get('runtime-home')) : undefined;
    const managerFactory = options.cliDefaults?.dependencies?.createLongrunServiceManager ?? serviceApi.createLongrunServiceManager;
    const status = managerFactory({
      projectRoot: project,
      ...(runtimeHome ? { runtimeHome } : {}),
      ...(options.cliDefaults?.serviceOptions ?? {}),
    }).status();
    if (!status.installed) throw Error('Install the longrun service using this wrapper first');
    if (!status.entrypoint || realpathOrNull(status.entrypoint) !== wrapper) {
      throw Error('Existing longrun service bypasses this wrapper. Stop, uninstall, then reinstall through longrun-service.mjs, preserving its original options.');
    }
    if (status.entryArgs !== undefined) {
      const validArgs = Array.isArray(status.entryArgs)
        && status.entryArgs.length === 2
        && status.entryArgs[0] === '--project'
        && typeof status.entryArgs[1] === 'string'
        && realpathOrNull(status.entryArgs[1]) === project;
      if (!validArgs) {
        throw Error('Existing longrun service entryArgs do not match this project. Stop, uninstall, then reinstall through longrun-service.mjs.');
      }
    }
  }
  // Execute bound js-longrun/cli in-process (same PID, never spawn a child process)
  // so launchd PID === watch-owner.json/tick-owner.json PID.
  await cli.runCli(['--project', project, ...forwardArgs], options.cliDefaults);
}

if (process.argv[1] && fs.realpathSync(process.argv[1]) === fs.realpathSync(fileURLToPath(import.meta.url))) {
  main().catch(error => {
    console.error(`Longrun service: ${error.message}`);
    process.exitCode = 1;
  });
}
