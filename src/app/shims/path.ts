import path from 'path-browserify';

export default path;
export const join = path.join;
export const resolve = path.resolve;
export const dirname = path.dirname;
export const basename = path.basename;
export const extname = path.extname;
export const relative = path.relative;
export const normalize = path.normalize;
export const isAbsolute = path.isAbsolute;
export const sep = '/';
export const posix = path.posix ?? path;
