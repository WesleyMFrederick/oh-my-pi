Results auto-deliver{{#if turnEndDelivers}} and start your next turn{{/if}}; NEVER poll.{{#if waitTool}}{{#if turnEndDelivers}} NEVER `wait` on a subagent you started: only subagents left? End your turn.{{else}} Completely blocked? Call `wait` until it returns the first settled job you started.{{/if}}{{/if}}
`completed`: subagent yielded successfully; claimed artifacts unverified.
