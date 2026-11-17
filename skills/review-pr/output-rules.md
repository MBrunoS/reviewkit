# Output rules

- Write actionable findings. No praise, repeated context, speculative problems, or summaries of the diff beyond the required explanation and change map.
- Quote only the few lines needed to support a finding. Cite `path:line`; never paste full files, diffs or long logs.
- Internal stage outputs use plain lists. Keep tables only when they carry required structured data (plan cases, change maps, removed effects, coverage).
- With nothing to report, write one line saying so. Keep machine-read headings and required coverage records; do not pad them with repeated empty entries.
- The report keeps its required explanation, verdict and finding structure. Omit empty optional sections instead of filling them with “none”. Caps move findings to Also noted; they never discard findings.
