const { contextBridge, ipcRenderer } = require('electron')
const invoke = name => ipcRenderer.invoke('mariana:' + name)
if (process.isMainFrame) ipcRenderer.on('mariana:route', (_, route) => { location.hash = route })
if (process.isMainFrame) contextBridge.exposeInMainWorld('marianaDesktop', {
    remember: id => ipcRenderer.invoke('mariana:remember', id),
    resume: value => ipcRenderer.invoke('mariana:resume', value === true),
    dirty: value => ipcRenderer.invoke('mariana:dirty', value === true),
    state: () => invoke('state'),
    restart: () => invoke('restart'),
    theme: dark => ipcRenderer.invoke('mariana:theme', dark === true),
    menu: () => invoke('menu'),
    newWindow: () => invoke('window'),
    monitor: () => invoke('monitor'),
    onSync(callback) {
        const receive = (_, scope) => callback(scope)
        ipcRenderer.on('mariana:sync', receive)
        return () => ipcRenderer.removeListener('mariana:sync', receive)
    },
    exportText: text => ipcRenderer.invoke('mariana:export', text),
    exportTeam: id => ipcRenderer.invoke('mariana:exportTeam', id),
    onState(callback) {
        const receive = (_, value) => callback(value)
        ipcRenderer.on('mariana:state', receive)
        return () => ipcRenderer.removeListener('mariana:state', receive)
    },
})
