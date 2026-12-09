# Change to the Claude review workflow

`claude.yaml` of core#2176, public#4833 and private#21 posts findings and cannot approve. For the agent review it
has to leave a verdict. Three additions to the `claude` job, nothing else changes; the job keeps
`contents: read`, `pull-requests: write` and gets no new secret.

1. Ask for the verdict as structured output (review runs only). Add to `claude_args`:

   ```yaml
   --json-schema '{"type":"object","additionalProperties":false,"required":["verdict","summary","findings"],"properties":{"verdict":{"enum":["approve","request_changes","comment"]},"summary":{"type":"string"},"findings":{"type":"array","items":{"type":"string"}}}}'
   ```

   and to `REVIEW_PROMPT`, after step 5:

   ```
   6. Finish with the verdict: `approve` only when you read the whole diff and have no finding, old or new, that is
      still unresolved; `request_changes` when a finding must be fixed before merging; otherwise `comment`.
      List every unresolved finding in `findings`, one sentence each.
   ```

2. Write the file. The commit comes from the event, not from the model:

   ```yaml
   - name: Verdict
     id: verdict
     if: github.event_name == 'pull_request' && steps.claude.outputs.structured_output != ''
     env:
       OUTPUT: ${{ steps.claude.outputs.structured_output }}
       HEAD_SHA: ${{ github.event.pull_request.head.sha }}
     run: jq -n --argjson o "$OUTPUT" --arg h "$HEAD_SHA" '{verdict: $o.verdict, head_sha: $h, summary: $o.summary, findings: $o.findings}' > "$RUNNER_TEMP/verdict.json"
   ```

3. Upload it:

   ```yaml
   - uses: actions/upload-artifact@cf430e030ddbb5b0abf93d22962f4752f3646cd9 # v7.0.2
     if: steps.verdict.outcome == 'success'
     with:
       name: agent-review-verdict
       path: ${{ runner.temp }}/verdict.json
       retention-days: 5
   ```

Then add [caller.yaml](caller.yaml) as `.github/workflows/agent-review.yaml`. The verdict is untrusted: the job that reads
it checks the commit and the tier itself.

Not run: `structured_output` exists in `anthropics/claude-code-action` at the pinned commit (`action.yml`), but
this change was not exercised with a model. The sandbox used a stand-in review that writes the same file.
The Claude workflow skips pull requests opened by bots, so today it would not review the pipeline's pull
requests at all: that condition has to go for agent-authored pull requests to get an agent review.
