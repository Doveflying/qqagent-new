/**
 * node:module —— 只用到 createRequire(import.meta.url).resolve('pino-pretty')。
 * 这里永远抛错，logger 会当成「没装 pino-pretty」退回 JSON 输出，正是我们要的。
 */
export function createRequire(_url?: string | URL): any {
  const req: any = () => {
    throw new Error('App 里不能 require');
  };
  req.resolve = () => {
    throw new Error('MODULE_NOT_FOUND');
  };
  req.cache = {};
  return req;
}

export default { createRequire };
