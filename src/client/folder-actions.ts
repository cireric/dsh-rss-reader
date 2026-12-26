/**
 * 文件夹动作（阶段 4b 票据 05 的第二个切片）。
 *
 * 四个动作：createFolder / renameFolder / deleteFolder / moveFeedToFolder。
 * 它们只碰目录与订阅的 folder 归属，共用 applyFolders（把宿主回包落到 state）。
 *
 * 为什么先切这一块：它与 feeds / navSelection 不同，**不需要** persistView 的归属先定下来。
 * 注意 persistView 在这一族里有 **两处**（不是一处）：renameFolder 改完选中项的名字、deleteFolder
 * 删掉当前所在文件夹后的回落 —— 两处都按 host 注入借用，归属问题留到订阅域整体搬时再定。
 */
import type { FolderView } from '../shared.js'
import { errorMessageOf } from './rpc-error.js'
import type { NoticeLevel } from './notices.js'
import type { NavReconciler } from './nav-actions.js'
import type { ReaderStoreDeps } from './store.js'

export interface FolderActionHost {
  rpc: ReaderStoreDeps['rpc']
  /** 把宿主回包的目录落到 state（store 里的既有实现）。 */
  applyFolders: (folders: FolderView[]) => void
  /** 重取当前页。 */
  reload: () => Promise<void>
  /** 文件夹改名 / 删除后统一交给导航裁决者迁移或回落选中、光标与折叠态。 */
  reconcileNav: NavReconciler
  /** 统一通知队列（FR-03 02）：四个成功事件全部走这里，旧 `state.notice` 不再存在。 */
  notify: (level: NoticeLevel, message: string) => void
}

export function createFolderActions(host: FolderActionHost) {
  const { rpc, applyFolders, reload, reconcileNav, notify } = host
  const createFolder = async (name: string): Promise<void> => {
    try {
      const result = await rpc('createFolder', { name })
      applyFolders(result.folders)
      // 文案原样搬运（D9 不重写），只是从旧 state.notice 换成队列。
      notify('success', '已创建文件夹「' + name.trim() + '」')
      await reload()
    } catch (failure) {
      notify('error', errorMessageOf(failure))
    }
  }

  const renameFolder = async (from: string, to: string): Promise<void> => {
    try {
      const result = await rpc('renameFolder', { from, to })
      applyFolders(result.folders)
      // 当前正在浏览 / 光标停在 / 折叠着这个文件夹：统一由导航裁决者迁移。
      reconcileNav.onFolderRenamed(from, to)
      notify('success', '已把文件夹「' + from + '」改名为「' + to.trim() + '」')
      await reload()
    } catch (failure) {
      notify('error', errorMessageOf(failure))
    }
  }

  const deleteFolder = async (name: string): Promise<void> => {
    try {
      const result = await rpc('deleteFolder', { name })
      applyFolders(result.folders)
      reconcileNav.onRemoved({ kind: 'folder', folder: name })
      notify('success', '已删除文件夹「' + name + '」，' + result.detached + ' 个订阅变为未分类')
      await reload()
    } catch (failure) {
      notify('error', errorMessageOf(failure))
    }
  }

  const moveFeedToFolder = async (feedId: string, folder: string | undefined): Promise<void> => {
    try {
      const result = await rpc('moveFeedToFolder', {
        feedId,
        // 协议里 null 才是「移出到未分类」；undefined 会被 JSON 丢掉，宿主看不到这个键。
        folder: folder ?? null,
      })
      applyFolders(result.folders)
      notify('success', folder === undefined ? '已把订阅移出分类' : '已把订阅移到「' + folder + '」')
      await reload()
    } catch (failure) {
      notify('error', errorMessageOf(failure))
    }
  }


  return { createFolder, renameFolder, deleteFolder, moveFeedToFolder }
}
