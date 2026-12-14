import { describe, expect, it } from 'vitest'
import {
  analyzeArchiveUrlInput,
  isRetryableIntakeItem,
  isEnqueueableIntakeItem,
  isSelectableIntakeItem,
  archiveIntakeStatusLabel,
  archiveIntakeItemHref,
  archiveReplacementNotice,
  archiveTaskHref,
  clearArchiveIntakeItemHref,
  countArchiveIntakeActions,
  getOrCreateArchiveCommandKey,
  reconcileArchiveIntakeSelection,
  releaseArchiveCommandKey,
  updateArchiveIntakeSelection,
  type ArchiveIntakeSelectionItem,
  type ArchiveIntakeSelectionState
} from '../archive-intake-view-state'

const emptySelection = (): ArchiveIntakeSelectionState => ({
  selectedIds: new Set(),
  manuallyDeselectedIds: new Set(),
  qualityById: new Map()
})

describe('archive intake view state', () => {
  it('classifies non-empty input without hiding duplicate or invalid lines', () => {
    const analysis = analyzeArchiveUrlInput(`
https://e-hentai.org/g/123/token/
not-a-url
https://e-hentai.org/g/123/token/
https://example.com/g/456/token/
https://e-hentai.org/s/page/123-1
`)

    expect(analysis).toMatchObject({
      nonEmptyCount: 5,
      validCount: 3,
      invalidCount: 2,
      duplicateCount: 1,
      overLimitCount: 0
    })
    expect(analysis.lines.map((line) => line.raw.trim())).toHaveLength(5)
  })

  it('keeps a manual deselection stable across polling and removes off-page state', () => {
    const readyNew: ArchiveIntakeSelectionItem = { id: 'new', status: 'READY', resolutionKind: 'NEW' }
    const readyUnchanged: ArchiveIntakeSelectionItem = {
      id: 'unchanged',
      status: 'READY',
      resolutionKind: 'UNCHANGED'
    }
    let state = reconcileArchiveIntakeSelection([readyNew, readyUnchanged], emptySelection())
    expect([...state.selectedIds]).toEqual(['new'])

    state = updateArchiveIntakeSelection(state, 'new', false)
    state = reconcileArchiveIntakeSelection([readyNew, readyUnchanged], state)
    expect(state.selectedIds.has('new')).toBe(false)
    expect(state.manuallyDeselectedIds.has('new')).toBe(true)

    state = reconcileArchiveIntakeSelection([readyUnchanged], state)
    expect(state.manuallyDeselectedIds.has('new')).toBe(false)
    expect(state.qualityById.has('new')).toBe(false)
  })

  it('counts only currently legal actions from a mixed selection', () => {
    const items: ArchiveIntakeSelectionItem[] = [
      { id: 'ready', status: 'READY', resolutionKind: 'UPDATE' },
      { id: 'stale', status: 'STALE', resolutionKind: 'NEW' },
      { id: 'failed', status: 'FAILED', resolutionKind: null, retryable: true },
      { id: 'permanent-failure', status: 'FAILED', resolutionKind: null, retryable: false },
      { id: 'active-task', status: 'READY', resolutionKind: 'ACTIVE_TASK' }
    ]

    expect(countArchiveIntakeActions(items, new Set(items.map((item) => item.id)))).toEqual({
      enqueue: 1,
      cancel: 2,
      retry: 2
    })
  })

  it('requires an explicit selection for automatic updates and keeps their submitted quality', () => {
    const items: ArchiveIntakeSelectionItem[] = [
      { id: 'auto-new', status: 'READY', resolutionKind: 'NEW', downloadMode: 'AUTO' },
      { id: 'update', status: 'READY', resolutionKind: 'UPDATE', downloadMode: 'AUTO', selectedQuality: 'DISPLAY' },
      { id: 'skip', status: 'SKIPPED', resolutionKind: 'UNCHANGED', downloadMode: 'AUTO' },
      { id: 'manual', status: 'READY', resolutionKind: 'NEW', downloadMode: 'MANUAL', selectedQuality: 'DISPLAY' }
    ]
    const state = reconcileArchiveIntakeSelection(items, emptySelection())
    expect([...state.selectedIds]).toEqual(['manual'])
    expect(state.qualityById.get('update')).toBe('DISPLAY')
    expect(state.qualityById.get('manual')).toBe('DISPLAY')
    expect(state.qualityById.has('auto-new')).toBe(false)
    expect(state.qualityById.has('skip')).toBe(false)
    expect(countArchiveIntakeActions(items, new Set(items.map(({ id }) => id)))).toEqual({
      enqueue: 2,
      cancel: 2,
      retry: 0
    })
    expect(items.map(archiveIntakeStatusLabel)).toEqual(['正在处理归档', '待确认更新', '已跳过', '待确认下载'])
  })

  it.each(['REMOTE_NOT_FOUND', 'REMOTE_RESPONSE_INVALID'])('allows bulk retry for %s', (errorCode) => {
    const item: ArchiveIntakeSelectionItem = {
      id: 'missing',
      status: 'FAILED',
      resolutionKind: null,
      retryable: false,
      errorCode
    }
    const selection = { ...emptySelection(), selectedIds: new Set([item.id]) }
    const state = reconcileArchiveIntakeSelection([item], selection)
    expect([...state.selectedIds]).toEqual([item.id])
    expect(countArchiveIntakeActions([item], state.selectedIds)).toEqual({ enqueue: 0, cancel: 0, retry: 1 })
  })

  it('allows selecting a permanent failure for deletion without enabling direct retry', () => {
    const permanentFailure: ArchiveIntakeSelectionItem = {
      id: 'permanent',
      status: 'FAILED',
      resolutionKind: null,
      retryable: false
    }

    const state = reconcileArchiveIntakeSelection([permanentFailure], emptySelection())
    expect(state.selectedIds.size).toBe(0)
    const selected = reconcileArchiveIntakeSelection([permanentFailure], {
      ...state,
      selectedIds: new Set(['permanent'])
    })
    expect([...selected.selectedIds]).toEqual(['permanent'])
    expect(countArchiveIntakeActions([permanentFailure], new Set(['permanent']))).toEqual({
      enqueue: 0,
      cancel: 0,
      retry: 0
    })
  })

  it('builds safe item/task deep links and clears only the item locator', () => {
    expect(archiveIntakeItemHref('item/with spaces')).toBe('/admin/archive/inbox?itemId=item%2Fwith+spaces')
    expect(archiveTaskHref('task?private')).toBe('/admin/archive?taskId=task%3Fprivate')
    expect(clearArchiveIntakeItemHref('itemId=item-1&providerKey=e-hentai')).toBe(
      '/admin/archive/inbox?providerKey=e-hentai&tab=inbox'
    )
    expect(clearArchiveIntakeItemHref('itemId=item-1')).toBe('/admin/archive/inbox?tab=inbox')
  })

  it('reuses a command key after failure and releases it after success', () => {
    const keys = new Map<string, string>()
    const generated = ['key-1', 'key-2']
    const createKey = () => generated.shift()!
    const payload = [{ itemId: 'item-1', quality: 'ORIGINAL' }]

    expect(getOrCreateArchiveCommandKey(keys, 'ENQUEUE', payload, createKey)).toBe('key-1')
    expect(getOrCreateArchiveCommandKey(keys, 'ENQUEUE', payload, createKey)).toBe('key-1')
    releaseArchiveCommandKey(keys, 'ENQUEUE', payload)
    expect(getOrCreateArchiveCommandKey(keys, 'ENQUEUE', payload, createKey)).toBe('key-2')
  })

  it('reports the actual outcome when a corrected URL is not queued', () => {
    expect(archiveReplacementNotice({ acceptedCount: 1, duplicateCount: 0, rejectedCount: 0 }).tone).toBe('success')
    expect(archiveReplacementNotice({ acceptedCount: 0, duplicateCount: 1, rejectedCount: 0 })).toMatchObject({
      tone: 'info',
      title: '修正链接已在收件队列中'
    })
    expect(archiveReplacementNotice({ acceptedCount: 0, duplicateCount: 0, rejectedCount: 1 })).toMatchObject({
      tone: 'warning',
      title: '修正项目未进入解析队列'
    })
  })
})

it('does not reuse a historical intake without a source proof for retry or download', () => {
  expect(
    isRetryableIntakeItem({
      id: 'old',
      status: 'FAILED',
      resolutionKind: null,
      retryable: true,
      sourceIntentValid: false
    })
  ).toBe(false)
  expect(isRetryableIntakeItem({ id: 'old', status: 'STALE', resolutionKind: 'NEW', sourceIntentValid: false })).toBe(
    false
  )
  expect(isEnqueueableIntakeItem({ id: 'old', status: 'READY', resolutionKind: 'NEW', sourceIntentValid: false })).toBe(
    false
  )
})


it('keeps a historical READY item selectable for cancellation while blocking downloads', () => {
  const item = { id: 'old-ready', status: 'READY', resolutionKind: 'NEW', sourceIntentValid: false }
  expect(isSelectableIntakeItem(item)).toBe(true)
  expect(isEnqueueableIntakeItem(item)).toBe(false)
})
