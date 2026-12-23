"""平台自营账户与计费子系统（集中部署一套，多账号隔离）。

对外（客户）提供：激活码激活 / 登录、余额充值（套餐订单 + 卡密）、
按次计费（预扣 → 结算 / 失败退回）、四个自建创作模块（爆款复刻 / 视频创作 /
探店视频 / 数字人）的任务与作品、按 user_id 隔离的文件存储。

对运营方提供：激活码签发、充值订单确认、充值套餐、卡密、价目表、
上游 Key 池（上游平台 AI 的 Key，只存服务端、不下发客户）、收款设置。

模块划分：
  store.py     数据层（platform.db，独立于业务三库与 admin_console.db）
  service.py   业务规则（账号、账本、定价、作品、拼接）
  upstream.py  上游上游平台 AI models-api 客户端（Key 池 + mock）
  api.py       /api/platform/* 与 /api/platform/admin/* 路由
"""
