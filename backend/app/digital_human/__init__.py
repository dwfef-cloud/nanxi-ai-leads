"""数字人口播：双引擎（本机 MuseTalk / 聚合 AI 平台）统一任务层。

对外只有 service 里这几个函数，IPC 通道与测试都直接调它们，不碰 store/engines。

为什么不复用「视频创作」里的扣子工作流
--------------------------------------
扣子那 7 个流程是「参考爆款→复刻」，输入输出都是视频片段；数字人是
「形象+配音→口型同步」，成本模型（本地 GPU / 平台积分）和可取消性都不同。
硬塞进同一个 FLOWS 数组会让字段渲染、进度、计费三处都变形，所以独立成页，
入口仍挂在「视频创作」里，用户看到的是一处。
"""

from app.digital_human.service import (  # noqa: F401
    cancel,
    engines_status,
    import_video,
    list_tasks,
    render,
    settings_save,
    status,
    submit,
    to_publish,
)

__all__ = [
    "cancel",
    "engines_status",
    "import_video",
    "list_tasks",
    "render",
    "settings_save",
    "status",
    "submit",
    "to_publish",
]
