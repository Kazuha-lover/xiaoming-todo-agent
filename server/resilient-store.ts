// 把任务存储包一层容错。
//
// data/tasks.json 是用户目录里的普通文件，可能被手工改坏（比如只写了一半就断电）。
// 模板的 createJsonTaskStore 遇到非法 JSON 会直接抛错，接口就 500 了。
// 这里在最外层做一次兜底：读不出来就把坏文件改名备份，然后当作空清单继续工作，
// 这样智能体不会因为一个坏文件彻底不可用。

import { existsSync, renameSync } from "node:fs";
import type { TaskStore } from "./task-store.ts";

export interface ResilientStoreOptions {
  /** 备份目录或文件名前缀，默认在原文件旁边加 .broken-时间戳。 */
  onCorrupt?: (backupPath: string, error: unknown) => void;
}

export function createResilientTaskStore(
  filename: string,
  inner: TaskStore,
  options: ResilientStoreOptions = {},
): TaskStore {
  function list() {
    try {
      return inner.list();
    } catch (error) {
      const stamp = new Date().toISOString().replace(/[:.]/g, "-");
      const backup = `${filename}.broken-${stamp}`;
      try {
        if (existsSync(filename)) renameSync(filename, backup);
        options.onCorrupt?.(backup, error);
      } catch {
        // 备份失败也不影响继续返回空清单。
      }
      return [];
    }
  }

  return {
    list,
    create: (title) => inner.create(title),
    update: (id, changes) => inner.update(id, changes),
    remove: (id) => inner.remove(id),
  };
}
