# Changelog

## 0.4.0

Settings are read only from `SAMSK_*` variables, and the lock file is `.samsk.lock`. Stop any 0.3.0 process before running 0.4.0 on the same memory folder: the two versions do not share a lock.

## 0.3.0

First public release: Markdown memory cards in global, profile, project and file scopes; title index; keyword and regex search; history and restore; compaction; health checks; CLI and stdio MCP server.
