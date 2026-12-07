// Run directly with Electron. This uses a local document and no account session.
const { app, BrowserWindow } = require("electron");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");

app.whenReady().then(async () => {
  const view = new BrowserWindow({ width: 320, height: 240, show: false, skipTaskbar: true });
  await view.loadURL("data:text/html," + encodeURIComponent(
    "<body style='height:3000px'><script>window.scrollTo(0,1000);</script>"));
  view.showInactive();
  view.webContents.focus();
  await new Promise(resolve => setTimeout(resolve, 250));
  const code = fs.readFileSync(path.join(__dirname, "../douyin_agent.js"), "utf8");
  const recover = code.slice(code.indexOf("const recoverSwitch = async"), code.indexOf("const control = createCommandControl", code.indexOf("const recoverSwitch = async")));
  const width = 320, height = 240;
  const wheel = recover.match(/sendInputEvent\((\{type:"mouseWheel"[\s\S]*?\})\)/)[1];
  const before = await view.webContents.executeJavaScript("window.scrollY");
  view.webContents.sendInputEvent(new Function("width", "height", "return " + wheel)(width, height));
  await new Promise(resolve => setTimeout(resolve, 500));
  const after = await view.webContents.executeJavaScript("window.scrollY");
  assert.ok(after > before, `养号滚轮应向下滑，实际滚动位置 ${before} → ${after}`);
  process.stdout.write(`Electron 向下滚动已验证：${before} → ${after}\n`);
  app.exit(0);
}).catch(error => {
  console.error(error);
  app.exit(1);
});
