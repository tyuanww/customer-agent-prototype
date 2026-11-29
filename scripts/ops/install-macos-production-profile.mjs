import { spawnSync } from 'node:child_process';
import { linkSync, lstatSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { isAbsolute, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseOptions } from './production-smoke.mjs';

const filename = 'synthetic-stack.json';
const { apiOrigin, identityOrigin } = parseOptions([]);
const profile = { mode: 'product-remote', apiOrigin, identityOrigin };
const sopContract = JSON.parse(readFileSync(new URL(
  '../../packages/contracts/src/generated/sop-resource-disable/codegen-manifest.generated.json', import.meta.url,
), 'utf8')).contract_set_id;
const sopProfile = { ...profile, sopQuery: 'menokin-sop-unified-v12', sopContractSet: sopContract };

function readProfile(file) {
  let stats;
  try {
    stats = lstatSync(file);
  } catch (error) {
    if (error.code === 'ENOENT') return null;
    throw error;
  }
  if (!stats.isFile() || stats.size < 1 || stats.size > 4096) {
    throw new Error('现有配置无法安全读取，请让部署员核对。');
  }
  const bytes = readFileSync(file, 'utf8');
  const value = JSON.parse(bytes);
  if (value?.mode === profile.mode && typeof value.apiOrigin === 'string' && typeof value.identityOrigin === 'string') {
    const connection = parseOptions(['--api-origin', value.apiOrigin, '--identity-origin', value.identityOrigin]);
    if (connection.ok) {
      return { bytes, value: { ...value, apiOrigin: connection.apiOrigin, identityOrigin: connection.identityOrigin } };
    }
  }
  return { bytes, value };
}

function sameProfile(value, expected) {
  return value && typeof value === 'object' && Object.keys(value).length === Object.keys(expected).length
    && Object.entries(expected).every(([key, field]) => value[key] === field);
}

function verifySopApp(app) {
  const contents = join(app, 'Contents');
  const resources = join(contents, 'Resources');
  const stamp = join(resources, 'build-identity.json');
  try {
    for (const directory of [app, contents, resources]) {
      if (!lstatSync(directory).isDirectory()) throw new Error('invalid app bundle');
    }
    for (const file of [join(contents, 'Info.plist'), join(resources, 'app.asar')]) {
      const stats = lstatSync(file);
      if (!stats.isFile() || stats.size === 0) throw new Error('invalid app bundle');
    }
    const stampStats = lstatSync(stamp);
    if (!stampStats.isFile() || stampStats.size === 0 || stampStats.size > 4096) throw new Error('invalid build identity');
    const identity = JSON.parse(readFileSync(stamp, 'utf8'));
    if (typeof sopContract === 'string' && sopContract.length > 0 && identity?.formalSopContractSet === sopContract
      && typeof identity.productVersion === 'string' && /^\d+\.\d+\.\d+$/u.test(identity.productVersion)
      && typeof identity.gitSha === 'string' && /^(?:[0-9a-f]{40}|dirty)$/u.test(identity.gitSha)) return;
  } catch {
    // Report unreadable, malformed and missing capability with the same upgrade instruction.
  }
  throw new Error('目标 .app 未声明匹配的正式 SOP v12 合同。请核对安装包并更新客户端后重试。');
}

function install(directory, enableSop) {
  const expected = enableSop ? sopProfile : profile;
  const alreadyConfigured = (value) => sameProfile(value, expected) || !enableSop && sameProfile(value, sopProfile);
  const destination = join(directory, filename);
  const previous = readProfile(destination);
  if (alreadyConfigured(previous?.value)) return '正式配置已存在，回读通过。';
  const upgradingToSop = enableSop && sameProfile(previous?.value, profile);
  if (previous && !upgradingToSop && !sameProfile(previous.value, { mode: 'synthetic-offline' })) {
    throw new Error('此设备有其他连接配置，已保留。请让部署员核对后再切换。');
  }

  const pending = join(directory, `.${filename}.next`);
  rmSync(pending, { force: true });
  try {
    writeFileSync(pending, JSON.stringify(expected, null, 2) + '\n', { flag: 'wx', mode: 0o600 });
    if (previous) {
      const backup = join(directory, upgradingToSop
        ? 'synthetic-stack.before-sop.json' : 'synthetic-stack.offline-before-release.json');
      try { linkSync(destination, backup); } catch (error) { if (error.code !== 'EEXIST') throw error; }
      const current = readProfile(destination);
      if (alreadyConfigured(current?.value)) return '正式配置已存在，回读通过。';
      if (readProfile(backup)?.bytes !== previous.bytes || current?.bytes !== previous.bytes) {
        throw new Error('原配置已变化，请让部署员核对。');
      }
      renameSync(pending, destination);
    } else {
      try { linkSync(pending, destination); } catch (error) { if (error.code !== 'EEXIST') throw error; }
    }
    if (!alreadyConfigured(readProfile(destination)?.value)) throw new Error('正式配置回读未通过。');
    return '正式配置已写入并回读。';
  } finally {
    rmSync(pending, { force: true });
  }
}

// Keep the lock inode so queued invocations always lock the same file. The OS
// releases the lock when the writer exits, including after an interrupted run.
function installWithLock(directory, options) {
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  const stats = lstatSync(directory);
  if (!stats.isDirectory() || (stats.mode & 0o022) || stats.uid !== process.getuid()) {
    throw new Error('请使用当前用户独占的应用配置目录。');
  }

  const lock = join(directory, '.customer-agent-profile.lock');
  try { writeFileSync(lock, '', { flag: 'wx', mode: 0o600 }); } catch (error) { if (error.code !== 'EEXIST') throw error; }
  const lockInfo = lstatSync(lock);
  if (!lockInfo.isFile() || lockInfo.uid !== stats.uid || (lockInfo.mode & 0o077)) {
    throw new Error('正式配置锁无法安全使用，请让部署员核对。');
  }
  const platformLock = process.platform === 'darwin' ? ['/usr/bin/lockf', '-k', '-t', '10'] : ['/usr/bin/flock', '-w', '10'];
  const [command, ...args] = platformLock;
  const result = spawnSync(command, [
    ...args, lock, process.execPath, fileURLToPath(import.meta.url), '--write-under-lock', directory, ...options,
  ], { stdio: 'inherit' });
  if (result.error) throw result.error;
  process.exitCode = result.status ?? 1;
}

try {
  const args = process.argv.slice(2);
  const writeUnderLock = args[0] === '--write-under-lock';
  const [directory, ...options] = writeUnderLock ? args.slice(1) : args;
  const [enableSop, appFlag, app] = options;
  if (!directory || !isAbsolute(directory) || (options.length !== 0
    && (options.length !== 3 || enableSop !== '--enable-sop' || appFlag !== '--app' || !isAbsolute(app) || !app.endsWith('.app')))) {
    throw new Error('请提供应用配置目录的绝对路径。开启正式 SOP 请加 --enable-sop --app <目标 .app 的绝对路径>。');
  }
  if (app) verifySopApp(app);
  if (writeUnderLock) console.log(install(directory, Boolean(app)));
  else installWithLock(directory, options);
} catch (error) {
  console.error(error instanceof SyntaxError ? '现有配置无法安全读取，请让部署员核对。' : error.message);
  process.exitCode = 1;
}
