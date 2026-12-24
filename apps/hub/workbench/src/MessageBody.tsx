import { memo, useCallback, useEffect, useLayoutEffect, useRef, useState, type ReactNode } from 'react'
import { createPortal } from 'react-dom'
import { Check, CodeXml, Copy, Download, Expand, FileText, WrapText, X } from 'lucide-react'
import './MessageBody.css'

export function CopyButton({ text, label }: { text: string; label: string }) {
    const [notice, setNotice] = useState('')
    useEffect(() => {
        if (!notice) return
        const timer = window.setTimeout(() => setNotice(''), 2000)
        return () => window.clearTimeout(timer)
    }, [notice])
    return <button type="button" className="message-action" aria-label={label} title={label} onClick={async () => {
        try {
            await navigator.clipboard.writeText(text)
            setNotice('已复制')
        } catch {
            setNotice('请手动复制')
        }
    }}>
        {notice === '已复制' ? <Check size={14}/> : <Copy size={14}/>}
        <span aria-live="polite">{notice || label}</span>
    </button>
}

// A few token colours for common snippets. Matching never changes the source
// copied to the clipboard. Unknown languages and large files stay plain text.
function highlight(source: string, language: string) {
    if (source.length > 12000 || !/^(js|ts|jsx|tsx|javascript|typescript|json|java|c|c\+\+|cpp|c#|cs|go|rust|rs|py|python)$/i.test(language)) {
        return source
    }
    const token = /(\/\/[^\n]*|#[^\n]*)|("(?:[^"\\\n]|\\.)*"|'(?:[^'\\\n]|\\.)*')|\b(class|const|let|var|if|else|elif|from|import|export|function|await|async|def|return|for|in|while|new|int|void|bool|string|number|struct|public|private|static|type|interface|switch|case|break|fn|func|package|use|auto|throw|try|catch)\b|\b(true|false|null|True|False|None|\d+(?:\.\d+)?)\b/g
    const parts: ReactNode[] = []
    let cursor = 0
    for (const match of source.matchAll(token)) {
        if (parts.length > 1400) return source
        const kind = match[1] ? 'comment' : match[2] ? 'string' : match[3] ? 'keyword' : 'value'
        parts.push(source.slice(cursor, match.index), <span key={match.index} data-token={kind}>{match[0]}</span>)
        cursor = match.index + match[0].length
    }
    return [...parts, source.slice(cursor)]
}

function CodeBlock({ language, source }: { language: string; source: string }) {
    const [wrap, setWrap] = useState(false)
    return <div className="message-code">
        <div className="message-code-bar">
            <CodeXml size={15}/><b>{language || '代码'}</b>
            <button type="button" className="message-action" aria-label="自动换行" title="自动换行"
                aria-pressed={wrap} onClick={() => setWrap(!wrap)}><WrapText size={15}/></button>
            <CopyButton text={source} label="复制代码"/>
        </div>
        <pre tabIndex={0} data-wrap={wrap || undefined}><code>{highlight(source, language)}</code></pre>
    </div>
}

function inline(text: string): ReactNode {
    return text.split(/(`[^`\n]+`|\*\*[^*\n]+\*\*)/g).map((part, index) =>
        index % 2 === 0 ? part : part.startsWith('`')
            ? <code key={index}>{part.slice(1, -1)}</code> : <b key={index}>{part.slice(2, -2)}</b>)
}

// Deliberately limited Markdown. Engine output never becomes HTML, a URL,
// an embedded resource or an executable preview.
function blocks(text: string) {
    const lines = text.split('\n')
    if (lines.length > 1000 || text.length > 65536) return <p>{text}</p>
    const output: ReactNode[] = []
    const paragraph: string[] = []
    function flush() {
        if (paragraph.length) output.push(<p key={output.length}>{inline(paragraph.join('\n'))}</p>)
        paragraph.length = 0
    }
    const item = /^ {0,3}(?:[-*+]|(\d{1,8})[.)])\s+(\S.*)$/
    for (let i = 0; i < lines.length; i++) {
        const line = lines[i].replace(/\r$/, '')
        const fence = line.match(/^ {0,3}(`{3,}|~{3,})\s*(?:([\w+#.-]{1,32})\s*)?$/)
        const heading = line.match(/^ {0,3}(#{1,6})\s+(.+)$/)
        const quote = line.match(/^ {0,3}>\s?(.*)$/)
        const first = line.match(item)
        if (line.trim() && !fence && !heading && !quote && !first) {
            paragraph.push(line)
            continue
        }
        flush()
        const key = output.length
        if (fence) {
            const start = ++i
            while (i < lines.length) {
                const end = lines[i].trim()
                if (end.startsWith(fence[1]) && /^(`+|~+)$/.test(end)) break
                i++
            }
            const source = lines.slice(start, i).join('\n').replace(/\r$/, '')
            output.push(<CodeBlock key={key} source={source} language={fence[2] ?? ''}/>)
        } else if (heading) {
            output.push(<div role="heading" aria-level={heading[1].length} key={key}>{inline(heading[2])}</div>)
        } else if (quote) {
            output.push(<blockquote key={key}>{inline(quote[1])}</blockquote>)
        } else if (first) {
            const rows: ReactNode[] = []
            const ordered = !!first[1]
            for (; i < lines.length; i++) {
                const row = lines[i].replace(/\r$/, '').match(item)
                if (!row || !!row[1] !== ordered) break
                rows.push(<li key={i} value={ordered ? Number(row[1]) : undefined}>{inline(row[2])}</li>)
            }
            output.push(ordered ? <ol key={key}>{rows}</ol> : <ul key={key}>{rows}</ul>)
            i--
        }
    }
    flush()
    return output
}

export const MessageBody = memo(function MessageBody({ text }: { text: string }) {
    return <div className="message-body">{blocks(text)}</div>
})

type Preview = { text: string; name: string; formatted?: string }

function Reader({ text, formatted, name, close }: Preview & { close: () => void }) {
    const dialog = useRef<HTMLDialogElement>(null)
    const [raw, setRaw] = useState(false)
    const [saved, report] = useState('')
    const title = name + '预览'
    useLayoutEffect(() => {
        const el = dialog.current!
        el.showModal()
        window.addEventListener('popstate', close)
        window.addEventListener('hashchange', close)
        return () => {
            window.removeEventListener('popstate', close)
            window.removeEventListener('hashchange', close)
            el.close()
        }
    }, [close])
    return createPortal(<dialog ref={dialog} aria-label={title} className="message-reader" onCancel={close}>
        <header>
            <FileText size={18}/><h2>{title}</h2>
            <div className="reader-format" role="group" aria-label="预览格式">
                <button type="button" aria-pressed={!raw} onClick={() => setRaw(false)}>排版</button>
                <button type="button" aria-pressed={raw} onClick={() => setRaw(true)}>原文</button>
            </div>
            <CopyButton text={text} label="复制原文"/>
            {window.marianaDesktop && <button type="button" className="message-action" title="另存原文" aria-label="另存原文"
                onClick={async () => {
                    const result = await window.marianaDesktop!.exportText(text).catch(() => 'failed')
                    report(result === 'saved' ? '已保存' : result === 'cancelled' ? '' : '保存失败')
                }}><Download size={14}/>{saved || '另存为'}</button>}
            <button type="button" className="message-action" aria-label="关闭预览" title="关闭预览" onClick={close}><X size={18}/></button>
        </header>
        <div className="reader-content" tabIndex={0} key={raw ? 'raw' : 'formatted'}>
            {raw ? <pre className="reader-raw">{text}</pre> : <MessageBody text={formatted ?? text}/>}
        </div>
    </dialog>, document.body)
}

export function PreviewButton(props: Preview) {
    const { name } = props
    const [open, setOpen] = useState(false)
    const close = useCallback(() => setOpen(false), [])
    return <>
        <button type="button" className="message-action message-preview" title={'预览' + name} aria-label={'预览' + name}
            aria-haspopup="dialog" onClick={() => setOpen(true)}><Expand size={13}/><span>预览{name}</span></button>
        {open && <Reader {...props} close={close}/>}
    </>
}

export function Delivery({ text, simulated = false }: { text: string; simulated?: boolean }) {
    const formatted = simulated ? text.replace(/^simulated:/gm, '') : text
    return <div className="message-delivery">
        <div className="task-output">{simulated && <small>离线演练 · 模拟交付</small>}<MessageBody text={formatted}/></div>
        <PreviewButton text={text} formatted={formatted} name="交付物"/>
    </div>
}
