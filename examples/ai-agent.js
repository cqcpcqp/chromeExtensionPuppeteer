/**
 * Example: expose chrome-pw to an LLM agent as MCP-shaped tools.
 *
 * The shapes here are the same ones an MCP server uses:
 *   tools/list -> listTools()
 *   tools/call -> callTool(name, args, { page, browser })
 *
 * A future native-messaging stdio bridge (ROADMAP P11) can forward the same
 * two calls without changing this layer.
 */
import { attach } from '../src/index.js';
import { listTools, callTool, createToolContext } from '../src/ai/tools.js';

export async function main() {
  const browser = await attach();
  const page = await browser.newPage('https://example.com/');
  const ctx = createToolContext({ page, browser });

  // 1. Tell the model what tools exist.
  console.log(JSON.stringify(await ctx.listTools(), null, 2));

  // 2. Give the model a compact semantic snapshot with refs.
  const snapshot = await ctx.callTool('snapshot', {});
  console.log(snapshot.content[0].text);
  //   url: https://example.com/
  //   title: Example Domain
  //   - heading "Example Domain" [ref=e1] [level=1]
  //   - link "More information..." [ref=e2]
  //   - text: ...

  // 3. Act by ref (the model would choose the ref from the snapshot).
  const linkRef = /link "More information[^"]*" \[ref=(e\d+)\]/.exec(snapshot.content[0].text)?.[1];
  if (linkRef) {
    const result = await ctx.callTool('click', { ref: linkRef });
    console.log(result.content[0].text);
    // => Clicked ref=e2. NOTE: synthetic event (isTrusted=false).
  }

  // 4. Re-snapshot after navigation / DOM changes; refs are reassigned.
  console.log((await ctx.callTool('snapshot', {})).content[0].text);

  // Any tool error comes back as { isError: true, content: [...] } with a
  // stable code such as TIMEOUT, NOT_ACTIONABLE, UNSUPPORTED, TARGET_CLOSED.
  const bad = await callTool('click', { ref: 'e999' }, { page, browser });
  console.log(bad.content[0].text);

  await browser.disconnect();
}
