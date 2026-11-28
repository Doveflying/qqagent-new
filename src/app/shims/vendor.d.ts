/** 浏览器侧没有官方类型的小包 */
declare module 'path-browserify' {
  const path: typeof import('path');
  export default path;
}

declare module 'sql.js' {
  const initSqlJs: (opts?: { locateFile?: (file: string) => string }) => Promise<any>;
  export default initSqlJs;
}

declare module 'sql.js/dist/sql-wasm-inline.js' {
  const initSqlJs: (opts?: any) => Promise<any>;
  export default initSqlJs;
}

declare module 'sql.js/dist/sql-asm.js' {
  const initSqlJs: (opts?: { locateFile?: (file: string) => string }) => Promise<any>;
  export default initSqlJs;
}

declare module 'sql.js/dist/sql-wasm.js' {
  const initSqlJs: (opts?: { locateFile?: (file: string) => string }) => Promise<any>;
  export default initSqlJs;
}
