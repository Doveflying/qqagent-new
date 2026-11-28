/**
 * @hono/node-server 的占位实现。
 * App 里请求由 Worker 通过 app.fetch 直接处理，不需要监听端口；
 * server.ts 的 serve 调用被 COMPANION_EMBEDDED 分支挡住，这里只保证 import 不炸。
 */
export function serve(_opts: any, cb?: (info: { port: number; address: string }) => void): any {
  cb?.({ port: 0, address: 'embedded' });
  return {
    close: () => {},
    on: () => {},
    listen: () => {},
  };
}

export default { serve };
