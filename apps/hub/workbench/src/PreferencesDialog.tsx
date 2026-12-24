import { useLayoutEffect, useRef, useState } from 'react'
import { Check, Keyboard, Monitor, Moon, RotateCcw, Sun, X } from 'lucide-react'
import { resetLayout, setPreferences, usePreference } from './preferences'
import './PreferencesDialog.css'

const modes = [['system', '跟随系统', Monitor], ['light', '浅色', Sun], ['dark', '深色', Moon]] as const
const accents = [['blue', '海蓝'], ['teal', '松石'], ['violet', '暮紫']] as const
const shortcuts = [
    ['切换工作台标签', 'Alt', '1 – 6'],
    ['搜索会话', 'Ctrl', 'K'],
    ['显示或隐藏会话列表', 'Alt', '['],
    ['显示或隐藏协作概览', 'Alt', ']'],
    ['外观与布局', 'Ctrl', ','],
    ...(window.marianaDesktop ? [
        ['快速打开', 'Ctrl', 'P'], ['待我处理', 'Ctrl', 'I'], ['新建窗口', 'Ctrl Shift', 'N'],
        ['关闭窗口（主窗口收至托盘）', 'Ctrl', 'W'], ['退出客户端', 'Ctrl', 'Q'],
    ] : []),
]

export function PreferencesDialog({ close }: { close: () => void }) {
    const [resume, setResume] = useState<boolean>()
    const [error, setError] = useState(false)
    useLayoutEffect(() => {
        const desktop = window.marianaDesktop
        if (!desktop) return
        void desktop.state().then(s => setResume(s.resume))
        return desktop.onState(s => setResume(s.resume))
    }, [])
    const mode = usePreference('mode')
    const accent = usePreference('accent')
    const ref = useRef<HTMLDialogElement>(null)
    useLayoutEffect(() => {
        const dialog = ref.current!
        dialog.showModal()
        return () => dialog.close()
    }, [])

    return <dialog className="workbench-dialog appearance" aria-label="外观与布局" ref={ref} onCancel={close}>
        <header><h2>外观与布局</h2><button aria-label="关闭设置" onClick={close}><X size={18}/></button></header>
        <fieldset><legend>界面模式</legend>
            <div className="appearance-modes">{modes.map(([id, name, Icon]) =>
                <button key={id} aria-pressed={mode === id} onClick={() => setPreferences({ mode: id })}>
                    <span aria-hidden data-mode={id}><i/><i/><i/></span>
                    <Icon size={15}/>{name}
                </button>)}</div>
        </fieldset>
        <fieldset><legend>主题色</legend>
            <div className="appearance-colors">{accents.map(([id, name]) =>
                <button key={id} aria-pressed={accent === id} onClick={() => setPreferences({ accent: id })}>
                    <i data-color={id}>{accent === id && <Check size={14} strokeWidth={2.5}/>}</i>{name}
                </button>)}</div>
        </fieldset>
        <div className="appearance-layout">
            <div><strong>分栏布局</strong><p>拖动分隔线调整宽度，双击可还原。布局会保存在本机。</p></div>
            <button className="btn" onClick={resetLayout}><RotateCcw size={14}/>恢复默认布局</button>
        </div>
        {resume !== undefined && <label className="appearance-layout">
            <span>启动时继续主窗口上次的会话</span>
            <input type="checkbox" checked={resume} onChange={async e => {
                const next = e.target.checked
                setResume(next)
                const saved = await window.marianaDesktop?.resume(next).catch(() => false)
                if (!saved) setResume(!next)
                setError(!saved)
            }}/>
        </label>}
        {error && <p role="alert">无法保存启动偏好，请检查本机配置目录。</p>}
        <h3><Keyboard size={17}/>快捷键</h3>
        <dl>{shortcuts.map(([action, key, other]) =>
            <div key={action}><dt>{action}</dt><dd><kbd>{key}</kbd><kbd>{other}</kbd></dd></div>)}</dl>
    </dialog>
}
