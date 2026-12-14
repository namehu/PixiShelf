// 远端暂时不可用也可能返回 404 或非预期响应。仅放行人工重试，不改变 Worker 的自动重试策略。
export function canManuallyRetryIntakeFailure(item: {
  retryable?: boolean | null
  errorCode?: string | null
}): boolean {
  return (
    item.retryable === true || item.errorCode === 'REMOTE_NOT_FOUND' || item.errorCode === 'REMOTE_RESPONSE_INVALID'
  )
}
