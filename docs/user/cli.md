# CLI reference (`t3`)

The `t3` command runs T3 Code servers and database maintenance. Run `t3 --help` or `t3 <command> --help` for full flags.

See [Install T3 Code](./install.md#command-line) for installation (`curl -fsSL https://t3.codes/install.sh | sh`, `irm https://t3.codes/install.ps1 | iex`, or `npx t3@latest`).

## Running and connecting

| Command    | Description                                                                                                  |
| ---------- | ------------------------------------------------------------------------------------------------------------ |
| `t3 serve` | Start the server without opening a browser (`--lan`, `--tailscale-serve`, `--host`, `--port`, `--base-dir`). |

## Diagnostics and maintenance

| Command     | Description                                                          |
| ----------- | -------------------------------------------------------------------- |
| `t3 doctor` | Inspect database size and reclaim disk space (`--dry-run`, `--fix`). |
