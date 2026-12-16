const fs = require("fs");
const path = require("path");

const desktopDir = __dirname;
const backendDir = path.resolve(desktopDir, "..", "backend");
const venvDir = path.join(backendDir, ".venv");
const configPath = path.join(venvDir, "pyvenv.cfg");
const targetDir = path.join(desktopDir, ".python-runtime");

if (!fs.existsSync(configPath)) {
  throw new Error(`找不到项目 Python 环境配置：${configPath}`);
}

const config = fs.readFileSync(configPath, "utf8");
const home = fs.realpathSync(config.match(/^home\s*=\s*(.+)$/im)?.[1]?.trim() || "");
const sourcePackages = path.join(venvDir, "Lib", "site-packages");
if (!home || !fs.existsSync(path.join(home, "python.exe")) || !fs.existsSync(sourcePackages)) {
  throw new Error("无法从 backend/.venv 定位基础 Python 或已安装依赖");
}

fs.mkdirSync(targetDir, { recursive: true });
fs.cpSync(home, targetDir, {
  recursive: true,
  force: true,
  filter(source) {
    const relative = path.relative(home, source).toLowerCase();
    return relative !== "scripts" && !relative.startsWith(`scripts${path.sep}`) &&
      relative !== "include" && !relative.startsWith(`include${path.sep}`) &&
      relative !== path.join("lib", "site-packages") &&
      !relative.startsWith(`${path.join("lib", "site-packages")}${path.sep}`) &&
      !relative.split(path.sep).includes("__pycache__");
  },
});
fs.cpSync(sourcePackages, path.join(targetDir, "Lib", "site-packages"), {
  recursive: true,
  force: true,
  filter(source) {
    return !path.relative(sourcePackages, source).split(path.sep).includes("__pycache__");
  },
});

const python = path.join(targetDir, "python.exe");
const { spawnSync } = require("child_process");
const check = spawnSync(python, ["-c", "import fastapi, uvicorn, patchright"], {
  cwd: backendDir,
  windowsHide: true,
  encoding: "utf8",
});
if (check.status !== 0) {
  throw new Error(`随包 Python 依赖校验失败：${check.stderr || check.error || check.status}`);
}
console.log(`已准备随包 Python 运行时：${targetDir}`);
