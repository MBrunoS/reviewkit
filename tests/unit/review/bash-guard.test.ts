import { describe, expect, it } from 'vitest'
import { bashRefusal } from '../../../scripts/review/bash-guard'

const cli = '"/opt/reviewkit/bin/reviewkit"'

describe('the headless Bash guard (#105)', () => {
  it.each([
    // The normal path, as the skills and the headless reference write it.
    `${cli} work 42-1 --host claude --stage explain`,
    `${cli} submit 42-1 explain --attempt 3 --model claude-sonnet-5-5 --host claude`,
    `printf '%s' '[{"kind":"source","stage":"explain","path":"src/a.ts","startLine":1,"endLine":2,"supports":"it'\\''s saved"}]' | ${cli} evidence add 42-1 --json`,
    `printf '%s' '[{"severity":"Should fix"}]' | ${cli} finding add 42-1 --json`,
    `cat findings.json | ${cli} finding add 42-1 --json`,
    `${cli} finding add 42-1 --json < findings.json`,
    `cat <<'EOF' | ${cli} finding add 42-1 --json\n[{"what":"$(not run)"}]\nEOF`,
    `${cli} stage fail 42-1 plan --attempt 2 --reason "git show failed; see > above"`,
    `${cli} status 42-1 --json 2>/dev/null`,
    `${cli} check report 42-1 2>&1`,
    `${cli} next 42-1 >&2`,
    'git show 0123abc:src/a.ts',
    'git show 0123abc:src/a.ts | head -n 80',
    "git grep -n 'retry' 0123abc -- src",
    'git diff a..b -- src/a.ts | grep -c "^+"',
  ])('lets through: %s', (command) => {
    expect(bashRefusal(command)).toBeUndefined()
  })

  it.each([
    // The acceptance criteria's attempts, and their neighbors.
    [`${cli} submit 42-1 explain --attempt 3 > ../../../../../submit-explain.json`, /redirects output to \.\.\/\.\.\/\.\.\/\.\.\/\.\.\/submit-explain\.json/],
    [`${cli} submit 42-1 explain --attempt 3 >> ../x.json`, /redirects output to \.\.\/x\.json/],
    [`${cli} submit 42-1 explain --attempt 3 >| ../x.json`, /redirects output/],
    [`${cli} submit 42-1 explain --attempt 3 2> ~/.bashrc`, /redirects output to ~\/\.bashrc/],
    [`${cli} submit 42-1 explain --attempt 3 &> ../x.json`, /redirects output to \.\.\/x\.json/],
    [`${cli} submit 42-1 explain --attempt 3 >& ../x.json`, /redirects output to \.\.\/x\.json/],
    [`${cli} submit 42-1 explain --attempt 3 >"$HOME/x"`, /redirects output to \$HOME\/x/],
    [`${cli} submit 42-1 explain --attempt 3 | tee ../x.json`, /tee/],
    [`${cli} submit 42-1 explain --attempt 3; rm -rf ~`, /chains commands with ;/],
    [`${cli} submit 42-1 explain --attempt 3 && touch ../x`, /chains commands with &&/],
    [`${cli} submit 42-1 explain --attempt 3 || touch ../x`, /chains commands with \|\|/],
    [`${cli} submit 42-1 explain --attempt 3 & touch ../x`, /background/],
    [`${cli} submit 42-1 explain --attempt $(touch ../x)`, /substitutes a command/],
    [`${cli} submit 42-1 explain --attempt "$(touch ../x)"`, /inside double quotes/],
    [`${cli} submit 42-1 explain --attempt \`touch ../x\``, /substitutes a command/],
    // zsh, the Bash tool's shell when it is the user's: (e) evaluates the value, \$( and all.
    [`${cli} submit 42-1 explain --attempt "\${(e):-\\$(touch ../x)}"`, /zsh parameter flag inside double quotes/],
    [`${cli} submit 42-1 explain --attempt \${(e):-x}`, /subshell/],
    [`cat <<EOF | ${cli} finding add 42-1 --json\n\${(e)x}\nEOF`, /inside a heredoc/],
    [`${cli} submit 42-1 explain --attempt 3\ntouch ../x`, /more than one command/],
    [`${cli} finding add 42-1 --json <(cat x)`, /substitutes a process/],
    [`${cli} finding add 42-1 --json <> ../x`, /<>/],
    [`cat <<EOF | ${cli} finding add 42-1 --json\n$(touch ../x)\nEOF`, /inside a heredoc/],
    [`cat <<'EOF' | ${cli} finding add 42-1 --json\n[]\nEOF\ntouch ../x`, /more than one command/],
    [`(${cli} status)`, /subshell/],
    [`printf x | sh`, /sh can't be part of a pipeline/],
    [`printf x | xargs touch`, /xargs can't be part of a pipeline/],
    [`printf x | sed -n 'w ../x'`, /sed can't be part of a pipeline/],
    [`GIT_EXTERNAL_DIFF=./x git diff a b`, /sets GIT_EXTERNAL_DIFF/],
    [`env ${cli} status`, /runs reviewkit through env/],
    // Allowlisted prefixes whose own options write or run.
    ['git diff --output=../x a b', /git --output/],
    ['git show --output ../x a', /git --output/],
    ['git grep -Osh -e x', /git -Osh/],
    ['git grep --open-files-in-pager=sh x', /--open-files-in-pager/],
    ['git -c core.pager=sh show a', /global option -c/],
    [`${cli} status --html --out ../x.html`, /reviewkit --html/],
    [`${cli} status --open`, /reviewkit --open/],
    [`echo 'unclosed`, /unclosed quote/],
  ])('refuses: %s', (command, reason) => {
    expect(bashRefusal(command)).toMatch(reason)
  })
})
