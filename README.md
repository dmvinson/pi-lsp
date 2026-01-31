# pi-lsp

A **pi package** that provides a pi **extension** for running **user-configured** Language Server Protocol (LSP) servers.

Design goals:
- No auto-installation, no autodetection, no "magic"
- Users configure servers explicitly (command + args + file extensions)
- Extension exposes a small set of LSP tools (starting with `lsp_hover`) and `/lsp` commands

## Install

```bash
pi install npm:pi-lsp
```

Or try without installing:

```bash
pi -e npm:pi-lsp
```

## Configuration

Create `.pi/lsp.json` in your project:

```json
{
  "servers": [
    {
      "id": "ts",
      "label": "TypeScript",
      "command": "typescript-language-server",
      "args": ["--stdio"],
      "languageId": "typescript",
      "fileExtensions": [".ts", ".tsx"],
      "root": "."
    }
  ]
}
```

Optional global config:
- `~/.pi/agent/lsp.json`

Project config overrides global config by `id`.

Multiple servers can claim the same file extension (e.g. both a TypeScript server and an ESLint server for `.ts`).
If multiple servers match a file and a tool call doesn't specify `serverId`, the tool will fail and ask you to provide one.

## Usage

Commands:
- `/lsp` - list configured servers and running status
- `/lsp start <id>`
- `/lsp stop <id>`
- `/lsp restart <id>`
- `/lsp reload-config`

Tools (LLM-callable):
- `lsp_hover` - hover text at a position
- `lsp_definition` - definition location(s) at a position

Diagnostics:
- After successful `edit` / `write` tool calls, pi-lsp appends **LSP errors** (if any) to the tool result so the model sees them immediately in the context.

## Development

```bash
bun install
bun run build
```

Publish (after you set a real name/version):

```bash
bun run build
npm publish
```
