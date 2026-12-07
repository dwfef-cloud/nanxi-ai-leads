const ACTIONS = Object.freeze({
  "post-comment": "发表主评",
  "reply-comment": "回复评论",
  "like-comment": "评论点赞",
  "like-video": "视频点赞",
  "favorite-video": "收藏视频",
  "send-dm": "发送私信",
  "follow-user": "关注用户",
  "share-profile": "分享主页",
  "share-comment": "分享评论",
  "copy-video-link": "复制视频链接",
  "search-video": "搜索视频",
  "read-comments": "读取评论",
  "filter-comment": "筛选评论",
  "classify-comment": "判定评论意向",
  "generate-comment": "生成评论",
  "profile-warmup": "主页养护",
  "profile-first": "主页首作互动",
});

const STATUSES = Object.freeze({
  sent_ok: "成功",
  sent_fail: "失败",
  skipped: "已跳过",
  uncertain: "结果待核验",
  blocked: "已拦截",
  failed: "失败",
  stopped: "已停止",
});

const REASONS = Object.freeze({
  existing_draft_or_editor_missing: "评论区已有草稿，或未找到评论输入框",
  comment_editor_missing_or_ambiguous: "未能唯一定位当前画面的评论输入框，未输入或发送",
  existing_draft_preserved: "已保留页面上的草稿",
  existing_dm_draft_preserved: "已保留私信草稿",
  target_not_found_in_recommend_feed: "在推荐流中未找到目标视频",
  recommend_feed_not_ready: "推荐流尚未就绪",
  recommend_feed_lost: "已离开推荐流",
  recommend_feed_scroll_unavailable: "推荐流暂时无法滚动",
  immersive_feed_navigation_unavailable: "当前页面不支持在推荐流中定位视频",
  invalid_target_video: "目标视频无效",
  comment_like_current_video_changed: "当前画面已离开目标视频",
  comment_not_found: "未找到目标评论",
  ambiguous_comment: "找到多条可能匹配的评论，无法唯一确认",
  like_control_ambiguous_or_missing: "未找到可唯一确认的点赞按钮",
  like_state_unknown: "无法确认当前点赞状态",
  like_control_obscured_or_disabled: "点赞按钮被遮挡或不可用",
  already_liked: "该评论已点赞",
  already_done: "该操作已完成",
  already_sent: "该操作此前已发送",
  already_followed: "该用户已关注",
  already_processed: "该目标已经处理过",
  uncertain_pending_manual: "上次操作结果待人工核对",
  other_account_history: "其他账号已对该视频评论或结果待核验",
  other_account_already_sent: "其他账号此前已提交该操作",
  other_account_uncertain_pending_manual: "其他账号的操作结果待人工核对",
  account_target_unavailable: "当前账号无法操作该目标",
  acceptance_attempt_consumed: "该操作已被授权额度拦截",
  target_attempt_consumed: "该目标的这项操作已尝试过，未重复执行",
  action_limit_consumed: "该动作本轮授权次数已用完",
  interaction_limit_consumed: "本轮互动总上限已用完",
  action_target_not_bound: "该操作没有绑定已确认的目标",
  receipt_verified: "已核验平台回执",
  receipt_and_visible_comment_verified: "已核验平台回执及评论显示",
  visible_own_comment_verified: "已核验当前账号发出的评论",
  receipt_hook_unavailable: "暂时无法读取平台回执",
  receipt_hook_failed: "暂时无法读取平台回执",
  comment_receipt_failed: "平台拒绝了本次评论，本轮写入已停止，请在该账号页面核对平台提示",
  comment_visible_but_not_own: "无法确认页面上的评论由当前账号发出",
  comment_like_receipt_and_state_verified: "已核验平台回执及点赞状态",
  state_transition_verified: "已核验操作后的状态变化",
  state_not_confirmed: "操作后的状态待核验",
  transport_outcome_unknown: "与桌面执行器通信中断，操作结果待核验",
  verification_required: "平台要求人工验证",
  page_or_account_not_verified: "无法核对当前页面或登录账号",
  stopped_or_identity_changed: "任务已停止，或页面、账号发生变化",
  stopped_or_identity_changed_after_click: "点击后任务停止，或页面、账号发生变化，结果待核验",
  scope_expired_or_stopped: "本次操作授权已到期，或任务已停止",
  stopped: "任务已停止",
  live_writes_disabled: "当前任务未获得该操作授权",
  control_not_verified: "未找到可安全确认的操作按钮",
  submit_not_verified: "未找到可安全确认的提交按钮",
  comment_entry_missing: "未找到评论入口",
  comment_page_not_visible: "评论区当前不可见",
  live_preview_not_visible: "执行画面当前不可见",
  live_preview_not_ready: "执行画面尚未就绪",
  draft_text_mismatch: "输入框中的内容与预期评论不符",
  unexpected_reply_context: "评论框处于非预期的回复状态",
  reply_context_missing: "未找到原评论的回复输入框",
  reply_reader_unavailable: "暂时无法读取原评论",
  reply_source_changed_or_missing: "原评论已变更或找不到",
  invalid_reply_target: "回复目标无效",
  invalid_comment: "评论内容不符合要求",
  invalid_comment_target: "评论目标信息不完整",
  comment_changed_before_click: "点击前目标评论已变化",
  comment_like_declined: "平台拒绝了本次点赞",
  comment_like_not_confirmed: "尚未确认点赞成功",
  comment_like_outcome_unknown: "点赞结果待核验",
  comment_like_preparation_failed: "准备点赞时出错",
  dm_receipt_verified: "已核验私信回执",
  message_visible_in_conversation: "已在会话中核验私信",
  dm_receipt_missing_no_retry: "私信回执待核验，已停止自动重试",
  dm_draft_or_recipient_changed: "私信草稿或接收人已发生变化",
  invalid_dm_target_or_text: "私信目标或内容无效",
  recipient_chat_not_verified: "无法核对私信会话",
  recipient_profile_not_verified: "无法核对接收人主页",
  profile_filter_or_identity_changed: "无法核对用户主页，或筛选条件不匹配",
  follow_control_not_verified: "未找到可确认的关注按钮",
  follow_target_changed: "关注目标或登录账号发生变化",
  follow_persisted_after_reload: "已核验关注状态",
  follow_state_unknown_no_retry: "关注状态待核验，已停止自动重试",
  native_share_source_missing: "未找到分享入口，或原评论已变化",
  share_recipient_missing_ambiguous_or_preselected: "无法唯一确认分享接收人",
  share_checkbox_not_verified: "未找到可核对的接收人选择框",
  share_selection_changed: "分享接收人、来源或账号已变化",
  native_card_receiver_and_receipt_verified: "已核验分享接收人及平台回执",
  share_receipt_missing_no_retry: "分享回执待核验，已停止自动重试",
  share_rejected: "平台拒绝了本次分享",
  social_page_not_verified: "无法核对互动页面",
  social_outcome_unknown_no_retry: "互动结果待核验，已停止自动重试",
  profile_qr_not_saved: "未能保存用户主页二维码",
  profile_qr_saved_share_not_sent: "已保存主页二维码，分享未发送",
  image_editor_changed: "附图时评论输入框发生了变化",
  image_upload_not_verified: "无法确认附图上传成功",
  image_upload_unavailable: "当前客户端无法上传附图",
  reviewed_image_changed: "已确认的图片发生变化",
  native_extras_not_verified: "无法核对评论框里的动图或提及账号",
  clipboard_mismatch: "无法核对剪贴板中的视频链接",
  link_copied_verified: "已核验复制的视频链接",
});

const actionName = action => Object.hasOwn(ACTIONS, action) ? ACTIONS[action] : "";
const resultLine = /^([a-z][a-z-]*)\s*[：:]\s*([a-z][a-z_]*)\s*(?:·\s*([\s\S]*))?$/;
const actionLine = /^(正在执行视频互动[：:]|正在执行第\d+\/\d+项[：:])\s*([a-z][a-z-]*)$/;
const actionSkipLine = /^([a-z][a-z-]*) 已跳过[：:]\s*([\s\S]*)$/;
const reasonLine = /^(此项已跳过，不计成功[：:]|动作失败或结果未确认，已停止且不会自动重试[：:]|动作失败，已停止且不会自动重试[：:]|结果待核验，已停止且不会自动重试[：:])\s*([\s\S]*)$/;
const technicalDetail = /[\p{Script=Han}]/u;

function reasonText(value) {
  const detail = value?.trim();
  if (!detail) return "";
  if (Object.hasOwn(REASONS, detail)) return REASONS[detail];
  return technicalDetail.test(detail) ? detail : "系统未提供可显示的详细原因";
}

export function localizeLeadgenLog(value) {
  const message = String(value ?? "");
  const result = message.match(resultLine);
  if (result) {
    const [, action, status, detail] = result;
    const label = actionName(action);
    if (label) {
      const statusText = Object.hasOwn(STATUSES, status) ? STATUSES[status] : "状态待核验";
      const reason = reasonText(detail);
      return reason ? `${label}：${statusText} · ${reason}` : `${label}：${statusText}`;
    }
  }

  const running = message.match(actionLine);
  if (running && actionName(running[2])) return running[1] + actionName(running[2]);

  const skipped = message.match(actionSkipLine);
  if (skipped && actionName(skipped[1])) return `${actionName(skipped[1])}已跳过：${reasonText(skipped[2])}`;

  const reason = message.match(reasonLine);
  if (reason) return reason[1] + reasonText(reason[2]);

  return message;
}

export function localizeLeadgenLogRow(row) {
  return { ...row, msg: localizeLeadgenLog(row.msg) };
}
