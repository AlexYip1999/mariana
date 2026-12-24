export type ToolPage = 'teams' | 'terminals' | 'skills' | 'memories'

export function mountTools(root: ShadowRoot, initial: ToolPage, bridge: {
    navigate: (page: ToolPage | 'team') => void
    draft: (dirty: boolean) => void
    launch: (engine: 'offline' | 'codex' | 'claude-code' | 'dsh') => void
}): { locate: (id: string, task: string) => void; show: (page: ToolPage) => void; closeDialog: () => void; dispose: () => void }
