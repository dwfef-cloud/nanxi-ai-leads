"use strict";
/**
 * 壳侧诊断日志（%APPDATA%/nanxi-desktop-shell/_verify/agent.log）。
 *
 * 为什么单独一个模块：写动作（关注 / 私信 / 点赞）的现场诊断以前只走
 * console.error，主进程 stdout 在启动器或打包场景下会丢 —— 真机上出了问题
 * 只剩一个错误码，分不清是页面改版、按钮重复、还是页面根本没加载完。
 *
 * 2026-12-08：以前 LOG_FILE 用 path.join(__dirname, "_verify", "agent.log")，
 * 打包后 __dirname 落在只读的 app.asar 内部，appendFileSync 全部失败被 catch 吞掉，
 * 于是「点私信失败」在打包版里一条现场证据都留不下。改到 userData 同级的可写目录，
 * 开发版与安装版写同一个文件，排查时按时间线串起「下发 → 打开主页 → 定位按钮 → 点击 → 回读」。
 */
const fs = require("fs");
const os = require("os");
const path = require("path");

const BASE = process.env.APPDATA || path.join(os.homedir(), "AppData", "Roaming");
const LOG_FILE = path.join(BASE, "nanxi-desktop-shell", "_verify", "agent.log");
// 2026-12-29：agent.log 记每次写动作的完整 trace，通宵跑会无限涨（实测 56MB），
// 与 C 盘写满叠加后把后端反复打崩。超过 20MB 自动轮转一份 .1，最多留两份。
const MAX_LOG_BYTES = 20 * 1024 * 1024;
let bytesSinceCheck = 0;

function rotateIfNeeded() {
  try {
    if (fs.statSync(LOG_FILE).size < MAX_LOG_BYTES) return;
    try { fs.copyFileSync(LOG_FILE, LOG_FILE + ".1"); } catch (e) { /* 空间不足时放弃备份 */ }
    fs.writeFileSync(LOG_FILE, "");
  } catch (e) { /* 文件不存在或只读，忽略 */ }
}

function trace(...parts) {
  const line = new Date().toISOString().slice(11, 23) + " " +
    parts.map((p) => (typeof p === "string" ? p : JSON.stringify(p))).join(" ") + "\n";
  try {
    fs.mkdirSync(path.dirname(LOG_FILE), { recursive: true });
    bytesSinceCheck += Buffer.byteLength(line);
    if (bytesSinceCheck >= 1024 * 1024) { bytesSinceCheck = 0; rotateIfNeeded(); }
    fs.appendFileSync(LOG_FILE, line);
  } catch (e) { /* 只读目录就放弃日志，不影响采集 */ }
  // 主进程日志已经落盘；不再向可能被启动器关闭的 stdout 写入。
}
module.exports = { trace, LOG_FILE };
