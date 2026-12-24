// 发布前静态行审计（check-compat）：预设组合里任何 @deepseek-ai/* 行引用的包
// 在目标 dsh 运行时树里缺失时，整个预设会被上游 registry 标 broken（UI「加载失败」）。
// 真实故障 2026-12-24：dsh 0.4.0-alpha.1 移除 workflow 子系统（workflow-ptc /
// tool-workflow / tool-ralph registry 止于 0.3.0-rc.5），v0.9.10 预设的三行全部
// 失效，数字分身预设连带整个插件预设不可挂载。
//
// 用法：
//   node scripts/check-compat.mjs              # 审计 src/index.ts（默认）
//   node scripts/check-compat.mjs path/to/src  # 审计指定源码文件或目录
//
// 运行时树定位顺序（可用 DSH_RUNTIME_SCOPE 环境变量直接指定 @deepseek-ai scope 目录）：
//   1. %LOCALAPPDATA%/dsh-desktop/node/...       （新版壳布局）
//   2. %LOCALAPPDATA%/dsh-desktop-app-data/node/...（旧版壳布局）
//   3. ~/.dsh/node/...                            （裸 CLI 布局）
// 树内同时探测 dsh 包嵌套 scope 与运行时顶层 hoisted scope。找不到树时明确报错
// 并给出指引，绝不静默通过——审计的价值在于「核对过」，不是「没跑」。
//
// 退出码：0 = 全部可解析；1 = 有缺失（发布必须拦下）；2 = 环境/参数错误。

import { existsSync, readFileSync, readdirSync } from "node:fs";
import { join, dirname, isAbsolute, resolve } from "node:path";
import { homedir, tmpdir } from "node:os";

const SELF_SCOPE = "@dsh-extra"; // 自家包按可选依赖门控，不在此审计

function extractDshPackageRefs(source) {
  const text = source.replace(/\r\n/g, "\n");
  const refs = new Set();
  for (const line of text.split("\n")) {
    // 去行注释再抓 name: '…'——但放过 URL 的 ://（前一个字符是 ':' 的 // 是协议分隔符）
    let code = line;
    const commentIdx = code.indexOf("//");
    if (commentIdx >= 0 && (commentIdx === 0 || code[commentIdx - 1] !== ":")) {
      code = code.slice(0, commentIdx);
    }
    const match = code.match(/name:\s*['"]([^'"]+)['"]/);
    if (!match) continue;
    const name = match[1];
    // 只收 @deepseek-ai/*；disabled: true 的行也收——上游对缺失包的审计并不豁免
    // disabled 行，宁可多报不漏报。
    if (name.startsWith("@deepseek-ai/")) refs.add(name);
  }
  return [...refs].sort();
}

function candidateScopeDirs() {
  const out = [];
  const envScope = process.env.DSH_RUNTIME_SCOPE;
  if (envScope) {
    out.push(resolve(envScope));
    return out;
  }
  const localAppData = process.env.LOCALAPPDATA ?? join(homedir(), "AppData", "Local");
  const homeRoots = [
    join(localAppData, "dsh-desktop", "home"),
    join(localAppData, "dsh-desktop-app-data", "home"),
    join(homedir(), ".dsh"),
  ];
  for (const homeRoot of homeRoots) {
    // home 与 node 是兄弟目录（install-all.bat 同款布局探测约定）
    const nodeRoot = join(dirname(homeRoot), "node", "node_modules", "@deepseek-ai");
    // dsh 主包嵌套 scope（npm -g 全局安装的典型布局）
    out.push(join(nodeRoot, "dsh", "node_modules", "@deepseek-ai"));
    // 运行时顶层 hoisted scope
    out.push(nodeRoot);
  }
  return out;
}

function readPkgVersion(scopeDir, pkgName) {
  const manifest = join(scopeDir, pkgName.replace("@deepseek-ai/", ""), "package.json");
  if (!existsSync(manifest)) return undefined;
  try {
    return JSON.parse(readFileSync(manifest, "utf8")).version;
  } catch {
    return "unreadable-package.json";
  }
}

/** 一棵「树」= 同一 node 运行时下的作用域列表：npm -g --prefix 安装时主包 hoisted
 * 在顶层 scope、子依赖嵌套在 dsh/node_modules 子 scope——两处都要找。 */
function buildTree(hoistedScope) {
  const tree = [hoistedScope, join(hoistedScope, "dsh", "node_modules", "@deepseek-ai")];
  return tree.filter((dir) => existsSync(dir));
}

function findInTree(tree, pkgName) {
  for (const scope of tree) {
    const version = readPkgVersion(scope, pkgName);
    if (version !== undefined) return { scope, version };
  }
  return undefined;
}

/** 树的 dsh 主包版本（找不到的树不参与权威判定）。 */
function dshMainVersion(tree) {
  return findInTree(tree, "@deepseek-ai/dsh")?.version;
}

/** 本机可能同时存在多棵运行时树（旧布局残留 / 新布局 / 裸 CLI）。预设发布面向
 * 「最新」的运行时——取 dsh 主包版本最高的树为权威；并列最高时全部纳入（每一棵
 * 都必须可解析，防任一陈旧树放走死行）。 */
function authoritativeTrees(trees) {
  const versioned = trees
    .map((tree) => ({ tree, dsh: dshMainVersion(tree) }))
    .filter((entry) => entry.dsh !== undefined);
  if (versioned.length === 0) return [];
  const cmp = (a, b) => {
    const pa = a.split(/[.-]/).map((seg) => Number.parseInt(seg, 10) || 0);
    const pb = b.split(/[.-]/).map((seg) => Number.parseInt(seg, 10) || 0);
    for (let k = 0; k < 3; k++) {
      const va = pa[k] ?? 0;
      const vb = pb[k] ?? 0;
      if (va !== vb) return vb - va;
    }
    return 0;
  };
  const bestVersion = versioned
    .map((entry) => entry.dsh)
    .sort(cmp)[0];
  return versioned.filter((entry) => entry.dsh === bestVersion).map((entry) => entry.tree);
}

function resolveSourcePath(argPath) {
  if (!argPath) {
    return resolve(process.cwd(), "src", "index.ts");
  }
  const p = isAbsolute(argPath) ? argPath : resolve(process.cwd(), argPath);
  if (existsSync(p)) {
    let isDir = false;
    try {
      isDir = readdirSync(p).length >= 0;
    } catch {
      isDir = false; // ENOTDIR：本身就是文件
    }
    if (!isDir) return p;
    // 目录：取目录里的 index.ts（或列出第一个 .ts/.mts/.js 候选）
    const idx = ["index.ts", "index.mts", "index.js", "index.mjs"]
      .map((f) => join(p, f))
      .find((f) => existsSync(f));
    if (idx) return idx;
    const first = readdirSync(p).find((f) => /\.(ts|mts|mjs|js)$/.test(f));
    if (first) return join(p, first);
  }
  return p;
}

const sourceArg = process.argv[2];
const sourcePath = resolveSourcePath(sourceArg);
if (!existsSync(sourcePath)) {
  console.error(`[check-compat] 源码不存在: ${sourcePath}`);
  process.exit(2);
}

const refs = extractDshPackageRefs(readFileSync(sourcePath, "utf8"));
if (refs.length === 0) {
  console.error(`[check-compat] ${sourcePath} 里没有抓到任何 @deepseek-ai/* 静态行——审计无对象，请确认抓取正则仍匹配源码形态`);
  process.exit(2);
}

const scopeDirs = candidateScopeDirs();
const trees = [...new Set(scopeDirs.filter((dir) => existsSync(dir)).map((dir) => resolve(dir)))].map(buildTree);
const available = process.env.DSH_RUNTIME_SCOPE
  ? trees
  : authoritativeTrees(trees.filter((tree) => tree.length > 0));
if (available.length === 0) {
  console.error(
    "[check-compat] 找不到本机 dsh 运行时树（探测过：\n  " +
      scopeDirs.join("\n  ") +
      "）\n[check-compat] 请先安装运行 dsh-desktop，或设 DSH_RUNTIME_SCOPE 指向 @deepseek-ai scope 目录后重试。",
  );
  process.exit(2);
}

console.log(`[check-compat] 审计 ${sourcePath}`);
console.log(
  `[check-compat] 静态行引用 ${refs.length} 个 @deepseek-ai/* 包，权威运行时树（dsh ${dshMainVersion(available[0])}）${available.length} 处：`,
);
for (const tree of available) for (const scope of tree) console.log(`  ${scope}`);

const missing = [];
for (const ref of refs) {
  const hits = available
    .map((tree) => findInTree(tree, ref))
    .filter((hit) => hit !== undefined);
  if (hits.length === 0) {
    missing.push(ref);
    console.log(`  MISS  ${ref}`);
  } else {
    const versions = [...new Set(hits.map((hit) => hit.version))].join(" / ");
    console.log(`  OK    ${ref}@${versions}`);
  }
}

if (missing.length > 0) {
  console.error(
    `[check-compat] ${missing.length} 个静态行引用的包在运行时树缺失：\n  ${missing.join("\n  ")}` +
      "\n[check-compat] 预设组合引用缺失包会让整个预设加载失败——请移除/门控这些行后再发布。",
  );
  process.exit(1);
}
console.log(`[check-compat] 通过：${refs.length} 个静态行全部可解析。`);
