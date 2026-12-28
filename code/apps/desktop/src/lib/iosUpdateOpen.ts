/** Open an update page from the iOS shell without losing the tap. */
export type IosOpenWindow = {
  open(url: string, target?: string, features?: string): unknown
  location: { assign(url: string): void }
}

export async function openIosUpdate(
  target: string,
  invoke: (cmd: string, args: Record<string, unknown>) => Promise<unknown>,
  win?: IosOpenWindow,
): Promise<void> {
  try {
    /*
     * Call the plugin command directly. Going through the app's wrapper command
     * can fail silently in older iOS shells, leaving the tap with no visible result.
     */
    await invoke('plugin:opener|open_url', { url: target, with: 'inAppBrowser' })
    return
  } catch {
    /* Older shells may not have the plugin command. Keep a WebKit fallback. */
    const browser = win ?? (typeof window !== 'undefined' ? window : undefined)
    if (browser) {
      const opened = browser.open(target, '_blank', 'noopener')
      if (!opened) browser.location.assign(target)
      return
    }
    throw new Error('无法打开更新页面')
  }
}
