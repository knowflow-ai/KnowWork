/**
 * 这段对话里要打开的一个文件：路径照写的原样（相对路径由打开它的一方按这段对话的工作目录解析），可带行号。
 * 回答里哪些链接是文件由官方 Markdown 判定（components/Markdown.tsx），这里只剩类型与取文件名。
 */
export interface FileTarget {
  readonly path: string;
  /** 从 1 起算 */
  readonly line?: number;
}

/** 路径最后一段（文件名）：/ 与 \ 都算分隔符 */
export function fileNameOf(path: string): string {
  return path.split(/[\\/]/u).filter(Boolean).pop() ?? path;
}
