export function markdownHeadings(lines: string[]): { level: number; title: string; index: number }[] {
  let fence: string | undefined
  return lines.flatMap((line, index) => {
    const marker = /^ {0,3}(`{3,}|~{3,})(.*)$/.exec(line)
    if (fence) {
      if (marker && marker[1][0] === fence[0] && marker[1].length >= fence.length && !marker[2].trim()) fence = undefined
      return []
    }
    if (marker) {
      fence = marker[1]
      return []
    }
    const heading = /^ {0,3}(#{1,6})[ \t]+(.+?)\s*#*\s*$/.exec(line)
    return heading ? [{ level: heading[1].length, title: heading[2].trim(), index }] : []
  })
}
