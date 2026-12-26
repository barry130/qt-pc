// CI 和 CNB 共用同一份产物契约。预览仅包含安装包，正式发布必须有客户端可验证的签名。
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { lstatSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { loadConfig } from "./sync-config.mjs";

const [dir, mode = "release", uploaded] = process.argv.slice(2);
if (!dir || !["preview", "release"].includes(mode)) {
  throw new Error("用法: check-release.mjs <目录> [preview|release] [GitHub 附件清单]");
}
const config = loadConfig();
const prefix = `${config.product.name}_${config.version.name}_`;
const installers = ["x64", "x86", "arm64"].map(arch => `${prefix}${arch}-setup.exe`);
const expected = [...installers, prefix + "amd64.deb", prefix + "amd64.AppImage", prefix + "aarch64.dmg"];
if (mode === "release") expected.push(...installers.map(file => file + ".sig"));

const actual = readdirSync(dir);
const extra = actual.filter(name => !expected.includes(name));
const missing = expected.filter(name => !actual.includes(name));
if (extra.length || missing.length) {
  throw new Error(`附件不匹配，缺少 [${missing.join(", ")}]，多出 [${extra.join(", ")}]`);
}
const assets = uploaded ? JSON.parse(readFileSync(uploaded, "utf8")).assets : null;
if (uploaded && assets?.length !== expected.length) throw new Error("GitHub 附件数量不符");
for (const name of expected) {
  const file = join(dir, name);
  const stat = lstatSync(file);
  if (!stat.isFile() || !stat.size) throw new Error(`无效产物 ${name}`);
  const digest = "sha256:" + createHash("sha256").update(readFileSync(file)).digest("hex");
  if (assets) {
    const asset = assets.find(entry => entry.name === name);
    if (asset?.state !== "uploaded" || asset.size !== stat.size || asset.digest !== digest) {
      throw new Error(`GitHub 附件状态、字节数或摘要不符: ${name}`);
    }
  }
  console.log(name, stat.size, digest);
}
if (mode === "release") {
  const signer = fileURLToPath(new URL("./update-sign.mjs", import.meta.url));
  for (const file of installers) {
    execFileSync(process.execPath, [signer, "verify", join(dir, file)], { stdio: "inherit" });
  }
}
