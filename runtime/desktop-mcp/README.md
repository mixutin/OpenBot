# OpenBot desktop-control MCP server

A small [Model Context Protocol](https://modelcontextprotocol.io) server (stdio) that gives an
agent computer-use tools for the virtual desktop in its `openbot/agent-runtime` container. It
drives display `:1` with `xdotool` and takes screenshots with ImageMagick's `import`.

The Docker build compiles, tests and bundles it into one file, `/opt/openbot/desktop-mcp.js`,
which runs with plain `node` (no `node_modules` needed at runtime). It is not part of the root npm
workspaces.

## Using it from Claude Code

The image ships a ready-made config at `/opt/openbot/mcp.json`:

```json
{
  "mcpServers": {
    "desktop": {
      "type": "stdio",
      "command": "node",
      "args": ["/opt/openbot/desktop-mcp.js"],
      "env": { "DISPLAY": ":1" }
    }
  }
}
```

Pass the same entry in the Agent SDK's `mcpServers` option, or run
`claude --mcp-config /opt/openbot/mcp.json`. Tools then appear as `mcp__desktop__<tool>`.

## Coordinates

Screenshots are scaled so the longest side is at most 1280 pixels (a 1920x1080 screen becomes
1280x720). **Every tool takes coordinates in screenshot space**; the server maps them back to real
screen pixels. Out-of-range coordinates are clamped to the screen edge and the reply says so.
`screenshot` and `screen_size` report both sizes and the scale factor.

Tool calls run one at a time in the order they arrive, so parallel calls can't interleave mouse
and keyboard input.

## Tools

| Tool | Input | What it does |
| --- | --- | --- |
| `screenshot` | none | Returns the screen as an image block (`image/png`, base64) plus a line with the screenshot size, real size and scale. |
| `click` | `x?`, `y?`, `button` (`left` \| `right` \| `middle`, default `left`), `double` (default `false`), `hold_keys?` (e.g. `"ctrl"`, `"ctrl+shift"`) | Moves to the point and clicks. Without `x`/`y` it clicks where the mouse is. |
| `move` | `x`, `y` | Moves the mouse (hover menus, tooltips). |
| `drag` | `from {x, y}`, `to {x, y}`, `button` (default `left`) | Presses at `from`, moves to `to` in steps, releases. |
| `type` | `text` (1 to 20,000 characters) | Types at the keyboard focus with a small delay per key. Unicode works (accents, symbols, emoji); newlines press Return. |
| `key` | `keys`, `repeat` (1 to 50, default 1) | Presses keys in xdotool syntax: `"Return"`, `"ctrl+l"`, `"ctrl+shift+t"`, `"alt+F4"`. Separate combos with spaces to press them in order (`"Tab Tab Return"`). Common aliases are mapped: Enter, Esc, Cmd/Meta/Win (super), Backspace, PgUp/PgDn, arrow names. |
| `scroll` | `x?`, `y?`, `direction` (`up` \| `down` \| `left` \| `right`), `amount` (1 to 50 wheel clicks, default 3) | Scrolls at the point, or where the mouse is. |
| `wait` | `seconds` (0 to 60) | Waits, for example while a page loads. |
| `cursor_position` | none | Reports the mouse position in screenshot space. |
| `open_url` | `url` | Opens an http, https or file URL in the browser (a new tab if it is already open). A bare host gets `https://`, or `http://` for localhost and loopback addresses. Other schemes (such as `javascript:`) are refused. |
| `screen_size` | none | Reports the screenshot size, real screen size and scale (also as structured content). |

Inputs are validated with zod. Errors come back as tool results with `isError: true` and a plain
explanation, for example `";" is not a key name xdotool understands` or
`The desktop on display :1 isn't running`.

## Environment

| Variable | Default | Meaning |
| --- | --- | --- |
| `DISPLAY` | `:1` | X display to control. |
| `OPENBOT_SCREENSHOT_MAX_SIDE` | `1280` | Longest side of screenshots, in pixels (minimum 64). |
| `OPENBOT_BROWSER` | `firefox-esr` | Browser command used by `open_url`. |

## Development

```sh
cd runtime/desktop-mcp
npm install
npm run build   # tsc (type check + tests) and esbuild bundle -> dist/desktop-mcp.js
npm test        # node:test: coordinate scaling, clamping, key/URL validation, schemas
```

Source: `src/geometry.ts` (scaling and clamping), `src/schemas.ts` (input schemas and
validation), `src/desktop.ts` (xdotool and ImageMagick calls), `src/server.ts` (MCP tools).
