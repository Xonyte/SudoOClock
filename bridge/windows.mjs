// What Windows does in its own way, all in one place. The rest of the bridge is the same everywhere.
// PowerShell 5.1 comes with every Windows: like osascript or zenity elsewhere, it reaches what Node cannot.
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync, spawn } from 'node:child_process';

export const WIN = process.platform === 'win32';

const POWERSHELL = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32/WindowsPowerShell/v1.0/powershell.exe');
const psArgs = (script) => ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', `$ErrorActionPreference = 'Stop'\n${script}`];
const psRun = (script) => execFileSync(POWERSHELL, psArgs(script), { encoding: 'utf8', windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] }).trim();

/** Node has no Unix sockets here, but named pipes: other users cannot write to them. One for each folder. */
export const socketIn = (dir) => (WIN
  ? `\\\\.\\pipe\\sudoclock-${crypto.createHash('sha256').update(path.resolve(dir).toLowerCase()).digest('hex').slice(0, 16)}`
  : path.join(dir, 'hook.sock'));

/** Resolves links and, on Windows, short names (GIT~1) and letter case too. */
export const realpath = WIN ? fs.realpathSync.native : fs.realpathSync;

/** The names a program may have. */
export const programs = (bin) => (WIN ? [`${bin}.exe`, `${bin}.cmd`] : [bin]);

/** How to run a program without a shell: scripts, and the .cmd files left by npm, cannot be started directly on Windows. */
export function command(bin, args) {
  if (!WIN) return [bin, args];
  if (/\.cmd$/i.test(bin)) {
    const target = /"%dp0%\\([^"]+)"\s+%\*/.exec(fs.readFileSync(bin, 'utf8'))?.[1];
    if (target) bin = path.join(path.dirname(bin), target);
  }
  return /\.m?js$/i.test(bin) ? [process.execPath, [bin, ...args]] : [bin, args];
}

export function parentOf(pid) {
  try { return Number(psRun(`(Get-CimInstance Win32_Process -Filter 'ProcessId=${Number(pid)}').ParentProcessId`)) || 0; } catch { return 0; }
}

/** openssl is not part of Windows. .NET makes the certificate, Node writes the key. */
export function createCertificate(keyFile, certFile) {
  const { cert, d, x, y } = JSON.parse(psRun(`
    $key = [Security.Cryptography.ECDsa]::Create([Security.Cryptography.ECCurve+NamedCurves]::nistP256)
    $req = New-Object Security.Cryptography.X509Certificates.CertificateRequest 'CN=SudoOClock', $key, ([Security.Cryptography.HashAlgorithmName]::SHA256)
    $cert = $req.CreateSelfSigned([DateTimeOffset]::UtcNow.AddDays(-1), [DateTimeOffset]::UtcNow.AddDays(3650))
    $p = $key.ExportParameters($true)
    $b = { param($v) [Convert]::ToBase64String($v) }
    @{ cert = & $b $cert.RawData; d = & $b $p.D; x = & $b $p.Q.X; y = & $b $p.Q.Y } | ConvertTo-Json -Compress`));
  const url = (v) => Buffer.from(v, 'base64').toString('base64url');
  const key = crypto.createPrivateKey({ format: 'jwk', key: { kty: 'EC', crv: 'P-256', d: url(d), x: url(x), y: url(y) } });
  fs.writeFileSync(keyFile, key.export({ type: 'pkcs8', format: 'pem' }), { mode: 0o600 });
  fs.writeFileSync(certFile, new crypto.X509Certificate(Buffer.from(cert, 'base64')).toString());
}

/** Command, arguments, how to read the outcome and options, as in dialog(). Yes and No are written by Windows, in its language. */
export function windowsDialog(message, seconds) {
  // 4 yes/no + 48 warning + 256 "no" by default + 4096 above the other windows. The text travels apart: it is not code.
  const script = `exit (New-Object -ComObject WScript.Shell).Popup($env:SUDOCLOCK_MESSAGE, ${seconds}, "Sudo O'Clock", 4 + 48 + 256 + 4096)`;
  return [POWERSHELL, psArgs(script), (code) => (code === 6 ? true : code === 7 ? false : (code | 0) === -1 ? undefined : null), // -1: time is up
    { windowsHide: true, env: { ...process.env, SUDOCLOCK_MESSAGE: message } }];
}

let idler;
/** Seconds since the last touch of mouse or keyboard. The same process answers for a while: starting it is slow. */
export function idleSeconds() {
  if (!idler) {
    const child = spawn(POWERSHELL, psArgs(`
      Add-Type @'
        using System; using System.Runtime.InteropServices;
        public static class Idle {
          struct Info { public uint size, time; }
          [DllImport("user32.dll")] static extern bool GetLastInputInfo(ref Info i);
          public static uint Ms() { var i = new Info { size = 8 }; if (!GetLastInputInfo(ref i)) throw new Exception(); return (uint)Environment.TickCount - i.time; }
        }
'@
      while ($null -ne [Console]::In.ReadLine()) { [Console]::Out.WriteLine([Idle]::Ms()) }`), { stdio: ['pipe', 'pipe', 'ignore'], windowsHide: true });
    const me = idler = { child, waiting: [], timer: null };
    let text = '';
    child.stdout.on('data', (d) => {
      const lines = (text += d).split(/\r?\n/);
      text = lines.pop();
      for (const l of lines) me.waiting.shift()?.(Number(l) / 1000);
    });
    const over = () => { if (idler === me) idler = null; me.waiting.splice(0).forEach((ok) => ok(null)); };
    child.on('error', over); child.on('close', over); child.stdin.on('error', () => {});
  }
  const { child, waiting } = idler;
  clearTimeout(idler.timer);
  idler.timer = setTimeout(() => child.stdin.end(), 30_000).unref();
  return new Promise((ok) => { waiting.push(ok); child.stdin.write('\n'); });
}

/** Announces the bridge through the mDNS service of Windows, until the bridge ends and with it the input of this process. */
export function announce(name, host, port, id) {
  const child = spawn(POWERSHELL, psArgs(`
    Add-Type @'
      using System; using System.Runtime.InteropServices; using System.Threading;
      public static class Mdns {
        [StructLayout(LayoutKind.Sequential)] struct Request {
          public uint Version, Interface; public IntPtr Instance; public Done Callback; public IntPtr Context, Credentials; public int Unicast; }
        delegate void Done(uint status, IntPtr context, IntPtr instance);
        [DllImport("dnsapi.dll", CharSet = CharSet.Unicode)] static extern IntPtr DnsServiceConstructInstance(string service, string host,
          IntPtr ip4, IntPtr ip6, ushort port, ushort priority, ushort weight, uint count, string[] keys, string[] values);
        [DllImport("dnsapi.dll")] static extern uint DnsServiceRegister(ref Request r, IntPtr cancel);
        [DllImport("dnsapi.dll")] static extern uint DnsServiceDeRegister(ref Request r, IntPtr cancel);
        static Request r; static uint status; static AutoResetEvent done = new AutoResetEvent(false);
        public static uint Start(string service, string host, ushort port, string id) {
          r = new Request { Version = 1, Callback = (s, c, i) => { status = s; done.Set(); } };
          r.Instance = DnsServiceConstructInstance(service, host, IntPtr.Zero, IntPtr.Zero, port, 0, 0, 1, new[] { "id" }, new[] { id });
          uint now = DnsServiceRegister(ref r, IntPtr.Zero);
          if (now != 9506) return now; // 9506: the answer comes later
          return done.WaitOne(20000) ? status : 1460;
        }
        public static void Stop() { if (DnsServiceDeRegister(ref r, IntPtr.Zero) == 9506) done.WaitOne(3000); }
      }
'@
    $status = [Mdns]::Start("$env:SUDOCLOCK_NAME._sudoclock._tcp.local", "$env:SUDOCLOCK_HOSTNAME.local", ${Number(port)}, '${id}')
    if ($status) { [Console]::Out.WriteLine("mdns error $status"); exit 1 }
    [void][Console]::In.ReadToEnd()
    [Mdns]::Stop()`), { stdio: ['pipe', 'inherit', 'inherit'], windowsHide: true, env: { ...process.env, SUDOCLOCK_NAME: name, SUDOCLOCK_HOSTNAME: host } });
  child.stdin.on('error', () => {});
  child.kill = () => child.stdin.end(); // so that it has the time to say goodbye
  return child;
}
