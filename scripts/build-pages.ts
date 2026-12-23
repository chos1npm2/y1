/** 把实验室编译成纯静态页面（docs/lab），用于 GitHub Pages。只剥离类型，不打包。 */
import { copyFileSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { stripTypeScriptTypes } from "node:module";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const out = join(root, "docs/lab");
rmSync(join(out, "js"), { recursive: true, force: true });

const done = new Set<string>();
function emit(file: string): void {
  if (done.has(file)) return;
  done.add(file);
  const js = stripTypeScriptTypes(readFileSync(file, "utf8")).replace(/[ \t]+$/gm, "");
  const target = join(out, "js", relative(root, file)).replace(/\.ts$/, ".js");
  mkdirSync(dirname(target), { recursive: true });
  writeFileSync(target, js.replace(/(from\s+"\.[^"]*)\.ts"/g, '$1.js"'));
  for (const m of js.matchAll(/from\s+"(\.[^"]*\.ts)"/g)) emit(resolve(dirname(file), m[1]!));
}
emit(join(root, "web/lab.ts"));
copyFileSync(join(root, "web/lab.html"), join(out, "index.html"));
copyFileSync(join(root, "web/style.css"), join(out, "style.css"));
console.log(`docs/lab：${done.size} 个模块`);
