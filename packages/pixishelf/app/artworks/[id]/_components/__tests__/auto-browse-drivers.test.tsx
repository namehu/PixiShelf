import { act, cleanup, renderHook } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { useArtworkAutoBrowseStore as store, AUTO_BROWSE_STORAGE_KEY } from '@/store/use-artwork-auto-browse-store'
import type { ArtworkImageResponseDto } from '@/schemas/artwork.dto'
import { useArtworkSlideshow } from '../use-artwork-slideshow'
import { useArtworkAutoScroll } from '../use-artwork-auto-scroll'
import { useAutoBrowseInterruption } from '../use-auto-browse-interruption'

beforeEach(() => {
  vi.useFakeTimers()
  store.getState().initialize(1)
  store.getState().setPreferences({ scrollSpeed: 40, slideSeconds: 0.5, loop: false })
  localStorage.clear()
})
afterEach(() => {
  cleanup()
  vi.useRealTimers()
  vi.restoreAllMocks()
  document.body.innerHTML = ''
})

describe('slideshow clock', () => {
  function setup() {
    const onNext = vi.fn()
    const onFirst = vi.fn()
    store.getState().start('slideshow')
    const props = {
      index: 0,
      count: 3,
      ready: false,
      error: false,
      blocked: false,
      transitioning: false,
      enabled: true,
      onNext,
      onFirst
    }
    const hook = renderHook((options) => useArtworkSlideshow(options), { initialProps: props })
    return { ...hook, props, onNext, onFirst }
  }
  it('waits for readiness and transitions before the full 200ms dwell, and cancels on pause', () => {
    store.getState().setPreferences({ slideSeconds: 0.2 })
    const { rerender, props, onNext } = setup()
    act(() => vi.advanceTimersByTime(1000))
    rerender({ ...props, ready: true, transitioning: true })
    act(() => vi.advanceTimersByTime(1000))
    expect(onNext).not.toHaveBeenCalled()
    rerender({ ...props, ready: true })
    act(() => vi.advanceTimersByTime(199))
    expect(onNext).not.toHaveBeenCalled()
    act(() => store.getState().pause())
    act(() => vi.advanceTimersByTime(1000))
    expect(onNext).not.toHaveBeenCalled()
    act(() => store.getState().resume())
    act(() => vi.advanceTimersByTime(199))
    expect(onNext).not.toHaveBeenCalled()
    act(() => vi.advanceTimersByTime(1))
    expect(onNext).toHaveBeenCalledOnce()
  })

  it('waits for decoding and transitions, then gives the image a full interval', () => {
    const { rerender, props, onNext } = setup()
    act(() => vi.advanceTimersByTime(10000))
    expect(onNext).not.toHaveBeenCalled()
    rerender({ ...props, ready: true, transitioning: true })
    act(() => vi.advanceTimersByTime(10000))
    expect(onNext).not.toHaveBeenCalled()
    rerender({ ...props, ready: true })
    act(() => vi.advanceTimersByTime(499))
    expect(onNext).not.toHaveBeenCalled()
    act(() => vi.advanceTimersByTime(1))
    expect(onNext).toHaveBeenCalledTimes(1)
  })
  it('cancels immediately on pause and restarts the full interval on resume', () => {
    const { rerender, props, onNext } = setup()
    rerender({ ...props, ready: true })
    act(() => vi.advanceTimersByTime(400))
    act(() => store.getState().pause())
    act(() => vi.advanceTimersByTime(10000))
    expect(onNext).not.toHaveBeenCalled()
    act(() => store.getState().resume())
    act(() => vi.advanceTimersByTime(499))
    expect(onNext).not.toHaveBeenCalled()
    act(() => vi.advanceTimersByTime(1))
    expect(onNext).toHaveBeenCalledTimes(1)
  })
  it('pauses on errors and zoom and does not resume merely because loading succeeds', () => {
    const { rerender, props, onNext } = setup()
    rerender({ ...props, error: true })
    expect(store.getState()).toMatchObject({ status: 'paused', reason: 'error' })
    rerender({ ...props, ready: true })
    act(() => vi.advanceTimersByTime(10000))
    expect(onNext).not.toHaveBeenCalled()
    act(() => store.getState().resume())
    rerender({ ...props, ready: true, blocked: true })
    expect(store.getState()).toMatchObject({ status: 'paused', reason: 'zoom' })
  })
  it('stops at the end, loops only when enabled, and cleans up on unmount', () => {
    const { rerender, props, onFirst, onNext, unmount } = setup()
    rerender({ ...props, index: 2, ready: true })
    act(() => vi.advanceTimersByTime(500))
    expect(store.getState().status).toBe('ended')
    expect(onFirst).not.toHaveBeenCalled()
    act(() => {
      store.getState().setPreferences({ loop: true })
      store.getState().resume()
    })
    act(() => vi.advanceTimersByTime(500))
    expect(onFirst).toHaveBeenCalledTimes(1)
    rerender({ ...props, index: 0, ready: true })
    unmount()
    act(() => vi.advanceTimersByTime(500))
    expect(onNext).not.toHaveBeenCalled()
  })
  it('rejects a timer from a different artwork session', () => {
    const { rerender, props, onNext } = setup()
    rerender({ ...props, ready: true })
    act(() => {
      store.getState().initialize(2)
      store.getState().start('scroll')
    })
    act(() => vi.advanceTimersByTime(10000))
    expect(onNext).not.toHaveBeenCalled()
  })
})

describe('scroll driver', () => {
  function setup({ status = 'ready', video = false, animated = false, height = 2000, expanded = true } = {}) {
    let scrollY = 0
    Object.defineProperty(window, 'scrollY', { configurable: true, get: () => scrollY })
    Object.defineProperty(window, 'innerHeight', { configurable: true, value: 800 })
    vi.spyOn(window, 'scrollTo').mockImplementation((options: number | ScrollToOptions) => {
      if (typeof options === 'object') scrollY = Math.round(options.top ?? 0)
    })
    const container = document.createElement('div')
    container.innerHTML = `<div data-index="0"><div data-preview-status="${status}" data-animation-duration-ms="5000"></div></div>`
    document.body.append(container)
    const rect = () => ({
      top: -scrollY,
      bottom: height - scrollY,
      height,
      width: 600,
      left: 0,
      right: 600,
      x: 0,
      y: -scrollY,
      toJSON() {}
    })
    vi.spyOn(container, 'getBoundingClientRect').mockImplementation(rect)
    vi.spyOn(container.firstElementChild!, 'getBoundingClientRect').mockImplementation(rect)
    const frames = new Map<number, FrameRequestCallback>()
    let id = 0
    vi.spyOn(window, 'requestAnimationFrame').mockImplementation((callback) => {
      frames.set(++id, callback)
      return id
    })
    vi.spyOn(window, 'cancelAnimationFrame').mockImplementation((frame) => {
      frames.delete(frame)
    })
    const advance = (time: number) =>
      act(() => {
        const pending = [...frames.values()]
        frames.clear()
        pending.forEach((callback) => callback(time))
      })
    const expand = vi.fn()
    const images = [
      {
        id: 1,
        path: video ? '/1.mp4' : animated ? '/1.webp' : '/1.jpg',
        mediaType: video ? 'video' : 'image',
        isAnimated: animated
      }
    ] as ArtworkImageResponseDto[]
    const props = { containerRef: { current: container }, images, expanded, expand }
    store.getState().start('scroll')
    const hook = renderHook((options) => useArtworkAutoScroll(options), { initialProps: props })
    return { ...hook, props, container, expand, advance, frames, getY: () => scrollY }
  }
  it('expands the list before starting', () => {
    const { expand, frames } = setup({ expanded: false })
    expect(expand).toHaveBeenCalledTimes(1)
    expect(frames.size).toBe(0)
  })
  it('accumulates fractional low-speed movement and clamps long frames', () => {
    const { advance, getY } = setup()
    act(() => store.getState().setPreferences({ scrollSpeed: 50 }))
    for (let time = 0; time <= 1000; time += 10) advance(time)
    expect(getY()).toBe(50)
    advance(100000)
    expect(getY()).toBeLessThanOrEqual(54)
  })
  it('covers whole-pixel scroll rounding with a sub-pixel offset so low speeds move every frame', () => {
    const { advance, getY, container, unmount } = setup()
    act(() => store.getState().setPreferences({ scrollSpeed: 50 }))
    const visual = () => getY() - Number(container.style.transform.match(/-?[\d.]+/)?.[0] ?? 0)
    advance(0)
    let previous = visual()
    for (let frame = 1; frame <= 60; frame++) {
      advance((frame * 1000) / 60)
      expect(visual() - previous).toBeCloseTo(50 / 60, 1)
      // 整数位置也不能撤销合成层，否则会反复触发整层重绘。
      expect(container.style.willChange).toBe('transform')
      expect(container.style.transform).toMatch(/^translateY\(/)
      previous = visual()
    }
    unmount()
    expect(container.style.willChange).toBe('')
    expect(container.style.transform).toBe('')
  })
  it('keeps 500 px/s continuous across 60 Hz frames without repeated item layout reads', () => {
    const { advance, getY, container } = setup()
    act(() => store.getState().setPreferences({ scrollSpeed: 500 }))
    const measure = vi.mocked(container.firstElementChild!.getBoundingClientRect)
    measure.mockClear()
    let previous = 0
    for (let frame = 0; frame <= 60; frame++) {
      advance((frame * 1000) / 60)
      if (frame > 0) expect(getY() - previous).toBeGreaterThanOrEqual(8)
      previous = getY()
    }
    expect(getY()).toBe(500)
    expect(measure).toHaveBeenCalledTimes(61)
  })
  it('waits for media, continues on load and pauses on an error', () => {
    const { advance, getY, container } = setup({ status: 'loading' })
    advance(0)
    advance(50)
    expect(store.getState().status).toBe('waiting')
    expect(getY()).toBe(0)
    container.querySelector('[data-preview-status]')!.setAttribute('data-preview-status', 'ready')
    advance(100)
    expect(store.getState().status).toBe('running')
    expect(getY()).toBeGreaterThan(0)
    container.querySelector('[data-preview-status]')!.setAttribute('data-preview-status', 'error')
    advance(150)
    expect(store.getState()).toMatchObject({ status: 'paused', reason: 'error' })
  })
  it('pauses once at a video and allows explicit continuation', () => {
    const { advance, getY } = setup({ video: true })
    advance(0)
    expect(store.getState()).toMatchObject({ status: 'paused', reason: 'video' })
    act(() => store.getState().resume())
    advance(50)
    advance(100)
    expect(getY()).toBeGreaterThan(0)
    expect(store.getState().status).toBe('running')
  })
  it('ends at the measured media bottom and never scrolls further', () => {
    const { advance, getY } = setup({ height: 800 })
    advance(0)
    expect(store.getState().status).toBe('ended')
    advance(10000)
    expect(getY()).toBe(0)
  })
  it('waits for player readiness and completion, then continues once per cycle', () => {
    const { advance, getY } = setup({ animated: true })
    advance(0)
    expect(store.getState()).toMatchObject({ activeAnimationId: 1, status: 'waiting' })
    advance(10000)
    expect(getY()).toBe(0)
    act(() => store.getState().animationReady(1))
    advance(10001)
    expect(store.getState().status).toBe('running')
    advance(12300)
    expect(getY()).toBe(0)
    act(() => store.getState().finishAnimation(1))
    advance(12351)
    expect(getY()).toBeGreaterThan(0)
    expect(store.getState()).toMatchObject({ activeAnimationId: null, completedAnimationIds: [1], skippedIds: [] })
  })
  it('retains the playback attempt on pause and resume', () => {
    const { advance, unmount } = setup({ animated: true })
    advance(0)
    const attempt = store.getState().animationAttempt
    act(() => store.getState().pause('hidden'))
    expect(store.getState()).toMatchObject({ activeAnimationId: 1, animationPhase: 'paused' })
    act(() => store.getState().resume())
    advance(1)
    expect(store.getState().activeAnimationId).toBe(1)
    expect(store.getState().animationAttempt).toBe(attempt)
    unmount()
    expect(store.getState().activeAnimationId).toBeNull()
  })
  it('plays the final animation before ending and replays it on the next loop', () => {
    const { advance } = setup({ animated: true, height: 800 })
    act(() => store.getState().setPreferences({ loop: true }))
    advance(0)
    advance(5000)
    expect(store.getState().activeAnimationId).toBe(1)
    act(() => store.getState().finishAnimation(1))
    advance(5001)
    advance(7001)
    expect(store.getState().completedAnimationIds).toEqual([])
    advance(7002)
    expect(store.getState().activeAnimationId).toBe(1)
  })
  it('keeps an animation failure paused until skip and resume', () => {
    const { advance, getY } = setup({ animated: true })
    advance(0)
    act(() => store.getState().pause('error'))
    advance(1)
    expect(store.getState()).toMatchObject({ status: 'paused', reason: 'error', activeAnimationId: null })
    act(() => {
      store.getState().skip(1)
      store.getState().resume()
    })
    advance(2)
    advance(52)
    expect(getY()).toBeGreaterThan(0)
  })
  it('does not auto-play static or unconfirmed WebP files', () => {
    const { advance, props, rerender, getY } = setup()
    rerender({
      ...props,
      images: [{ ...props.images[0]!, path: '/static.webp', isAnimated: false, webpAnimationStatus: 0 }]
    })
    advance(0)
    advance(50)
    expect(getY()).toBeGreaterThan(0)
    expect(store.getState().activeAnimationId).toBeNull()
  })
  it('does not let an adjacent unloaded preview delay the current animation clock', () => {
    const { advance, props, rerender, container } = setup({ animated: true })
    const next = document.createElement('div')
    next.dataset.index = '1'
    next.innerHTML = '<div data-preview-status="loading"></div>'
    next.getBoundingClientRect = () => ({ top: 600, bottom: 1000, width: 600, height: 400 }) as DOMRect
    container.append(next)
    rerender({ ...props, images: [...props.images, { id: 2, path: '/2.jpg' } as ArtworkImageResponseDto] })
    advance(0)
    act(() => store.getState().animationReady(1))
    advance(1)
    act(() => store.getState().finishAnimation(1))
    advance(5001)
    expect(store.getState()).toMatchObject({ activeAnimationId: null, completedAnimationIds: [1] })
    advance(5002)
    expect(store.getState().status).toBe('running')
    next.getBoundingClientRect = () => ({ top: 400, bottom: 800, width: 600, height: 400 }) as DOMRect
    advance(5003)
    expect(store.getState().status).toBe('waiting')
  })
  it('plays short animations in reading order even when the viewport center is on a video', () => {
    const { advance, props, rerender, container } = setup({ animated: true })
    vi.spyOn(container.firstElementChild!, 'getBoundingClientRect').mockImplementation(
      () =>
        ({
          top: 0,
          bottom: 100,
          width: 600,
          height: 100
        }) as DOMRect
    )
    const next = document.createElement('div')
    next.dataset.index = '1'
    next.getBoundingClientRect = () => ({ top: 100, bottom: 2000, width: 600, height: 1900 }) as DOMRect
    container.append(next)
    rerender({
      ...props,
      images: [...props.images, { id: 2, path: '/2.mp4', mediaType: 'video' } as ArtworkImageResponseDto]
    })
    advance(0)
    expect(store.getState()).toMatchObject({ activeAnimationId: 1, status: 'waiting' })
    act(() => store.getState().animationReady(1))
    advance(1)
    act(() => store.getState().finishAnimation(1))
    advance(5001)
    advance(5002)
    expect(store.getState()).toMatchObject({ activeAnimationId: null, status: 'paused', reason: 'video' })
  })
  it('does not end on an unloaded final image and clears pending frames on exit', () => {
    const { advance, frames, unmount } = setup({ height: 800, status: 'loading' })
    advance(0)
    expect(store.getState().status).toBe('waiting')
    expect(frames.size).toBe(1)
    unmount()
    expect(frames.size).toBe(0)
  })

  function setupRows(rows: { height: number; status?: string }[]) {
    const result = setup({ height: rows.reduce((sum, row) => sum + row.height, 0) })
    result.container.replaceChildren()
    let offset = 0
    const images = rows.map((row, index) => {
      const start = offset
      offset += row.height
      const node = document.createElement('div')
      node.dataset.index = String(index)
      node.innerHTML = `<div data-preview-status="${row.status ?? 'ready'}"></div>`
      node.getBoundingClientRect = () =>
        ({
          top: start - result.getY(),
          bottom: start + row.height - result.getY(),
          height: row.height,
          width: 600
        }) as DOMRect
      result.container.append(node)
      return { id: index + 1, path: `/${index + 1}.jpg`, mediaType: 'image' } as ArtworkImageResponseDto
    })
    result.rerender({ ...result.props, images })
    return { ...result, images }
  }

  it('passes a loading edge and waits only when its top reaches the reading center', () => {
    const { advance, getY } = setupRows([{ height: 799 }, { height: 1000, status: 'loading' }])
    act(() => store.getState().setPreferences({ scrollSpeed: 800 }))
    advance(0)
    for (let time = 64; time <= 640; time += 64) advance(time)
    expect(getY()).toBe(399)
    expect(store.getState()).toMatchObject({ status: 'waiting', currentMediaId: 2 })
  })

  it('cannot step over an unloaded short image even on a long frame', () => {
    const { advance, getY, container } = setupRows([
      { height: 410 },
      { height: 1, status: 'loading' },
      { height: 2000 }
    ])
    act(() => store.getState().setPreferences({ scrollSpeed: 800 }))
    advance(0)
    advance(10000)
    expect(getY()).toBe(10)
    advance(20000)
    expect(store.getState().status).toBe('waiting')
    container.children[1]!.firstElementChild!.setAttribute('data-preview-status', 'ready')
    advance(20016)
    expect(getY()).toBe(23)
    expect(store.getState().status).toBe('running')
  })

  it('waits for a final short image below the center before ending or starting the loop dwell', () => {
    const { advance, container } = setupRows([{ height: 600 }, { height: 100, status: 'loading' }])
    act(() => store.getState().setPreferences({ loop: true }))
    advance(0)
    advance(10000)
    expect(store.getState()).toMatchObject({ status: 'waiting', currentMediaId: 2 })
    container.children[1]!.firstElementChild!.setAttribute('data-preview-status', 'ready')
    advance(10001)
    advance(12000)
    expect(store.getState().status).toBe('running')
    act(() => store.getState().setPreferences({ loop: false }))
    advance(12001)
    expect(store.getState().status).toBe('ended')
  })

  it('pauses on a visible error below the center and requires explicit continuation after loading', () => {
    const { advance, getY, container, frames } = setupRows([{ height: 799 }, { height: 1000, status: 'error' }])
    advance(0)
    expect(store.getState()).toMatchObject({ status: 'paused', reason: 'error', currentMediaId: 2 })
    container.children[1]!.firstElementChild!.setAttribute('data-preview-status', 'ready')
    advance(10000)
    expect(getY()).toBe(0)
    expect(frames.size).toBe(0)
    act(() => store.getState().resume())
    advance(10001)
    advance(10051)
    expect(getY()).toBeGreaterThan(0)
  })

  it('does not alternate current media on every waiting frame', () => {
    const { advance } = setupRows([{ height: 300, status: 'loading' }, { height: 2000 }])
    advance(0)
    const changes: number[] = []
    const unsubscribe = store.subscribe((state, previous) => {
      if (state.currentMediaId !== previous.currentMediaId) changes.push(state.currentMediaId!)
    })
    advance(16)
    advance(32)
    expect(store.getState().currentMediaId).toBe(1)
    expect(changes).toEqual([])
    unsubscribe()
  })
})

describe('human takeover', () => {
  it('limits tap exemptions to fullscreen likes and media, while movement and other controls still pause', () => {
    renderHook(() => useAutoBrowseInterruption(4))
    document.body.insertAdjacentHTML('beforeend', `
      <div data-preview-like-shortcut>
        <div class="swiper-zoom-container"><img alt="preview" /><button>media control</button></div>
        <button data-media-mark="like"><span>like</span></button>
        <button data-media-mark="bookmark">bookmark</button>
        <button data-handle>handle</button>
      </div>
      <div class="swiper-zoom-container"><img alt="detail" /></div>
      <button data-media-mark="like">detail like</button>
    `)
    const previewImage = document.querySelector('[alt="preview"]')!
    const likeIcon = document.querySelector('[data-preview-like-shortcut] [data-media-mark="like"] span')!
    for (const target of [previewImage, likeIcon]) {
      act(() => store.getState().start('slideshow'))
      act(() => target.dispatchEvent(new Event('pointerdown', { bubbles: true })))
      expect(store.getState().status).toBe('running')
      act(() => target.dispatchEvent(new Event('touchmove', { bubbles: true })))
      expect(store.getState().status).toBe('paused')
    }
    for (const target of document.querySelectorAll('[alt="detail"], button:not([data-auto-browse-controls])')) {
      if (target.contains(likeIcon)) continue
      act(() => store.getState().start('slideshow'))
      act(() => target.dispatchEvent(new Event('pointerdown', { bubbles: true })))
      expect(store.getState().status).toBe('paused')
    }
    act(() => store.getState().start('slideshow'))
    act(() => previewImage.dispatchEvent(new Event('wheel', { bubbles: true })))
    expect(store.getState().status).toBe('paused')
  })

  it('pauses keyboard navigation even when a preview button has focus', () => {
    renderHook(() => useAutoBrowseInterruption(4))
    const button = document.createElement('button')
    document.body.append(button)
    button.focus()
    act(() => store.getState().start('slideshow'))
    act(() => button.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true })))
    expect(store.getState().status).toBe('paused')
  })
  it('restores saved preferences before initialization and pauses for input, not scroll events', () => {
    localStorage.setItem(
      AUTO_BROWSE_STORAGE_KEY,
      JSON.stringify({ version: 0, state: { scrollSpeed: 80, slideSeconds: 8, loop: true } })
    )
    const { unmount } = renderHook(() => useAutoBrowseInterruption(4))
    expect(store.getState()).toMatchObject({
      artworkId: 4,
      scrollSpeed: 100,
      slideSeconds: 3,
      loop: true,
      status: 'idle'
    })
    act(() => store.getState().start('scroll'))
    act(() => document.dispatchEvent(new Event('scroll')))
    expect(store.getState().status).toBe('running')
    act(() => document.dispatchEvent(new Event('wheel')))
    expect(store.getState().status).toBe('paused')
    act(() => store.getState().resume())
    act(() => window.dispatchEvent(new Event('pagehide')))
    expect(store.getState()).toMatchObject({ status: 'paused', reason: 'hidden' })
    unmount()
    expect(store.getState()).toMatchObject({ artworkId: null, status: 'idle', scrollSpeed: 100 })
  })
})
