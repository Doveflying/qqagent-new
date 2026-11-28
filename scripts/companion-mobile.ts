/**
 * 手机版启动入口：把后端从「只听本机」切到「听局域网」。
 *
 * 不直接在 package.json 里写 `COMPANION_HOST=0.0.0.0 tsx ...`，因为那套语法在 Windows
 * 的 npm 脚本里不生效（npm 用 cmd 跑），macOS/Linux 又反过来。这里用 node 设好环境变量再起，
 * 哪都能跑。
 *
 *   npm run companion:mobile
 */
import { spawn } from 'node:child_process';
import path from 'node:path';

process.env.COMPANION_HOST = process.env.COMPANION_HOST || '0.0.0.0';

const tsx = path.join(process.cwd(), 'node_modules', '.bin', process.platform === 'win32' ? 'tsx.cmd' : 'tsx');

const child = spawn(tsx, ['src/companion/server.ts'], {
  stdio: 'inherit',
  env: process.env,
  shell: process.platform === 'win32',
});

child.on('exit', (code) => process.exit(code ?? 0));
