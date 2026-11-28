/** node:net 只被「探测端口有没有被占」用到（局域网模式），App 里不会走，直接抛错。 */
export function createConnection(): never {
  throw new Error('App 内没有网络套接字');
}

export function isIP(): number {
  return 0;
}

export default { createConnection, isIP };
