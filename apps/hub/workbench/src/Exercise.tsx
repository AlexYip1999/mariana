import { useLayoutEffect, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { ArrowRight, Play, X } from 'lucide-react'
import './Exercise.css'

// This preview is local to the dialog. It does not create agents, projects or work orders.
const frames = [
    ['核对方案', '文案和设计可以同时开工。校对需要等两份材料交齐。', '待批准', '待批准', '等待前置', '批准示例方案'],
    ['并行执行', '两位成员独立工作。完成后，校对员会收到两份交付。', '撰写中', '设计中', '等待交付', '查看初稿'],
    ['退回修改', '校对发现文案少了发布日期。退回文案，保留已通过的设计。', '缺少日期', '已通过', '退回文案', '退回示例文案'],
    ['重新交接', '文案补上了 12 月 28 日的发布日期，校对员重新核对。', '已补日期', '沿用初稿', '复核中', '查看新版'],
    ['验收交付', '新版公告与海报日期一致，校对已通过。请核对结果后验收。', '已修订', '已通过', '复核通过', '验收示例'],
    ['演练完成', '正式协作时，从单聊引用到团队，再选择项目、工作组并生成开工方案。', '已验收', '已验收', '已验收', '结束演练'],
]
export function Exercise() {
    const [step, set] = useState(-1)
    const ref = useRef<HTMLDialogElement>(null)
    const open = step >= 0
    useLayoutEffect(() => {
        if (!open) return
        const dialog = ref.current!
        dialog.showModal()
        return () => dialog.close()
    }, [open])
    const frame = frames[step]
    return <>
        <button type="button" className="exercise-start" onClick={() => set(0)}><Play size={14}/>体验离线协作</button>
        {open && createPortal(<dialog ref={ref} className="workbench-dialog exercise" aria-label="离线协作演练" onCancel={() => set(-1)}>
            <header><strong>新版本发布 · 离线示例</strong>
                <button type="button" aria-label="关闭演练" onClick={() => set(-1)}><X size={18}/></button></header>
            <progress max={frames.length} value={step + 1}/>
            <div aria-live="polite">
                <h2>{step+1} / {frames.length}　{frame[0]}</h2>
                <p>{frame[1]}</p>
                <div className="exercise-roles">
                    <div><span>文案编辑<b>{frame[2]}</b></span><span>视觉设计师<b>{frame[3]}</b></span></div>
                    <ArrowRight aria-hidden size={20}/>
                    <span>校对员<b>{frame[4]}</b></span>
                </div>
            </div>
            <small>仅预览流程，不创建项目、不调用模型。</small>
            <footer>
                <button type="button" className="btn" disabled={!step} onClick={() => set(step - 1)}>上一步</button>
                <button type="button" className="btn primary" onClick={() => set(step < frames.length-1 ? step+1 : -1)}>{frame[5]}</button>
            </footer>
        </dialog>, document.body)}
    </>
}
