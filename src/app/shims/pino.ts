/**
 * pino 的 App 版：只保留 logger 的方法面，输出走 console。
 * logger.ts 用到的 pino.multistream / pino.transport 给空实现，
 * 文件落盘那一路由它自己的 Writable + appendFile 完成（内存 fs 会截断到 512KB）。
 */
type Level = 'trace' | 'debug' | 'info' | 'warn' | 'error' | 'fatal';

function makeLogger(level: Level = 'info') {
  const order: Level[] = ['trace', 'debug', 'info', 'warn', 'error', 'fatal'];
  const min = order.indexOf(level);
  const logger: any = { level };
  for (const lv of order) {
    const enabled = order.indexOf(lv) >= min;
    const fn = lv === 'error' || lv === 'fatal' ? console.error : lv === 'warn' ? console.warn : console.log;
    logger[lv] = enabled
      ? (...args: any[]) => {
          // pino 的调用形态：logger.info(obj, msg) 或 logger.info(msg)
          const [a, b] = args;
          if (typeof a === 'string') fn(`[${lv}] ${a}`);
          else if (b !== undefined) fn(`[${lv}] ${b}`, a);
          else fn(`[${lv}]`, a);
        }
      : () => {};
  }
  logger.child = () => logger;
  logger.bindings = () => ({});
  logger.isLevelEnabled = () => true;
  logger.flush = () => {};
  return logger;
}

function pino(opts?: any): any {
  const level = (opts?.level as Level) ?? 'info';
  return makeLogger(String(level) === 'silent' ? 'fatal' : (level as Level));
}

pino.multistream = (streams: unknown) => ({ streams, write: () => true });
pino.transport = () => ({ write: () => true });
pino.destination = () => ({ write: () => true });
pino.levels = {
  values: { trace: 10, debug: 20, info: 30, warn: 40, error: 50, fatal: 60 },
  labels: { 10: 'trace', 20: 'debug', 30: 'info', 40: 'warn', 50: 'error', 60: 'fatal' },
};
pino.stdTimeFunctions = { isoTime: () => `,"time":"${new Date().toISOString()}"` };

export default pino;
export type { Level };
