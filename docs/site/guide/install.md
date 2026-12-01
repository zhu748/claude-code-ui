# Install & first run

claude-code-ui runs a small local server (the **daemon**) on your computer. You open its web page in a browser.

## What you need

- **Node.js 22** or newer.
- **A model for your chosen engine.** For Claude sessions, sign in with `claude login` or use the Claude account settings. OpenCode offers free models and lets you connect other providers in its settings.
- **Linux and WSL only:** a C++ toolchain, so the terminal panel can build. On Debian or Ubuntu: `sudo apt install build-essential python3`. Windows and macOS need nothing extra.

## How to start

1. Run it without installing:
   ```sh
   npx claude-code-ui
   ```
   Or install it once. The command is then `claude-ui`:
   ```sh
   npm i -g claude-code-ui
   claude-ui
   ```
2. The terminal prints a **pairing link** (`http://127.0.0.1:4280/#token=…`) and a QR code.
3. Open the link in your browser. The token in the link pairs this browser with the daemon.
4. Click **Open project** and pick a folder.
5. Type a prompt and press <kbd>Enter</kbd>.

A short **guided tour** shows you around the first time. Skip it, or restart it later in **Settings › Help & about**.

## Install or update an engine

Open **Settings › CLI tools** to see the versions and paths of Claude Code and OpenCode on the daemon's host. **Check for updates** shows the latest stable release. **Install managed copy** or **Update** downloads the package into the daemon's configuration directory using npm. Claude sessions use the Agent SDK's bundled CLI until a managed copy is installed.

A fresh OpenCode install uses 1.x. Updates follow the installed major version. If you have set a custom binary path in **Settings › OpenCode**, update that binary with its original installer or clear the path to use a managed copy.

## Good to know

- Keep the terminal open. Closing it stops the daemon. Your sessions stay saved and come back on the next start.
- Sessions keep running when you close the browser tab.
- By default the daemon only listens on `127.0.0.1` (this computer). To use it from your phone, see [Phone & remote access](../features/remote-access).
- Sessions can only use folders inside your home folder. Change that with [`--roots`](../reference/cli).
- Sessions you start in the `claude` CLI or the VS Code extension show up here too, and the other way round.
- Lost the pairing link? It is printed again at every start.
- Something broke? See [Troubleshooting](../reference/troubleshooting).
