import { StrictMode } from 'react'
import { App } from './App'
import { PlayerProvider } from './lib/PlayerProvider'
import { DownloadsProvider } from './lib/DownloadsProvider'
import { PlaylistsProvider } from './lib/localPlaylists'
import { ThemeProvider } from './lib/ThemeProvider'
import './styles/shell.css'
import './styles/pages.css'
import './styles/home.css'
import './styles/splash.css'
import './styles/immersive.css'
import './styles/playlist.css'
import './styles/search.css'
import './styles/square.css'
import './styles/login.css'
// 形态适配必须最后引：它要覆盖上面这些桌面布局
import './styles/mobile.css'
// 设计交付包（Android/design-handoff）：触屏三形态的最终版式，必须排在 mobile.css 之后
import './styles/handoff.css'

export function MainWindow() {
  return (
    <StrictMode>
      <ThemeProvider>
        <PlayerProvider>
          <DownloadsProvider>
            <PlaylistsProvider>
              <App />
            </PlaylistsProvider>
          </DownloadsProvider>
        </PlayerProvider>
      </ThemeProvider>
    </StrictMode>
  )
}
