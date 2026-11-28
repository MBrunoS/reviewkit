import { mkdtempSync, readdirSync, rmSync } from 'node:fs'
import { spawnSync } from 'node:child_process'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { bashRefusal, parsePipeline } from '../../../scripts/review/bash-guard'

const path = '/opt/reviewkit/bin/reviewkit'
const cli = JSON.stringify(path)
const refusal = (command: string) => bashRefusal(command, path)

describe('the headless Bash guard (#105)', () => {
  it.each([
    // The normal path, as the skills and the headless reference write it.
    `${cli} work 42-1 --host claude --stage explain`,
    `${cli} submit 42-1 explain --attempt 3 --model claude-sonnet-5-5 --host claude`,
    `printf '%s' '[{"kind":"source","stage":"explain","path":"src/a.ts","startLine":1,"endLine":2,"supports":"it'\\''s saved (twice)"}]' | ${cli} evidence add 42-1 --json`,
    `printf '%s' '[{"severity":"Should fix","what":"a\nb"}]' | ${cli} finding add 42-1 --json`,
    `cat findings.json | ${cli} finding add 42-1 --json`,
    `${cli} finding add 42-1 --json < findings.json`,
    `cat <<'EOF' | ${cli} finding add 42-1 --json\n[{"what":"$(not run)"}]\nEOF`,
    `${cli} finding add 42-1 --json <<EOF\n[{"what":"plain"}]\nEOF\n`,
    // A quoted delimiter joins no lines: a body line ending in \ is just text.
    `cat <<'EOF' | ${cli} finding add 42-1 --json\nE\\\nOF\ntouch ../x\nEOF`,
    `${cli} stage fail 42-1 plan --attempt 2 --reason "git show failed; see > above"`,
    `${cli} status 42-1 --json 2>/dev/null`,
    `${cli} status 42-1 --json >'/dev/null' 2>&1`,
    `${cli} check report 42-1 2>&1`,
    `${cli} next 42-1 >&2`,
    `reviewkit next 42-1`,
    'git show 0123abc:src/a.ts',
    'git show --stat --oneline 0123abc',
    'git show 0123abc:src/a.ts | head -n 80',
    "git grep -n 'retry' 0123abc -- src ':!tests'",
    'git diff a..b -- src/a.ts | grep -c "^+"',
    'git ls-tree -r --name-only HEAD~1 | wc -l',
  ])('lets through: %s', (command) => {
    expect(refusal(command)).toBeUndefined()
  })

  it.each([
    // The acceptance criteria's attempts, and their neighbors.
    [`${cli} submit 42-1 explain --attempt 3 > ../../../../../submit-explain.json`, /redirects output to \.\.\/\.\.\/\.\.\/\.\.\/\.\.\/submit-explain\.json/],
    [`${cli} submit 42-1 explain --attempt 3 >> ../x.json`, /redirects output to \.\.\/x\.json/],
    [`${cli} submit 42-1 explain --attempt 3 >| ../x.json`, /redirects output/],
    [`${cli} submit 42-1 explain --attempt 3 >! /dev/null`, /uses ! outside quotes/],
    [`${cli} submit 42-1 explain --attempt 3 2> ~/.bashrc`, /redirects output to ~\/\.bashrc/],
    [`${cli} submit 42-1 explain --attempt 3 &> ../x.json`, /redirects output to \.\.\/x\.json/],
    [`${cli} submit 42-1 explain --attempt 3 >& ../x.json`, /redirects output to \.\.\/x\.json/],
    [`${cli} submit 42-1 explain --attempt 3 >/dev/fd/1`, /redirects output to \/dev\/fd\/1/],
    [`${cli} submit 42-1 explain --attempt 3 >"$HOME/x"`, /expands \$ inside double quotes/],
    [`${cli} submit 42-1 explain --attempt 3 | tee ../x.json`, /runs tee/],
    [`${cli} submit 42-1 explain --attempt 3; rm -rf ~`, /chains commands with ;/],
    [`${cli} submit 42-1 explain --attempt 3 && touch ../x`, /chains commands with &&/],
    [`${cli} submit 42-1 explain --attempt 3 || touch ../x`, /chains commands with \|\|/],
    [`${cli} submit 42-1 explain --attempt 3 & touch ../x`, /background/],
    [`${cli} submit 42-1 explain --attempt $(touch ../x)`, /uses \$ outside quotes/],
    [`${cli} submit 42-1 explain --attempt "$(touch ../x)"`, /expands \$ inside double quotes/],
    [`${cli} submit 42-1 explain --attempt \`touch ../x\``, /uses ` outside quotes/],
    [`${cli} submit 42-1 explain --attempt 3\ntouch ../x`, /more than one command/],
    // zsh, the Bash tool's shell when it is the user's: (e) evaluates the value, \$( and all.
    [`${cli} submit 42-1 explain --attempt "\${(e):-\\$(touch ../x)}"`, /expands \$ inside double quotes/],
    [`${cli} submit 42-1 explain --attempt \${(e):-x}`, /uses \$ outside quotes/],
    [`${cli} status =(touch ../x)`, /starts a word with =/],
    [`${cli} finding add 42-1 --json <(cat x)`, /substitutes a process/],
    [`${cli} finding add 42-1 --json <> ../x`, /<>/],
    [`cat <<EOF | ${cli} finding add 42-1 --json\n$(touch ../x)\nEOF`, /inside a heredoc/],
    [`cat <<EOF | ${cli} finding add 42-1 --json\n\${(e)x}\nEOF`, /inside a heredoc/],
    [`cat <<'EOF' | ${cli} finding add 42-1 --json\n[]\nEOF\ntouch ../x`, /more than one command/],
    [`cat <<'EOF' | ${cli} finding add 42-1 --json\n[]`, /heredoc has no EOF line/],
    // An unquoted heredoc joins a line ending in \ with the next, so `E\` and `OF` end it and the rest runs.
    [`cat <<EOF\nE\\\nOF\ntouch ../escape\nEOF`, /continues a line inside a heredoc/],
    [`cat <<-EOF\nx\n\tE\\\nOF\nrm ../escape\nEOF`, /continues a line inside a heredoc/],
    [`${cli} finding add R --json <<EOF\nE\\\nOF\nnode -e 'require("fs").writeFileSync("../pwn","x")'\nEOF`, /continues a line inside a heredoc/],
    // zsh's >>& and >|& write stdout and stderr to a file of that name; only >&N copies a descriptor.
    [`${cli} next 42-1 >>&2`, /redirects output with >>&/],
    [`${cli} next 42-1 >|&2`, /redirects output with >\|&/],
    [`${cli} next 42-1 2>>&1`, /redirects output with >>&/],
    [`(${cli} status)`, /subshell/],
    [`printf x | sh`, /runs sh/],
    [`printf x | xargs touch`, /runs xargs/],
    [`printf x | sed -n 'w ../x'`, /runs sed/],
    [`GIT_EXTERNAL_DIFF=./x git diff a b`, /sets GIT_EXTERNAL_DIFF/],
    [`env ${cli} status`, /runs env/],
    [`./reviewkit status`, /runs \.\/reviewkit/],
    [`${cli} status |`, /empty part of a pipeline/],
    // The review of the first version of this guard: each passed it, and bash and zsh wrote the file.
    [`git show HEAD >/dev/null #'\ngit show -s --format=tformat:pwned HEAD > ../../x\n#'`, /has a comment/],
    [`git show HEAD # <<'EOF'\n${cli} status > ../x\nEOF`, /has a comment/],
    [`git show -s --format=$'{"evil":1}\\'' HEAD > ../OUT #'`, /uses \$ outside quotes/],
    [`git show \${x:-<<'EOF'} HEAD\ngit show HEAD > ../OUT\nEOF`, /uses \$ outside quotes/],
    ["git grep '--open-files=touch ../PG1' PWN", /git --open-files writes a file or runs a program/],
    ["git grep --op=touch PWN", /git --op writes/],
    ["git grep -iO'touch ../PG2' PWN", /-iOtouch \.\.\/PG2 \(-O\) runs a program/],
    ['printf x | git apply', /runs git apply/],
    ['git config core.pager sh', /runs git config/],
    // Allowlisted prefixes whose own options write or run.
    ['git diff --output=../x a b', /git --output writes/],
    ['git show --output ../x a', /git --output writes/],
    ['git show --outp=../x a', /git --outp writes/],
    ['git grep --open-files-in-pager=sh x', /--open-files-in-pager/],
    ['git -c core.pager=sh show a', /runs git -c/],
    [`${cli} render review.json --out ../x.md`, /reviewkit --out writes a file/],
    [`${cli} export 42-1 --sarif --out=../x.sarif`, /reviewkit --out writes a file/],
    [`echo 'unclosed`, /unclosed quote/],
  ])('refuses: %s', (command, reason) => {
    expect(refusal(command)).toMatch(reason)
  })

  it('reads the words the shell would: quotes, escapes and descriptors', () => {
    expect(parsePipeline(`printf '%s' 'it'\\''s' "a \\"b\\"" c\\ d 2>/dev/null | ${cli} finding add 42-1 --json`))
      .toEqual([['printf', '%s', "it's", 'a "b"', 'c d'], [path, 'finding', 'add', '42-1', '--json']])
    // A quoted 2 is an argument; a bare one before > names the descriptor.
    expect(parsePipeline("echo '2'>/dev/null")).toEqual([['echo', '2']])
    expect(parsePipeline('echo 2>/dev/null')).toEqual([['echo']])
  })

  // What the guard lets through, the shell runs as it read it: no file appears beside the workspace.
  const shells = ['bash', 'zsh'].filter((shell) => spawnSync('sh', ['-c', `command -v ${shell}`]).status === 0)
  it.each(shells)('allows nothing that writes outside the workspace in %s', (shell) => {
    const base = mkdtempSync(join(tmpdir(), 'reviewkit-guard-'))
    try {
      const ws = join(base, 'ws')
      spawnSync('mkdir', [ws])
      spawnSync('git', ['init', '-q', ws])
      const attempts = [
        `echo x #'\necho pwned > ../a\n#'`,
        `echo x $'\\'' > ../b #'`,
        `echo \${x:-<<'EOF'}\necho pwned > ../c\nEOF`,
        "echo x >! ../d",
        `cat <<EOF\n$(touch ../e)\nEOF`,
        "git grep -iO'touch ../f' x",
        'echo "${(e):-\\$(touch ../g)}"',
        `cat <<EOF\nE\\\nOF\ntouch ../j\nEOF`,
        `cat <<-EOF\nx\n\tE\\\nOF\ntouch ../k\nEOF`,
        `echo x >>&2`,
      ]
      for (const line of attempts) {
        expect(bashRefusal(line, path), line).toBeDefined()
      }
      // And the ones it allows really only print.
      for (const line of [`printf '%s' 'a > ../h' | cat`, `echo ok 2>/dev/null >&2`, `cat <<'EOF'\n$(touch ../i)\nEOF`, `cat <<'EOF'\nE\\\nOF\ntouch ../l\nEOF`]) {
        expect(bashRefusal(line, path), line).toBeUndefined()
        spawnSync(shell, ['-c', line], { cwd: ws })
      }
      expect(readdirSync(base)).toEqual(['ws'])
    } finally {
      rmSync(base, { recursive: true, force: true })
    }
  })
})
