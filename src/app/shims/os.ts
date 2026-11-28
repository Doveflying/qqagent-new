/** node:os 在 App 里的等价物：路径都用假的 posix 目录，业务只管拼路径不真读。 */
export function homedir(): string {
  return '/home/app';
}

export function tmpdir(): string {
  return '/tmp';
}

export function platform(): string {
  return 'android';
}

export function networkInterfaces(): Record<string, unknown> {
  return {};
}

export function cpus(): unknown[] {
  return [];
}

export function totalmem(): number {
  return 4 * 1024 * 1024 * 1024;
}

export function freemem(): number {
  return 2 * 1024 * 1024 * 1024;
}

export function hostname(): string {
  return 'android';
}

export const EOL = '\n';

export default {
  homedir,
  tmpdir,
  platform,
  networkInterfaces,
  cpus,
  totalmem,
  freemem,
  hostname,
  EOL,
};
