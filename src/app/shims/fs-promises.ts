import * as fs from './fs.js';

export const readFile = fs.readFile;
export const writeFile = fs.writeFile;
export const appendFile = fs.appendFile;
export const rm = fs.rm;
export const unlink = fs.unlink;
export const stat = fs.stat;
export const readdir = fs.readdir;
export const mkdir = fs.mkdir;
export const mkdtemp = fs.mkdtemp;
export const realpath = fs.realpath;
export const copyFile = (a: string, b: string) => Promise.resolve(fs.copyFileSync(a, b));
export const access = (p: string) => (fs.existsSync(p) ? Promise.resolve() : Promise.reject(new Error('ENOENT')));

export default {
  readFile,
  writeFile,
  appendFile,
  rm,
  unlink,
  stat,
  readdir,
  mkdir,
  mkdtemp,
  realpath,
  copyFile,
  access,
};
