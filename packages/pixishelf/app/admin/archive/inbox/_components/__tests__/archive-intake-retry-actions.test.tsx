import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { ArchiveIntakeRetryActions } from '../archive-intake-item-actions'

vi.mock('../archive-delete-failed-dialog', () => ({
  ArchiveDeleteFailedDialog: ({ disabled }: { disabled: boolean }) => <button disabled={disabled}>删除失败记录</button>
}))

describe('archive intake retry actions', () => {
  afterEach(() => cleanup())

  it('offers direct and corrected retries for a retryable failure', () => {
    const onRetry = vi.fn()
    const onReplace = vi.fn()

    render(
      <ArchiveIntakeRetryActions
        item={{ id: 'item-79', status: 'FAILED', retryable: true } as any}
        actionPending={false}
        retrying={false}
        onRetry={onRetry}
        onReplace={onReplace}
      />
    )

    fireEvent.click(screen.getByRole('button', { name: '直接重试' }))
    fireEvent.click(screen.getByRole('button', { name: '修改并重试' }))

    expect(onRetry).toHaveBeenCalledWith('item-79')
    expect(onReplace).toHaveBeenCalledWith('item-79')
  })

  it.each(['REMOTE_NOT_FOUND', 'REMOTE_RESPONSE_INVALID'])('allows direct retry for %s', (errorCode) => {
    const onRetry = vi.fn()
    render(
      <ArchiveIntakeRetryActions
        item={{
          id: 'missing',
          status: 'FAILED',
          resolutionKind: null,
          retryable: false,
          errorCode
        }}
        actionPending={false}
        retrying={false}
        onRetry={onRetry}
        onReplace={vi.fn()}
      />
    )
    fireEvent.click(screen.getByRole('button', { name: '直接重试' }))
    expect(onRetry).toHaveBeenCalledWith('missing')
  })

  it('requires a corrected link for a permanent failure', () => {
    render(
      <ArchiveIntakeRetryActions
        item={{ id: 'item-80', status: 'FAILED', retryable: false } as any}
        actionPending={false}
        retrying={false}
        onRetry={vi.fn()}
        onReplace={vi.fn()}
      />
    )

    expect(screen.queryByRole('button', { name: '直接重试' })).toBeNull()
    expect(screen.getByRole('button', { name: '修改并重试' })).toBeTruthy()
  })

  it('disables both actions while another intake mutation is pending', () => {
    render(
      <ArchiveIntakeRetryActions
        item={{ id: 'item-81', status: 'FAILED', retryable: true } as any}
        actionPending
        retrying
        onRetry={vi.fn()}
        onReplace={vi.fn()}
      />
    )

    expect((screen.getByRole('button', { name: '正在直接重试' }) as HTMLButtonElement).disabled).toBe(true)
    expect((screen.getByRole('button', { name: '修改并重试' }) as HTMLButtonElement).disabled).toBe(true)
  })

  it('offers a validated submitted URL without triggering retry', () => {
    render(
      <ArchiveIntakeRetryActions
        item={{ id: 'item-82', status: 'QUEUED', submittedUrl: 'https://e-hentai.org/g/123/token/' } as any}
        actionPending={false}
        retrying={false}
        onRetry={vi.fn()}
        onReplace={vi.fn()}
      />
    )

    const link = screen.getByRole('link', { name: '打开原站' })
    expect(link.getAttribute('href')).toBe('https://e-hentai.org/g/123/token/')
    expect(link.getAttribute('target')).toBe('_blank')
    expect(link.getAttribute('rel')).toBe('noopener noreferrer')
    expect(link.getAttribute('referrerpolicy')).toBe('no-referrer')
  })

  it('disables unavailable or untrusted submitted URLs', () => {
    render(
      <ArchiveIntakeRetryActions
        item={{ id: 'item-untrusted', status: 'QUEUED', submittedUrl: 'https://example.org/g/123/token/' } as any}
        actionPending={false}
        retrying={false}
        onRetry={vi.fn()}
        onReplace={vi.fn()}
      />
    )
    expect(screen.queryByRole('link', { name: '打开原站' })).toBeNull()
    const button = screen.getByRole('button', { name: '打开原站' })
    expect(button.hasAttribute('disabled')).toBe(true)
    expect(button.getAttribute('title')).toBe('来源地址不可用')
  })
})
