// 只在试包时执行。临时密钥和签名都留在独立目录，绝不作为可更新附件上传。
import { execFileSync, spawnSync } from "node:child_process";
import { generateKeyPairSync } from "node:crypto";
import { copyFileSync, cpSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadConfig } from "./sync-config.mjs";

const config = loadConfig();
const scratch = mkdtempSync(join(tmpdir(), "quietmusic-preview-"));
try {
  const { publicKey, privateKey } = generateKeyPairSync("ed25519");
  const key = privateKey.export({ type: "pkcs8", format: "pem" });
  const { x } = publicKey.export({ format: "jwk" });
  const encoded = Buffer.from(x, "base64url").toString("base64");
  const signer = join(scratch, "scripts", "update-sign.mjs");
  mkdirSync(join(scratch, "scripts"));
  mkdirSync(join(scratch, "src-tauri", "src"), { recursive: true });
  const artifacts = join(scratch, "artifacts");
  cpSync(process.argv[2], artifacts, { recursive: true });
  for (const script of ["update-sign.mjs", "check-release.mjs", "sync-config.mjs"]) {
    copyFileSync(join("scripts", script), join(scratch, "scripts", script));
  }
  copyFileSync("app.config.json", join(scratch, "app.config.json"));
  writeFileSync(join(scratch, "src-tauri", "src", "astral.rs"),
    `pub const UPDATE_SIGN_PUBKEY_B64: &str = "${encoded}";\n`);
  for (const arch of ["x64", "x86", "arm64"]) {
    const name = `${config.product.name}_${config.version.name}_${arch}-setup.exe`;
    const file = join(artifacts, name);
    execFileSync(process.execPath, [signer, "sign", file], {
      env: { ...process.env, QT_UPDATE_SIGNING_KEY: Buffer.from(key).toString("base64") },
    });
    const result = spawnSync(process.execPath, ["scripts/update-sign.mjs", "verify", file], { encoding: "utf8" });
    if (result.status !== 1 || !result.stdout.includes("签名验证失败")) {
      throw new Error("客户端公钥应拒绝临时签名");
    }
  }
  execFileSync(process.execPath, [join(scratch, "scripts", "check-release.mjs"), artifacts], { stdio: "inherit" });
} finally {
  rmSync(scratch, { recursive: true });
}
