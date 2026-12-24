import { useLayoutEffect, useRef, useState } from 'react'
import { setPreferences, usePreference } from './preferences'
import './PaneHandle.css'

// Each side has a width budget, leaving the central workspace usable when
// both sides are maximised. A width of zero restores the responsive CSS rule.
const panes = {
    chat: ['会话列表', 'left', 224, 440, .30],
    overview: ['协作概览', 'right', 256, 460, .30],
    project: ['项目与任务', 'left', 224, 440, .31],
    inspector: ['组织详情', 'right', 248, 480, .45],
    'hive-list': ['协作任务', 'left', 220, 400, .26],
    'hive-info': ['协作详情', 'right', 260, 440, .32],
} as const

export function PaneHandle({ pane }: { pane: keyof typeof panes }) {
    const [name, side, min, limit, proportion] = panes[pane]
    const width = usePreference(pane)
    const ref = useRef<HTMLDivElement>(null)
    const drag = useRef<{ x: number; start: number; next: number } | null>(null)
    const [size, setSize] = useState<{ value: number; max: number }>({ value: min, max: limit })
    const property = '--' + pane + '-width'
    const direction = side === 'left' ? 1 : -1
    const clamp = (n: number) => Math.max(min, Math.min(size.max, Math.round(n)))
    const save = (n: number) => setPreferences({ [pane]: n })

    useLayoutEffect(() => {
        const handle = ref.current!
        const container = handle.parentElement!
        function measure() {
            const bounds = container.getBoundingClientRect()
            if (!bounds.width || !handle.offsetWidth) return
            const max = Math.max(min, Math.min(limit, Math.floor(bounds.width * proportion)))
            if (!drag.current) {
                if (width) container.style.setProperty(property, Math.max(min, Math.min(width, max)) + 'px')
                else container.style.removeProperty(property)
            }
            const grip = handle.getBoundingClientRect()
            const center = grip.left + grip.width / 2
            const value = Math.round(side === 'left' ? center - bounds.left : bounds.right - center)
            setSize({ value, max: Math.max(value, max) })
        }
        measure()
        const observer = new ResizeObserver(measure)
        observer.observe(container)
        observer.observe(handle)
        return () => {
            observer.disconnect()
            container.style.removeProperty(property)
        }
    }, [side, min, limit, proportion, property, width])

    return <div ref={ref} className="hub-handle" data-pane={pane} data-side={side} role="separator"
        aria-label={'调整' + name + '宽度'} aria-orientation="vertical" title="拖动调整宽度，双击重置"
        tabIndex={0} aria-valuemin={min} aria-valuemax={size.max} aria-valuenow={size.value}
        aria-valuetext={size.value + ' 像素'}
        onDoubleClick={() => save(0)}
        onKeyDown={event => {
            const delta = event.shiftKey ? 32 : 8
            if (event.key === 'ArrowLeft') save(clamp(size.value - direction * delta))
            else if (event.key === 'ArrowRight') save(clamp(size.value + direction * delta))
            else if (event.key === 'Home') save(min)
            else if (event.key === 'End') save(size.max)
            else if (event.key === 'Enter') save(0)
            else return
            event.preventDefault()
        }}
        onPointerDown={event => {
            if (!event.isPrimary || event.button !== 0) return
            drag.current = { x: event.clientX, start: size.value, next: size.value }
            event.currentTarget.setPointerCapture(event.pointerId)
        }}
        onPointerMove={event => {
            const start = drag.current
            if (!start || !event.currentTarget.hasPointerCapture(event.pointerId)) return
            start.next = clamp(start.start + direction * (event.clientX - start.x))
            event.currentTarget.parentElement!.style.setProperty(property, start.next + 'px')
        }}
        onLostPointerCapture={event => {
            const end = drag.current
            drag.current = null
            if (end && end.next !== end.start) save(end.next)
            else if (!width) event.currentTarget.parentElement?.style.removeProperty(property)
        }}/>
}
