# 聚合 AI（ggai.quantv.com）接口契约 · 数字人口播

> 2026-12-19 实测整理。鉴权统一 `Authorization: Bearer <token>`，base = `https://ggai.quantv.com/models-api`。
> 用户提供的 `sk_live_*` key 可直接当 Bearer token 用，已验证对下列接口全部有效。

## 鉴权结论（重要）

- `sk_live_*` key 对**读取类**（tasks/config/models）和**提交类**（generate-video）接口都有效。
- 对**需要登录态**的接口（如 `/skills/key`）无效，返回 401「登录凭证无效」——这类接口本对接用不到。
- 提交 generate-video 走积分扣费；实测空 params 提交被「积分不足」拦下（余额 1.495 / 需 1.8），
  说明鉴权已通过、扣费校验在前。**接口本身不猜字段，业务错误可直接回显给用户。**

## 接口清单

| 用途 | 方法 & 路径 | 入参 | 返回 |
|---|---|---|---|
| 连通性探测 | GET `/digital-human-config` | - | 配置对象（copywriting/keyword/upload 等） |
| 模型列表 | GET `/models?pageSize=100` | - | `{items:[{id,title,...}]}`，数字人 id=`cmqj69rtt0002pd8wkyvdzhm1` |
| 上传形象视频 | POST `/content-replace/upload-video` | multipart `file` | `{url: https://cdn.quantv.com/temp/content-replace/.../video_*.mp4}` |
| 上传音频 | POST `/digital-human/audio-history/upload` | multipart `file` + `name` | 音频资产对象（含 audioUrl） |
| 提交口播任务 | POST `/digital-human/generate-video` | `{modelId, params}` | `{id, ...}`，扣积分 |
| 查询任务 | GET `/digital-human/video-tasks?taskId=<id>` | - | `{items:[{id,status,results,errorMsg,...}]}` |
| 下载成片 | GET `/gen/download-asset?taskId=<id>&index=0` | - | 二进制流（或直接 GET results 里的 URL） |

## 提交参数 params（来自历史真实任务）

```json
{
  "duration": 2,
  "source_video_url": "https://cdn.quantv.com/temp/digital-human/dh_avatar_*.mp4",
  "source_audio_url": "https://cdn.quantv.com/temp/digital-human-audio/.../*.mp3"
}
```

- `duration` 秒数（数字人成片时长，历史任务用 2）。
- 提交时前端还会塞一个 `__dhWorkspace` 大对象（UI 状态快照），**对接不需要**，只传上面三个字段即可。
- `source_video_url` / `source_audio_url` 必须是平台 CDN 上的 URL（先上传得到）。

## 任务状态

- `status`: queued / running / completed / failed
- `results`: JSON 字符串数组，元素是成片直链 `https://cdn.quantv.com/temp/*.mp4`
- `errorMsg`: 失败原因

## 注意

- 上传文件到 temp 目录**不扣积分**，只有 generate-video 扣。
- 成片在云端只保留 7 天，下载到本机长期可用。
- 数字人模型 id 可能随平台升级变化，实现里允许通过配置 `quantv_figure_id`（此处复用为 modelId）覆盖。
