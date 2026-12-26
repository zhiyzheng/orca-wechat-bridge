// Resolve native paths only. Never ask a shell (or Windows' implicit current
// directory search) to locate an executable.
import { execFile } from 'node:child_process';
import { accessSync, constants, readdirSync, readFileSync, realpathSync, statSync } from 'node:fs';
import { basename, delimiter, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { homedir } from 'node:os';
import { promisify } from 'node:util';

const exec = promisify(execFile);
const windows = process.platform === 'win32';
const names = windows ? ['orca.exe', 'orca-ide.exe'] :
  process.platform === 'linux' ? ['orca-ide', 'orca'] : ['orca', 'orca-ide'];
const flags = ['--environment', 'local', '--json'];
let verified;

function absolute(path) {
  return path && (windows ? /^[a-z]:[\\/]/i.test(path) : isAbsolute(path));
}

function canonical(path) {
  try { return absolute(path) ? realpathSync(path) : null; } catch { return null; }
}

function entry(root) {
  return join(root, 'app.asar.unpacked', 'out', 'cli', 'index.js');
}

function hostResources() {
  const dir = dirname(process.execPath);
  for (const root of [process.resourcesPath, join(dir, 'resources'), join(dir, '../Resources')]) {
    const real = canonical(root);
    if (real && (canonical(entry(real)) || canonical(join(real, 'app.asar')))) return real;
  }
  // Plugin hosts spawned as the bundled runtime (resources/runtime/bun-aot/…)
  // report neither resourcesPath nor a sibling resources dir; anchor two
  // levels up at the install's resources root.
  const runtimeRoot = canonical(join(dir, '..', '..'));
  if (runtimeRoot && basename(runtimeRoot) === 'resources' &&
      (canonical(entry(runtimeRoot)) || canonical(join(runtimeRoot, 'app.asar')))) {
    return runtimeRoot;
  }
}

function* candidates(paths, root, cwd) {
  const hint = process.env.ORCA_CLI_COMMAND;
  if (absolute(hint)) {
    yield hint;
    // Linux session shims forward to a packaged launcher. Read only the
    // generated single-exec form, never evaluate the script.
    if (basename(dirname(hint)) === 'linux-orca-cli-shim' && basename(hint) === 'orca') {
      try {
        const stat = statSync(hint);
        if (stat.isFile() && stat.size < 4096) {
          const match = /^#!\/usr\/bin\/env bash\nexec '([^'\n]+)' "\$@"\n?$/.exec(readFileSync(hint, 'utf8'));
          if (match) yield match[1];
        }
      } catch { /* stale shim */ }
    }
  }
  if (root) for (const name of names) yield join(root, 'bin', name);
  if (windows && !root && absolute(process.env.LOCALAPPDATA)) {
    yield join(process.env.LOCALAPPDATA, 'Programs/orca/resources/bin/orca.exe');
  }
  for (const path of paths) {
    const dir = canonical(path);
    if (!dir || dir === cwd) continue;
    for (const name of names) {
      if (process.platform !== 'linux' || name !== 'orca') yield join(dir, name);
    }
  }
}

function identify(path, root, cwd) {
  const file = canonical(path);
  if (!file) return;
  if (!names.includes(basename(file)) || dirname(file) === cwd) return { reason: '启动器名称或目录不受信任' };
  const local = relative(cwd, file);
  if (!root && dirname(cwd) !== cwd && cwd !== canonical(homedir()) &&
      !isAbsolute(local) && !local.startsWith('..' + sep)) return { reason: '拒绝工作目录中的启动器' };
  const bin = dirname(file);
  const resources = dirname(bin);
  if (basename(bin) !== 'bin' || basename(resources).toLowerCase() !== 'resources' ||
      (root && resources !== root)) return { reason: '启动器与当前安装目录不匹配' };
  const stat = statSync(file);
  const main = statSync(process.execPath);
  if (!stat.isFile() || (stat.dev === main.dev && stat.ino === main.ino)) return { reason: '启动器指向目录或宿主主程序' };
  accessSync(file, constants.X_OK);
  // A PATH symlink must resolve to an Orca distribution, never a random
  // executable named orca-ide or the desktop screen reader.
  if (canonical(entry(resources)) !== entry(resources)) return { reason: '解包 CLI 入口缺失或被重定向' };
  const script = statSync(entry(resources));
  if (!script.isFile()) return { reason: '解包 CLI 入口不是普通文件' };
  // Electron can report an archive root as a virtual directory. Inspect
  // the physical directory entry without touching process.noAsar.
  const archive = readdirSync(resources, { withFileTypes: true }).find(item => item.name === 'app.asar');
  if (!archive?.isFile()) return { reason: '资源目录缺少 app.asar 归档文件' };
  if (!windows) {
    for (const item of [stat, script, statSync(bin), statSync(resources)]) {
      if ((item.mode & 0o022) || ![0, process.getuid()].includes(item.uid)) return { reason: '启动器或资源的所有者或写权限不安全' };
    }
    if (stat.size > 65536) return { reason: '启动器不符合脚本大小限制' };
    const source = readFileSync(file, 'utf8');
    if (!source.startsWith('#!') || !source.includes('out/cli/index.js') ||
        !source.includes('ELECTRON_RUN_AS_NODE')) return { reason: '无法识别 Orca 启动脚本' };
  }
  const stamp = s => [s.dev, s.ino, s.size, s.ctimeMs, s.mtimeMs];
  return { file, key: JSON.stringify([file, stamp(stat), stamp(script)]) };
}

export function invalidateLauncher() { verified = undefined; }

export async function invoke(args, timeout) {
  const root = hostResources();
  const cwd = realpathSync(resolve('.'));
  const paths = (process.env.PATH || '').split(delimiter).filter(absolute);
  const env = { ...process.env };
  // The packaged wrapper itself honors ORCA_CLI_COMMAND and can otherwise
  // redirect even an absolute execFile back to a rejected executable.
  for (const key of Object.keys(env)) {
    if (/^(PATH|ORCA_CLI_COMMAND|ORCA_CLI_HANDOFF|ORCA_ENVIRONMENT|ORCA_PAIRING_CODE|ORCA_REMOTE_PAIRING|BASH_ENV|ENV)$/i.test(key)) delete env[key];
  }
  env.PATH = windows ? paths.map(canonical).filter(p => p && p !== cwd).join(delimiter) : '/usr/bin:/bin';
  const options = { env, windowsHide: true, encoding: 'utf8', maxBuffer: 12 * 1024 * 1024 };
  // The local roster also advertises paired servers. Re-check saved
  // bindings on the same launcher that will actually send the handoff.
  const sending = args[0] === 'orchestration' && args[1] === 'send';
  const target = args[args.indexOf('--to') + 1];
  let discoveryFailure;
  let probeFailure;
  const seen = new Set();
  for (const path of candidates(paths, root, cwd)) {
    let candidate;
    try { candidate = identify(path, root, cwd); } catch (error) {
      discoveryFailure ??= error.code === 'EACCES' ? '无法读取或执行启动器' : '无法检查安装文件';
      continue;
    }
    if (candidate?.reason) {
      discoveryFailure ??= candidate.reason;
      continue;
    }
    if (!candidate || seen.has(candidate.file)) continue;
    const { file, key } = candidate;
    seen.add(file);
    if (sending || verified?.key !== key || verified.until <= Date.now()) {
      try {
        const probe = await exec(file, ['bot', 'list', ...flags], { ...options, timeout: 20000 });
        const parsed = JSON.parse(probe.stdout);
        if (parsed?.ok !== true || !Array.isArray(parsed.result?.bots)) {
          probeFailure = 'Bot 列表回执格式异常';
          continue;
        }
        if (identify(file, root, cwd)?.key !== key) {
          probeFailure = '预检期间启动器发生变化';
          continue;
        }
        if (sending && !parsed.result.bots.some(bot =>
          bot?.server == null && typeof bot?.id === 'string' && target === 'bot:' + bot.id)) {
          return { missingLocalBot: true };
        }
        verified = { key, until: Date.now() + 60000 };
        if (args.length === 2 && args[0] === 'bot' && args[1] === 'list') return probe;
      } catch (error) {
        probeFailure = error.killed ? 'Bot 列表预检超时（20 秒）' :
          error instanceof SyntaxError ? 'Bot 列表未返回有效 JSON' :
          error.syscall ? '无法启动 Bot 列表命令' : 'Bot 列表命令执行失败';
        continue;
      }
    }
    try {
      return await exec(file, [...args, ...flags], { ...options, timeout });
    } catch (error) {
      invalidateLauncher();
      // Only the OS refusing spawn proves no command ran. Never replay a
      // started process on timeout, bad output, signal or non-zero exit.
      if (error.syscall === 'spawn ' + file &&
          ['ENOENT', 'ENOTDIR', 'EACCES', 'EPERM', 'ENOEXEC'].includes(error.code)) {
        probeFailure = '系统拒绝启动已验证的 CLI';
        continue;
      }
      throw error;
    }
  }
  invalidateLauncher();
  return { unavailable: probeFailure || discoveryFailure || '未找到启动器' };
}
