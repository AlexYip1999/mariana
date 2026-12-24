import { createRoot } from 'react-dom/client'
import { Hub } from './Hub'
import './theme.css'
import './base.css'
import './project-workbench.css'
import './project-organization.css'
import './project-task-conversation.css'
import './Desktop.css'

createRoot(document.getElementById('root')!).render(<Hub />)
